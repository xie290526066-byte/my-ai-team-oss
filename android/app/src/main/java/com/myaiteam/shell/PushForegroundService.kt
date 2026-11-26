package com.myaiteam.shell

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class PushForegroundService : Service() {

    private lateinit var configStore: ConfigStore
    private lateinit var connectivityManager: ConnectivityManager
    private val backoff = BackoffPolicy(baseDelayMs = 1_500L, maxDelayMs = 60_000L)
    private val running = AtomicBoolean(false)
    private val reconnectRequested = AtomicBoolean(false)
    private val alertIdCounter = AtomicInteger(2000)
    private val seenAlertKeys = object : LinkedHashSet<String>() {
        override fun add(element: String): Boolean {
            if (size >= 256) {
                val it = iterator()
                if (it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
            return super.add(element)
        }
    }

    @Volatile
    private var activeCall: Call? = null
    @Volatile
    private var workerGeneration: String? = null
    private var workerThread: Thread? = null
    private val sleeperLock = Object()

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS) // > 20s server `: ping\n\n` interval
            .writeTimeout(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            backoff.reset()
            triggerImmediateReconnect()
        }

        override fun onLost(network: Network) {
            workerGeneration?.let { generation ->
                withActivePairing(generation) { updateStatusNotification("网络已断开，等待恢复…") }
            }
            activeCall?.cancel()
        }
    }

    override fun onCreate() {
        super.onCreate()
        configStore = ConfigStore(applicationContext)
        connectivityManager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        ensureNotificationChannels()
        ServiceCompat.startForeground(
            this,
            STATUS_NOTIF_ID,
            buildStatusNotification("正在准备后台长连接…"),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        )
        runCatching { connectivityManager.registerDefaultNetworkCallback(networkCallback) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopWorker()
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_RECONNECT -> {
                backoff.reset()
                triggerImmediateReconnect()
            }
        }
        if (!configStore.pushEnabled || !configStore.hasValidConfig()) {
            updateStatusNotification("未配置服务器或已关闭后台推送")
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        startWorkerIfNeeded()
        return START_STICKY
    }

    @SuppressLint("NewApi")
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopWorker()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            super.onTimeout(startId, fgsType)
        }
    }

    override fun onDestroy() {
        stopWorker()
        runCatching { connectivityManager.unregisterNetworkCallback(networkCallback) }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startWorkerIfNeeded() {
        if (running.compareAndSet(false, true)) {
            workerThread = Thread({ runLoop() }, "MyAiTeamSseLoop").apply {
                isDaemon = true
                start()
            }
        }
    }

    private fun stopWorker() {
        running.set(false)
        activeCall?.cancel()
        synchronized(sleeperLock) { sleeperLock.notifyAll() }
        workerThread?.interrupt()
        workerThread = null
    }

    private fun triggerImmediateReconnect() {
        reconnectRequested.set(true)
        activeCall?.cancel()
        synchronized(sleeperLock) { sleeperLock.notifyAll() }
    }

    private fun withActivePairing(generation: String, effect: () -> Unit): Boolean {
        var applied = false
        configStore.withCurrent(generation) {
            if (running.get() && !reconnectRequested.get()) {
                effect()
                applied = true
            }
        }
        return applied
    }

    private fun runLoop() {
        var consecutiveSilentSseTimeouts = 0
        var recoveryTarget: Long? = null
        while (running.get()) {
            reconnectRequested.set(false)
            val pairing = configStore.snapshot()
            val generation = pairing.generation
            if (generation != workerGeneration) {
                recoveryTarget = null
                consecutiveSilentSseTimeouts = 0
                workerGeneration = generation
            }
            fun updateStatusForActivePairing(text: String) {
                withActivePairing(generation) {
                    updateStatusNotification(text)
                }
            }
            if (!pairing.settings.pushEnabled) break
            val validation = UrlValidator.validateAndNormalize(
                pairing.settings.serverUrl,
                allowLocalHttpDebug = pairing.settings.allowLocalHttpDebug
            )
            val baseUrl = validation.normalizedUrl
            val token = pairing.settings.accessToken
            if (!validation.valid || baseUrl == null || token.isBlank()) {
                updateStatusForActivePairing("等待配置有效 HTTPS 地址与口令")
                waitBeforeRetry(10_000L)
                continue
            }

            var authRejected = false
            var accessForbidden = false
            var receivedAnySseFrame = false
            try {
                val target = recoveryTarget
                if (target != null) {
                    val pass = syncDeltaAndNotify(baseUrl, token, generation)
                    if (!pass.recoveredThrough(target)) {
                        when (pass.httpCode) {
                            401 -> updateStatusForActivePairing("访问口令无效 (401)，请在设置中核对 data/session.token")
                            403 -> updateStatusForActivePairing("服务器拒绝访问 (403)，请检查服务端 MY_AI_TEAM_ALLOWED_HOSTS 域名白名单或代理配置")
                            else -> updateStatusForActivePairing("正在补齐遗漏消息…")
                        }
                        waitBeforeRetry(if (pass.httpCode == 401) 300_000L else backoff.nextDelayMs())
                        continue
                    }
                    syncBootstrapAndNotify(baseUrl, token, generation)
                    recoveryTarget = null
                }

                // Behind SSE-buffering proxies (e.g. Cloudflare Quick Tunnel), enter gentle delta-polling mode
                // and periodically re-probe SSE without hammering every 27s.
                if (consecutiveSilentSseTimeouts >= 2) {
                    updateStatusForActivePairing("已连接私有团队 · 智能增量提醒模式")
                    var pollCycles = 0
                    while (running.get() && !reconnectRequested.get() && pollCycles < 4) {
                        val deltaCode = syncDeltaAndNotify(baseUrl, token, generation).httpCode
                        if (deltaCode == 401) {
                            authRejected = true
                            updateStatusForActivePairing("访问口令无效 (401)，请在设置中核对 data/session.token")
                            break
                        }
                        if (deltaCode == 403) {
                            accessForbidden = true
                            updateStatusForActivePairing("服务器拒绝访问 (403)，请检查服务端 MY_AI_TEAM_ALLOWED_HOSTS 域名白名单或代理配置")
                            break
                        }
                        pollCycles += 1
                        waitBeforeRetry(15_000L)
                    }
                    if (!running.get()) break
                    if (authRejected) {
                        waitBeforeRetry(300_000L)
                        continue
                    }
                    if (accessForbidden) {
                        waitBeforeRetry(backoff.nextDelayMs())
                        continue
                    }
                    if (reconnectRequested.get()) {
                        consecutiveSilentSseTimeouts = 0
                        continue
                    }
                    // After 4 gentle delta polls (~60s), probe SSE once in case proxy switched to streaming
                }

                val reqBuilder = Request.Builder()
                    .url("$baseUrl/api/events")
                    .header("Authorization", "Bearer $token")
                    .header("Accept", "text/event-stream")
                    .header("Cache-Control", "no-cache")

                val current = configStore.snapshot()
                if (generation != current.generation) continue
                reqBuilder.header("Last-Event-ID", current.lastSeq.toString())

                val call = client.newCall(reqBuilder.build())
                activeCall = call
                call.execute().use { resp ->
                    if (resp.code == 401) {
                        authRejected = true
                        updateStatusForActivePairing("访问口令无效 (401)，请在设置中核对 data/session.token")
                        return@use
                    }
                    if (resp.code == 403) {
                        accessForbidden = true
                        updateStatusForActivePairing("服务器拒绝访问 (403)，请检查服务端 MY_AI_TEAM_ALLOWED_HOSTS 域名白名单或代理配置")
                        return@use
                    }
                    if (!resp.isSuccessful) {
                        updateStatusForActivePairing("连接异常 HTTP ${resp.code}，准备重连…")
                        return@use
                    }

                    val body = resp.body ?: return@use
                    val source = body.source()
                    val parser = SseParser()
                    backoff.reset()
                    updateStatusForActivePairing("已连接私有团队 · 实时接收提醒")

                    while (running.get() && !reconnectRequested.get()) {
                        val line = source.readUtf8Line() ?: break
                        if (line.isNotEmpty()) {
                            receivedAnySseFrame = true
                            consecutiveSilentSseTimeouts = 0
                        }
                        when (val out = parser.feedLine(line)) {
                            is SseParseOutput.Heartbeat -> {
                                // Server `: ping` keeps 25s readTimeout satisfied
                            }
                            is SseParseOutput.Event -> {
                                val evt = out.sseEvent
                                val json = runCatching { JSONObject(evt.data) }.getOrNull()
                                if (evt.event == "truncated" || evt.event == "sync_required" || json?.optBoolean("truncated", false) == true) {
                                    recoveryTarget = json?.optLong("latestSeq", evt.id?.toLongOrNull() ?: 0L) ?: evt.id?.toLongOrNull() ?: 0L
                                    return@use // Close this stream before any later live frame can acknowledge the gap.
                                }
                                if (json != null && !withActivePairing(generation) { handleSseEvent(generation, evt, json) }) return@use
                            }
                            null -> Unit
                        }
                    }
                }
            } catch (_: InterruptedIOException) {
                // Includes SocketTimeoutException (>25s silent drop or proxy-buffered SSE) or call cancel
                if (!receivedAnySseFrame && running.get() && !reconnectRequested.get()) {
                    consecutiveSilentSseTimeouts += 1
                    val deltaCode = syncDeltaAndNotify(baseUrl, token, generation).httpCode
                    if (deltaCode == 401) {
                        authRejected = true
                        updateStatusForActivePairing("访问口令无效 (401)，请在设置中核对 data/session.token")
                    } else if (deltaCode == 403) {
                        accessForbidden = true
                        updateStatusForActivePairing("服务器拒绝访问 (403)，请检查服务端 MY_AI_TEAM_ALLOWED_HOSTS 域名白名单或代理配置")
                    }
                }
            } catch (_: Exception) {
                // Network failure; handled by backoff below
            } finally {
                activeCall = null
            }

            if (!running.get()) break
            if (recoveryTarget != null) continue
            if (authRejected) {
                waitBeforeRetry(300_000L) // Avoid hammering /api/events on invalid token
                continue
            }
            if (reconnectRequested.get()) {
                consecutiveSilentSseTimeouts = 0
                continue
            }
            if (consecutiveSilentSseTimeouts >= 2 && !accessForbidden) {
                // Immediately enter gentle 15s delta-polling mode without flashing disconnect alert
                continue
            }
            val delay = backoff.nextDelayMs()
            if (!accessForbidden) {
                updateStatusNotification("连接中断，${delay / 1000}s 后自动重连…")
            }
            waitBeforeRetry(delay)
        }
    }

    private fun waitBeforeRetry(delayMs: Long) {
        synchronized(sleeperLock) {
            if (!running.get() || reconnectRequested.get()) return
            try {
                sleeperLock.wait(delayMs)
            } catch (_: InterruptedException) {
            }
        }
    }

    private fun handleSseEvent(generation: String, evt: SseEvent, json: JSONObject) {
        when (evt.event) {
            "action_created" -> notifyAction(json)
            "alert" -> {
                if (json.optBoolean("quietSuppressed", false)) return
                val title = json.optString("title", "我的AI小队提醒")
                val body = json.optString("message", json.optString("content", "收到新提醒"))
                val seq = json.optLong("seq", 0L)
                val key = if (seq > 0L) {
                    "seq:$seq"
                } else {
                    "alert:${json.optString("id", evt.id ?: System.currentTimeMillis().toString())}"
                }
                val roomId = extractRoomId(json, null)
                maybePostAlert(key, title, body, roomId = roomId)
            }
            "message" -> {
                val seq = json.optLong("seq", evt.id?.toLongOrNull() ?: 0L)
                if (seq > 0L && seq <= configStore.lastSeq) return
                consumeMessage(json, seq, quietActive = false)
                configStore.advanceConsumed(generation, seq)
            }
        }
    }

    private fun consumeMessage(json: JSONObject, seq: Long, quietActive: Boolean) {
        val meta = json.optJSONObject("meta")
        if (quietActive || meta?.optBoolean("quietSuppressed", false) == true) return
        val senderName = json.optString("sender_name", "团队消息")
        val content = json.optString("content", "")
        val roomId = extractRoomId(json, meta)
        when (json.optString("sender_kind")) {
            "action_card" -> {
                val actionId = meta?.optString("actionId").orEmpty()
                val key = if (actionId.isNotEmpty()) "action:$actionId" else "seq:$seq"
                maybePostAlert(key, "⚡ $senderName", content.take(140), roomId = roomId)
            }
            "agent" -> if (configStore.notifyAgentReplies && !MainActivity.isActivityForeground) {
                val key = if (seq > 0L) "agent-seq:$seq" else "agent:${System.currentTimeMillis()}"
                maybePostAlert(key, "$senderName 回复了你", formatAgentReplySummary(content), roomId = roomId)
            }
            "routine" -> maybePostAlert("seq:$seq", senderName, content.take(140), roomId = roomId)
            "system" -> if (isImportantSystemAlert(senderName, meta)) {
                maybePostAlert("seq:$seq", senderName, content.take(140), roomId = roomId)
            }
        }
    }

    private fun notifyAction(json: JSONObject) {
        if (json.optBoolean("quietSuppressed", false)) return
        val actionId = json.optString("action_id")
        val payload = json.optJSONObject("payload")
        val kind = json.optString("action_kind")
        val title = if (kind == "failover_role") "⚡ 额度无缝接班 · 等你拍板" else "⚡ 团队待确认动作"
        val body = when (kind) {
            "failover_role" -> "${payload?.optString("roleName", "队友")} 触发额度上限，点此切到 ${payload?.optString("targetLabel", "备选模型")}"
            "promote_claim" -> "待确认写入共同记忆：${payload?.optString("summary", "").orEmpty().take(80)}"
            else -> "有新的审批卡等待处理"
        }
        maybePostAlert("action:$actionId", title, body, roomId = extractRoomId(json, payload))
    }

    private fun optNonNullString(obj: JSONObject?, key: String): String {
        if (obj == null || obj.isNull(key)) return ""
        return obj.optString(key, "")
    }

    private fun extractRoomId(primary: JSONObject?, nested: JSONObject?): String? {
        val raw = optNonNullString(primary, "room_id")
            .ifBlank { optNonNullString(primary, "roomId") }
            .ifBlank { optNonNullString(nested, "room_id") }
            .ifBlank { optNonNullString(nested, "roomId") }
        return ShareIntentParser.sanitizeRoomId(raw)
    }

    private fun formatAgentReplySummary(content: String): String {
        val cleaned = ShareIntentParser.stripControlChars(content)
            .replace(Regex("\\s+"), " ")
            .trim()
        if (cleaned.isEmpty()) return "点击查看完整回复"
        return if (cleaned.length > 140) "${cleaned.take(139)}…" else cleaned
    }

    private fun isImportantSystemAlert(senderName: String, meta: JSONObject?): Boolean {
        if (meta?.optBoolean("quietSuppressed", false) == true) return false
        if (meta?.has("alert") == true) return meta.optBoolean("alert", false)
        return senderName.contains("告警") || senderName.contains("急停") || senderName.contains("调度提醒")
    }

    private fun syncDeltaAndNotify(baseUrl: String, token: String, generation: String): SyncPass {
        var pass = SyncPass()
        val pageLimit = 50
        runCatching {
            var page = 0
            while (page < SyncCursorPolicy.MAX_SYNC_PAGES) {
                page++
                val state = configStore.snapshot()
                if (!running.get() || reconnectRequested.get() || state.generation != generation) break
                val afterSeq = state.lastSeq
                val syncReq = Request.Builder()
                    .url("$baseUrl/api/sync?afterSeq=$afterSeq&limit=$pageLimit")
                    .header("Authorization", "Bearer $token")
                    .header("Accept", "application/json")
                    .build()
                var shouldContinue = false
                client.newCall(syncReq).execute().use { resp ->
                    pass = SyncPass(httpCode = resp.code)
                    if (!resp.isSuccessful) return@use
                    val json = JSONObject(resp.body?.string().orEmpty())
                    withActivePairing(generation) {
                        val quietActive = json.optBoolean("quietActive", false)
                        val messages = json.getJSONArray("messages")
                        val alreadyConsumed = configStore.lastSeq
                        var pageMaxSeq = afterSeq
                        for (i in 0 until messages.length()) {
                            val msg = messages.getJSONObject(i)
                            val seq = msg.optLong("seq", 0L)
                            if (seq <= 0L || seq > alreadyConsumed) consumeMessage(msg, seq, quietActive)
                            pageMaxSeq = maxOf(pageMaxSeq, seq)
                        }
                        val decision = SyncCursorPolicy.computePageDecision(afterSeq, pageMaxSeq,
                            json.optLong("latestSeq", pageMaxSeq), messages.length(), pageLimit, json.opt("hasMore") as? Boolean)
                        configStore.advanceConsumed(generation, decision.nextLastSeq)
                        shouldContinue = decision.shouldContinue
                        if (!shouldContinue && !quietActive) notifyPendingActions(json)
                        pass = SyncPass(resp.code, !shouldContinue, configStore.lastSeq)
                    }
                }
                if (!shouldContinue) break
            }
        }
        return pass
    }

    private fun notifyPendingActions(json: JSONObject) {
        val pending = json.optJSONArray("pendingActions") ?: return
        for (i in 0 until pending.length()) {
            val act = pending.optJSONObject(i) ?: continue
            if (act.optString("action_id").isNotBlank()) notifyAction(act)
        }
    }

    private fun syncBootstrapAndNotify(baseUrl: String, token: String, generation: String) {
        var pendingItemsCount = 0
        var pendingFirstId = ""
        var pendingQuietActive = false

        // 1. Optional M4 endpoint `/api/notifications/pending` (404 ignored cleanly if M4 not landed)
        runCatching {
            val pendingReq = Request.Builder()
                .url("$baseUrl/api/notifications/pending")
                .header("Authorization", "Bearer $token")
                .build()
            client.newCall(pendingReq).execute().use { resp ->
                if (resp.isSuccessful) {
                    val pendingJson = JSONObject(resp.body?.string().orEmpty())
                    pendingQuietActive = pendingJson.optBoolean("quietActive", false)
                    val items = pendingJson.optJSONArray("items") ?: pendingJson.optJSONArray("pending")
                    if (items != null && items.length() > 0) {
                        pendingItemsCount = items.length()
                        pendingFirstId = items.optJSONObject(0)?.optString("actionId", "").orEmpty()
                    }
                }
            }
        }

        // Bootstrap supplies quiet hours and pending actions, not a consumed-message watermark.
        runCatching {
            val bootReq = Request.Builder()
                .url("$baseUrl/api/bootstrap")
                .header("Authorization", "Bearer $token")
                .build()
            client.newCall(bootReq).execute().use { resp ->
                if (!resp.isSuccessful) return
                val bootJson = JSONObject(resp.body?.string().orEmpty())
                val bootQuietFlag = bootJson.optBoolean("quietActive", false)
                val bootQuietHoursNow = bootJson.optJSONObject("quietHours")?.optBoolean("activeNow", false) == true
                val quietActive = SyncCursorPolicy.shouldSuppressCatchUpAlert(
                    quietActiveFlag = pendingQuietActive || bootQuietFlag,
                    quietHoursActiveNow = bootQuietHoursNow
                )

                if (!quietActive) withActivePairing(generation) {
                    if (pendingItemsCount > 0) {
                        maybePostAlert(
                            "pending-summary:$pendingItemsCount:$pendingFirstId",
                            "我的AI小队 · 断线补齐",
                            "离线期间共有 $pendingItemsCount 条待处理提醒，点击查看详情。"
                        )
                    } else {
                        val pending = bootJson.optJSONArray("pendingActions")
                        if (pending != null && pending.length() > 0) {
                            maybePostAlert(
                                "bootstrap-pending:${pending.length()}:${configStore.lastSeq}",
                                "⚡ 有 ${pending.length()} 条待拍板审批卡",
                                "断线期间错过了部分消息，已自动同步最新上下文，点击进入群聊确认。"
                            )
                        }
                    }
                }
            }
        }
    }

    private fun hasNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    @SuppressLint("MissingPermission")
    private fun notifySafely(id: Int, notification: Notification) {
        if (!hasNotificationPermission()) return
        try {
            NotificationManagerCompat.from(this).notify(id, notification)
        } catch (_: SecurityException) {
            // Permission revoked concurrently on Android 13+
        }
    }

    @SuppressLint("MissingPermission")
    private fun maybePostAlert(
        dedupeKey: String,
        title: String,
        body: String,
        roomId: String? = null
    ) {
        if (!hasNotificationPermission()) return
        val scopedKey = "$workerGeneration:$dedupeKey"
        synchronized(seenAlertKeys) {
            if (seenAlertKeys.contains(scopedKey)) return
            seenAlertKeys.add(scopedKey)
        }
        val notifId = alertIdCounter.incrementAndGet()
        val safeRoomId = ShareIntentParser.sanitizeRoomId(roomId)
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (safeRoomId != null) {
                putExtra(MainActivity.EXTRA_ROOM_ID, safeRoomId)
            }
        }
        val tapIntent = PendingIntent.getActivity(
            this,
            notifId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = NotificationCompat.Builder(this, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(tapIntent)
            .build()

        notifySafely(notifId, notif)
    }

    private fun ensureNotificationChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        val statusChannel = NotificationChannel(
            CHANNEL_STATUS,
            getString(R.string.channel_status_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(R.string.channel_status_desc)
            setShowBadge(false)
        }
        val alertChannel = NotificationChannel(
            CHANNEL_ALERTS,
            getString(R.string.channel_alerts_name),
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = getString(R.string.channel_alerts_desc)
            enableVibration(true)
        }
        nm.createNotificationChannel(statusChannel)
        nm.createNotificationChannel(alertChannel)
    }

    private fun buildStatusNotification(statusText: String): Notification {
        val tapIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_STATUS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(tapIntent)
            .build()
    }

    @SuppressLint("MissingPermission")
    private fun updateStatusNotification(statusText: String) {
        notifySafely(STATUS_NOTIF_ID, buildStatusNotification(statusText))
    }

    companion object {
        const val CHANNEL_STATUS = "my_ai_team_status"
        const val CHANNEL_ALERTS = "my_ai_team_alerts"
        const val STATUS_NOTIF_ID = 1001
        const val ACTION_START = "com.myaiteam.shell.ACTION_START"
        const val ACTION_RECONNECT = "com.myaiteam.shell.ACTION_RECONNECT"
        const val ACTION_STOP = "com.myaiteam.shell.ACTION_STOP"

        fun start(context: Context, reconnect: Boolean = false) {
            val intent = Intent(context, PushForegroundService::class.java).apply {
                action = if (reconnect) ACTION_RECONNECT else ACTION_START
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, PushForegroundService::class.java))
        }
    }
}
