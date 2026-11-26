package com.myaiteam.shell

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.FileOutputStream
import java.io.FilterInputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * JobService executing authenticated OkHttp media/document downloads.
 * Supports Android 14+ User-Initiated Data Transfer Jobs (setNotification + DETACH policy),
 * validates same-origin via WebPermissionPolicy.isSameOrigin before attaching CookieManager or Bearer auth,
 * and saves to MediaStore Gallery, Downloads, or FileProvider share staging.
 */
class MediaDownloadJobService : JobService() {

    internal class DownloadGenerationFence(
        private val generation: String,
        private val withCurrent: (String, () -> Unit) -> Boolean,
        private val sessionValid: () -> Boolean,
        private val cancel: () -> Unit
    ) {
        private fun reject(): Nothing {
            cancel()
            throw IOException("会话已变更或失效，下载已取消")
        }

        // Look up the session before taking the pairing lock. Check the generation
        // under the lock with the effect itself, even if lookup took a long time.
        private fun ifCurrent(effect: () -> Unit): Boolean =
            sessionValid() && withCurrent(generation, effect)

        fun publish(effect: () -> Unit) {
            if (!ifCurrent(effect)) reject()
        }

        private fun reportIfCurrent(effect: () -> Unit): Boolean = try {
            ifCurrent(effect)
        } catch (_: Exception) {
            // UI is best effort; it cannot change the outcome of the transfer.
            false
        }

        fun reportStatus(notify: () -> Unit, post: (() -> Unit) -> Unit, toast: () -> Unit) {
            if (!reportIfCurrent(notify)) return
            try {
                post { reportIfCurrent(toast) }
            } catch (_: Exception) {
                // The UI queue is unavailable.
            }
        }

        private inline fun checkedRead(read: () -> Int): Int {
            publish {}
            val result = read()
            publish {}
            return result
        }

        fun guard(input: java.io.InputStream): java.io.InputStream = object : FilterInputStream(input) {
            override fun read(): Int = checkedRead { super.read() }
            override fun read(b: ByteArray, off: Int, len: Int): Int = checkedRead { super.read(b, off, len) }
        }

        fun completeStagedShare(
            target: java.io.File,
            prepare: () -> (() -> Unit),
            ready: () -> Unit,
            failed: () -> Unit
        ) {
            try {
                publish {}
                val launch = prepare()
                publish(launch)
            } catch (_: Exception) {
                runCatching { target.delete() }
                reportIfCurrent(failed)
                return
            }
            // The chooser may now be using the file. Status is not part of launch.
            reportIfCurrent(ready)
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val activeCalls = ConcurrentHashMap<Int, Call>()

    override fun onStartJob(params: JobParameters?): Boolean {
        if (params == null) return false
        val extras = params.transientExtras
        val url = extras.getString(EXTRA_URL).orEmpty()
        val initialName = extras.getString(EXTRA_FILE_NAME).orEmpty()
        val initialMime = extras.getString(EXTRA_MIME_TYPE).orEmpty()
        val mode = MediaDownloadMode.fromWireName(extras.getString(EXTRA_MODE))
        val pairingGeneration = extras.getString(EXTRA_PAIRING_GENERATION).orEmpty()
        val isGuestSession = extras.getBoolean(EXTRA_IS_GUEST_SESSION, false)
        val sessionFingerprint = extras.getString(EXTRA_SESSION_FINGERPRINT).orEmpty()

        ensureDownloadChannel(applicationContext)
        val notifId = notifIdCounter.incrementAndGet()
        val safeTitle = initialName.ifBlank { "媒体文件" }
        val progressNotif = buildNotification(
            context = applicationContext,
            title = "正在下载 $safeTitle",
            body = "正在通过加密会话获取文件…",
            ongoing = true
        )

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && params.isUserInitiatedJob) {
            setNotification(
                params,
                notifId,
                progressNotif,
                JOB_END_NOTIFICATION_POLICY_DETACH
            )
        } else {
            notifySafely(applicationContext, notifId, progressNotif)
        }

        downloadExecutor.execute {
            try {
                performDownload(
                    context = applicationContext,
                    url = url,
                    initialName = initialName,
                    initialMime = initialMime,
                    mode = mode,
                    pairingGeneration = pairingGeneration,
                    isGuestSession = isGuestSession,
                    sessionFingerprint = sessionFingerprint,
                    notifId = notifId,
                    callRegistry = activeCalls,
                    jobId = params.jobId,
                    mainHandler = mainHandler
                )
            } finally {
                activeCalls.remove(params.jobId)
                jobFinished(params, false)
            }
        }
        return true
    }

    override fun onStopJob(params: JobParameters?): Boolean {
        if (params != null) {
            activeCalls.remove(params.jobId)?.cancel()
        }
        return false
    }

    companion object {
        const val CHANNEL_DOWNLOADS = "my_ai_team_downloads"
        const val EXTRA_URL = "url"
        const val EXTRA_FILE_NAME = "file_name"
        const val EXTRA_MIME_TYPE = "mime_type"
        const val EXTRA_MODE = "mode"
        const val EXTRA_PAIRING_GENERATION = "pairing_generation"
        const val EXTRA_ESTIMATED_BYTES = "estimated_bytes"
        const val EXTRA_IS_GUEST_SESSION = "is_guest_session"
        const val EXTRA_SESSION_FINGERPRINT = "session_fingerprint"

        fun extractGuestSessionFingerprint(cookieHeader: String?): String? {
            if (cookieHeader.isNullOrBlank()) return null
            val parts = cookieHeader.split(';')
            for (part in parts) {
                val trimmed = part.trim()
                if (trimmed.startsWith("my_ai_team_guest_session=")) {
                    val value = trimmed.substringAfter("my_ai_team_guest_session=").trim()
                    if (value.isNotEmpty()) {
                        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
                        return digest.joinToString("") { "%02x".format(it) }
                    }
                }
            }
            return null
        }

        private fun isCookieHeaderValidForSession(
            cookieHeader: String?,
            isGuestSession: Boolean,
            sessionFingerprint: String
        ): Boolean {
            val liveFp = extractGuestSessionFingerprint(cookieHeader)
            return if (isGuestSession) {
                sessionFingerprint.isNotBlank() && liveFp != null && liveFp == sessionFingerprint
            } else {
                liveFp == null
            }
        }

        private fun isBoundSessionStillValid(
            safeUrl: String,
            isGuestSession: Boolean,
            sessionFingerprint: String
        ): Boolean {
            val cookieLookup = runCatching { CookieManager.getInstance().getCookie(safeUrl) }
            if (cookieLookup.isFailure) return false
            return isCookieHeaderValidForSession(cookieLookup.getOrNull(), isGuestSession, sessionFingerprint)
        }

        private val notifIdCounter = AtomicInteger(5000)
        private val downloadExecutor = Executors.newFixedThreadPool(2)
        private val downloadClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .followRedirects(false)
                .followSslRedirects(false)
                .build()
        }

        fun executeImmediateFallback(
            context: Context,
            url: String,
            fileName: String,
            mimeType: String,
            mode: MediaDownloadMode,
            pairingGeneration: String,
            isGuestSession: Boolean = false,
            sessionFingerprint: String = ""
        ) {
            val appCtx = context.applicationContext
            ensureDownloadChannel(appCtx)
            val notifId = notifIdCounter.incrementAndGet()
            val handler = Handler(Looper.getMainLooper())
            notifySafely(
                appCtx,
                notifId,
                buildNotification(appCtx, "正在下载 ${fileName.ifBlank { "文件" }}", "请稍候…", ongoing = true)
            )
            downloadExecutor.execute {
                performDownload(
                    context = appCtx,
                    url = url,
                    initialName = fileName,
                    initialMime = mimeType,
                    mode = mode,
                    pairingGeneration = pairingGeneration,
                    isGuestSession = isGuestSession,
                    sessionFingerprint = sessionFingerprint,
                    notifId = notifId,
                    callRegistry = null,
                    jobId = -1,
                    mainHandler = handler
                )
            }
        }

        private fun performDownload(
            context: Context,
            url: String,
            initialName: String,
            initialMime: String,
            mode: MediaDownloadMode,
            pairingGeneration: String,
            isGuestSession: Boolean = false,
            sessionFingerprint: String = "",
            notifId: Int,
            callRegistry: ConcurrentHashMap<Int, Call>?,
            jobId: Int,
            mainHandler: Handler
        ) {
            val configStore = ConfigStore(context)
            val pairing = configStore.snapshot()
            val serverUrl = pairing.settings.serverUrl
            val urlCheck = DownloadPolicy.validateDownloadUrl(url, serverUrl)
            val safeUrl = urlCheck.normalizedUrl?.takeIf { urlCheck.valid && WebPermissionPolicy.isSameOrigin(it, serverUrl) }
            var boundCall: Call? = null
            val fence = DownloadGenerationFence(
                pairingGeneration, configStore::withCurrent,
                { isBoundSessionStillValid(safeUrl ?: serverUrl, isGuestSession, sessionFingerprint) && boundCall?.isCanceled() != true },
                { boundCall?.cancel() }
            )
            fun reportStatus(title: String, detail: String, message: String = detail) {
                fence.reportStatus(
                    notify = { notifySafely(context, notifId, buildNotification(context, title, detail, ongoing = false)) },
                    post = { mainHandler.post(it) },
                    toast = { Toast.makeText(context, message, Toast.LENGTH_LONG).show() }
                )
            }
            if (safeUrl == null) {
                reportStatus("下载已阻止", "拒绝跨源或不安全的下载地址")
                return
            }

            val cookieLookup = runCatching { CookieManager.getInstance().getCookie(safeUrl) }
            val cookieHeader = cookieLookup.getOrNull()
            if (cookieLookup.isFailure || !isCookieHeaderValidForSession(cookieHeader, isGuestSession, sessionFingerprint)) {
                val err = if (isGuestSession) "访客会话已失效或变更，下载已取消" else "当前会话已变更，下载已取消"
                reportStatus("下载已取消", err)
                return
            }
            try {
                val reqBuilder = Request.Builder().url(safeUrl)
                if (!cookieHeader.isNullOrBlank()) {
                    reqBuilder.header("Cookie", cookieHeader)
                }
                if (!isGuestSession) {
                    val token = pairing.settings.accessToken
                    if (token.isNotBlank()) {
                        reqBuilder.header("Authorization", "Bearer $token")
                    }
                }
                val call = downloadClient.newCall(reqBuilder.build())
                boundCall = call
                if (callRegistry != null && jobId >= 0) {
                    callRegistry[jobId] = call
                }

                val pendingResponse = java.util.concurrent.CompletableFuture<okhttp3.Response>()
                val issued = dispatchBoundDownload(pairingGeneration, pairing.generation, configStore::withCurrent) {
                    // Serialize dispatch with re-pairing, but never wait for network I/O under the store lock.
                    call.enqueue(object : okhttp3.Callback {
                        override fun onFailure(call: Call, e: IOException) {
                            pendingResponse.completeExceptionally(e)
                        }

                        override fun onResponse(call: Call, response: okhttp3.Response) {
                            pendingResponse.complete(response)
                        }
                    })
                }
                if (!issued) {
                    val err = "当前配对已变更，下载已取消"
                    reportStatus("下载已取消", err)
                    return
                }
                pendingResponse.join().use { resp ->
                    if (!resp.isSuccessful) {
                        reportStatus("下载失败", "下载失败 (HTTP ${resp.code})")
                        return
                    }
                    val body = resp.body ?: throw IllegalStateException("响应内容为空")
                    val serverMime = resp.header("Content-Type") ?: initialMime
                    val safeMime = DownloadPolicy.normalizeMimeType(serverMime)
                    val contentDisp = resp.header("Content-Disposition")
                    val safeName = DownloadPolicy.sanitizeDownloadFileName(
                        rawUrl = safeUrl,
                        contentDisposition = contentDisp,
                        mimeType = safeMime,
                        explicitName = initialName.ifBlank { null }
                    )

                    val guardedStream = fence.guard(body.byteStream())

                    when (mode) {
                        MediaDownloadMode.SAVE_GALLERY -> {
                            val saveRes = MediaStoreHelper.saveStreamToGallery(
                                context = context,
                                inputStream = guardedStream,
                                fileName = safeName,
                                mimeType = safeMime,
                                publish = fence::publish
                            )
                            if (saveRes.ok) {
                                reportStatus("已保存到系统相册", saveRes.displayName, "已保存到系统相册：${saveRes.displayName}")
                            } else {
                                reportStatus("保存失败", saveRes.error ?: "保存相册失败")
                            }
                        }

                        MediaDownloadMode.SHARE_MEDIA -> {
                            val candidate = MediaShareHelper.prepareShareTarget(context, safeName, safeMime)
                            val (target, shareOutput) = MediaStoreHelper.createUniqueFileAtomically(
                                requireNotNull(candidate.parentFile), candidate.name
                            )
                            try {
                                shareOutput.use { output ->
                                    guardedStream.use { input ->
                                        val buf = ByteArray(16 * 1024)
                                        while (true) {
                                            if (call.isCanceled()) {
                                                throw IOException("下载已取消")
                                            }
                                            val read = input.read(buf)
                                            if (read == -1) break
                                            output.write(buf, 0, read)
                                        }
                                        output.flush()
                                    }
                                }
                                fence.publish {}
                                if (!target.isFile || target.length() <= 0L) {
                                    throw IllegalStateException("分享临时文件写入失败")
                                }
                                val posted = mainHandler.post {
                                    fence.completeStagedShare(
                                        target,
                                        prepare = { MediaShareHelper.prepareSystemShare(context, target, safeMime) },
                                        ready = {
                                            notifySafely(context, notifId, buildNotification(context, "分享文件已就绪", target.name, ongoing = false))
                                        },
                                        failed = {
                                            val err = "分享已取消或无法启动"
                                            notifySafely(context, notifId, buildNotification(context, "分享中断", err, ongoing = false))
                                            Toast.makeText(context, err, Toast.LENGTH_LONG).show()
                                        }
                                    )
                                }
                                if (!posted) throw IOException("无法拉起系统分享")
                            } catch (err: Exception) {
                                runCatching { target.delete() }
                                throw err
                            }
                        }

                        MediaDownloadMode.DOWNLOAD -> {
                            val dlRes = MediaStoreHelper.saveStreamToDownloads(
                                context = context,
                                inputStream = guardedStream,
                                fileName = safeName,
                                mimeType = safeMime,
                                publish = fence::publish
                            )
                            if (dlRes.ok) {
                                val locationLabel = dlRes.savedLocation ?: "Downloads/MyAiTeam"
                                reportStatus("下载完成", "$locationLabel：${dlRes.displayName}", "已下载到 $locationLabel：${dlRes.displayName}")
                            } else {
                                reportStatus("下载失败", dlRes.error ?: "保存下载失败")
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                reportStatus("下载中断", "无法完成下载，请重试")
            }
        }

        private fun ensureDownloadChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            val channel = NotificationChannel(
                CHANNEL_DOWNLOADS,
                context.getString(R.string.channel_downloads_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = context.getString(R.string.channel_downloads_desc)
                setShowBadge(false)
            }
            nm.createNotificationChannel(channel)
        }

        private fun buildNotification(
            context: Context,
            title: String,
            body: String,
            ongoing: Boolean
        ): Notification {
            return NotificationCompat.Builder(context, CHANNEL_DOWNLOADS)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(title)
                .setContentText(body)
                .setOngoing(ongoing)
                .setOnlyAlertOnce(true)
                .setAutoCancel(!ongoing)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build()
        }

        private fun hasNotificationPermission(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
            return ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        }

        @SuppressLint("MissingPermission")
        private fun notifySafely(context: Context, id: Int, notification: Notification) {
            if (!hasNotificationPermission(context)) return
            try {
                NotificationManagerCompat.from(context).notify(id, notification)
            } catch (_: SecurityException) {
                // Permission revoked concurrently on Android 13+
            }
        }
    }
}
