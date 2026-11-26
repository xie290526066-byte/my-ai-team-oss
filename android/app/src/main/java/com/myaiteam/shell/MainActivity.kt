package com.myaiteam.shell

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.text.TextUtils
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsetsController
import android.webkit.CookieManager
import android.webkit.JsResult
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {

    private lateinit var configStore: ConfigStore
    private lateinit var rootView: LinearLayout
    private lateinit var topBar: LinearLayout
    private lateinit var webView: WebView
    private lateinit var navBarBackdrop: View
    private lateinit var statusLabel: TextView
    private lateinit var batteryBtn: Button
    private lateinit var backCallback: OnBackPressedCallback
    private var lastSystemInsets: Insets = Insets.NONE
    private var nativeTopBarCollapsedByWeb: Boolean = false
    private var webThemeIsDark: Boolean = false
    private var hasThreeButtonBottomBar: Boolean = false
    private var pendingBarAppearanceSync: Runnable? = null

    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingAudioPermRequest: PermissionRequest? = null
    private var isWebPageReady: Boolean = false
    private var pendingRoomId: String? = null
    private val pendingShares = mutableListOf<DraftShareBatch<Uri>>()
    private var pendingDownloadRequest: PendingDownloadRequest? = null
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val authClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        val cb = pendingFileCallback
        pendingFileCallback = null
        if (uris.isNullOrEmpty()) {
            cb?.onReceiveValue(null)
        } else {
            cb?.onReceiveValue(uris.toTypedArray())
        }
    }

    private val singleFileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri ->
        val cb = pendingFileCallback
        pendingFileCallback = null
        if (uri == null) {
            cb?.onReceiveValue(null)
        } else {
            cb?.onReceiveValue(arrayOf(uri))
        }
    }

    private val notificationPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted && configStore.pushEnabled && configStore.hasValidConfig()) {
            PushForegroundService.start(this, reconnect = true)
        }
    }

    private val storagePermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val req = pendingDownloadRequest
        pendingDownloadRequest = null
        if (req == null) return@registerForActivityResult
        if (granted || req.mode != MediaDownloadMode.SAVE_GALLERY) {
            MediaDownloadScheduler.enqueue(
                context = this,
                url = req.url,
                fileName = req.fileName,
                mimeType = req.mimeType,
                estimatedBytes = req.estimatedBytes,
                mode = req.mode,
                pairingGeneration = req.pairingGeneration,
                isGuestSession = req.isGuestSession,
                sessionFingerprint = req.sessionFingerprint
            )
        } else {
            Toast.makeText(this, "未授予存储权限，无法保存到相册", Toast.LENGTH_LONG).show()
        }
    }

    private val audioPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val req = pendingAudioPermRequest
        pendingAudioPermRequest = null
        if (req == null) return@registerForActivityResult
        if (granted) {
            val grantable = WebPermissionPolicy.filterGrantableAudioResources(
                requestOrigin = req.origin?.toString(),
                configuredServerUrl = configStore.serverUrl,
                requestedResources = req.resources
            )
            if (grantable.isNotEmpty()) {
                runCatching { req.grant(grantable) }.onFailure { req.deny() }
            } else {
                req.deny()
            }
        } else {
            req.deny()
            Toast.makeText(this, "未授予麦克风权限，无法使用语音识别", Toast.LENGTH_LONG).show()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val isNightMode =
            (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES
        webThemeIsDark = isNightMode
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = if (isNightMode) {
                SystemBarStyle.dark(Color.TRANSPARENT)
            } else {
                SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
            }
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        configStore = ConfigStore(applicationContext)

        val initialBgColor = Color.parseColor(if (isNightMode) "#141312" else "#F6F4EF")
        window.setBackgroundDrawable(ColorDrawable(initialBgColor))

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(initialBgColor)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        rootView = root

        topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#111827"))
            setPadding(dpToPx(12), 0, dpToPx(8), 0)
        }
        statusLabel = TextView(this).apply {
            text = getString(R.string.app_name)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setTextColor(Color.parseColor("#F9FAFB"))
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            setHorizontallyScrolling(false)
            includeFontPadding = false
            layoutParams = LinearLayout.LayoutParams(
                0,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                1f
            ).apply {
                marginEnd = dpToPx(2)
            }
        }
        batteryBtn = createTopBarButton(
            label = getString(R.string.btn_battery_whitelist),
            accent = true
        ) { requestBatteryOptimizationExemption() }
        val settingsBtn = createTopBarButton(
            label = getString(R.string.btn_settings)
        ) { showSettingsDialog() }
        val reloadBtn = createTopBarButton(
            label = getString(R.string.btn_reload)
        ) {
            webView.clearCache(true)
            connectAndLoad()
        }
        topBar.addView(statusLabel)
        topBar.addView(batteryBtn)
        topBar.addView(settingsBtn)
        topBar.addView(reloadBtn)

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }
        configureWebView(webView)

        navBarBackdrop = View(this).apply {
            visibility = View.GONE
            setBackgroundColor(Color.parseColor(if (isNightMode) "#E4E0D8" else "#F6F4EF"))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0
            )
        }

        root.addView(topBar)
        root.addView(webView)
        root.addView(navBarBackdrop)

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, windowInsets ->
            val sysAndCutout = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val navInsets = windowInsets.getInsets(WindowInsetsCompat.Type.navigationBars())
            val tappableInsets = windowInsets.getInsets(WindowInsetsCompat.Type.tappableElement())
            val bottomSafe = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )
            val imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime()) ||
                bottomSafe.bottom > navInsets.bottom
            val showThreeButtonBacking = !imeVisible && tappableInsets.bottom > 0
            val navBackingHeight = if (showThreeButtonBacking) {
                maxOf(tappableInsets.bottom, navInsets.bottom)
            } else {
                0
            }
            val prevThreeButton = hasThreeButtonBottomBar
            hasThreeButtonBottomBar = showThreeButtonBacking
            lastSystemInsets = sysAndCutout

            topBar.setPadding(
                sysAndCutout.left + dpToPx(12),
                sysAndCutout.top,
                sysAndCutout.right + dpToPx(8),
                0
            )
            val rootTopPad = if (nativeTopBarCollapsedByWeb && topBar.visibility == View.GONE) sysAndCutout.top else 0
            root.setPadding(0, rootTopPad, 0, if (showThreeButtonBacking) 0 else bottomSafe.bottom)

            val navLp = navBarBackdrop.layoutParams as LinearLayout.LayoutParams
            if (navLp.height != navBackingHeight) {
                navLp.height = navBackingHeight
                navBarBackdrop.layoutParams = navLp
            }
            navBarBackdrop.visibility = if (showThreeButtonBacking) View.VISIBLE else View.GONE
            updateNavBarBackdropColor()
            if (prevThreeButton != showThreeButtonBacking) {
                applyCurrentSystemBarController()
                window.decorView.post { applyCurrentSystemBarController() }
            }

            val wvLp = webView.layoutParams as LinearLayout.LayoutParams
            if (wvLp.leftMargin != sysAndCutout.left || wvLp.rightMargin != sysAndCutout.right) {
                wvLp.leftMargin = sysAndCutout.left
                wvLp.rightMargin = sysAndCutout.right
                webView.layoutParams = wvLp
            }

            WindowInsetsCompat.Builder(windowInsets)
                .setInsets(
                    WindowInsetsCompat.Type.systemBars() or
                        WindowInsetsCompat.Type.displayCutout() or
                        WindowInsetsCompat.Type.ime(),
                    Insets.NONE
                )
                .build()
        }

        setContentView(root)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = !isNightMode
        }
        ViewCompat.requestApplyInsets(root)

        backCallback = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (isWebPageReady && WebPermissionPolicy.isSameOrigin(webView.url, configStore.serverUrl)) {
                    webView.evaluateJavascript(
                        "(function(){try{return typeof window.__myAiTeamHandleBack==='function'&&window.__myAiTeamHandleBack()===true;}catch(e){return false;}})()"
                    ) { raw ->
                        if (raw?.trim() == "true") {
                            return@evaluateJavascript
                        }
                        performDefaultBackNavigation()
                    }
                } else {
                    performDefaultBackNavigation()
                }
            }
        }
        onBackPressedDispatcher.addCallback(this, backCallback)

        updateBatteryButtonVisibility()
        handleIncomingIntent(intent, fromNewIntent = false)

        if (configStore.hasInitError()) {
            showEncryptedStoreRecoveryDialog()
        } else if (configStore.hasValidConfig()) {
            if (configStore.pushEnabled) {
                requestNotificationPermissionIfNeeded()
                PushForegroundService.start(this)
            }
            connectAndLoad()
        } else {
            showSettingsDialog()
        }
    }

    override fun onStart() {
        super.onStart()
        isActivityForeground = true
    }

    override fun onStop() {
        isActivityForeground = false
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent, fromNewIntent = true)
    }

    override fun onResume() {
        super.onResume()
        if (::backCallback.isInitialized) {
            backCallback.isEnabled = true
        }
        updateBatteryButtonVisibility()
        syncSystemBarAppearance()
        if (isWebPageReady) {
            syncNativeShellInfoToWeb()
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && ::rootView.isInitialized) {
            syncSystemBarAppearance()
        }
    }

    private fun performDefaultBackNavigation() {
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            backCallback.isEnabled = false
            onBackPressedDispatcher.onBackPressed()
        }
    }

    private fun setNativeTopBarCollapsed(collapsed: Boolean) {
        nativeTopBarCollapsedByWeb = collapsed
        topBar.visibility = if (collapsed) View.GONE else View.VISIBLE
        syncSystemBarAppearance()
        ViewCompat.requestApplyInsets(rootView)
    }

    private fun updateNavBarBackdropColor() {
        if (!::navBarBackdrop.isInitialized) return
        val backingHex = if (webThemeIsDark) "#E4E0D8" else "#F6F4EF"
        navBarBackdrop.setBackgroundColor(Color.parseColor(backingHex))
    }

    private fun syncSystemBarAppearance() {
        val useDarkTopBar = !nativeTopBarCollapsedByWeb || topBar.visibility != View.GONE
        applySystemBarAppearance(isDark = webThemeIsDark, useDarkTopBar = useDarkTopBar)
    }

    private fun applyCurrentSystemBarController() {
        if (isFinishing || isDestroyed) return
        val isDark = webThemeIsDark
        val useDarkTopBar = !nativeTopBarCollapsedByWeb || topBar.visibility != View.GONE
        val lightStatusIcons = !isDark && !useDarkTopBar
        val lightNavIcons = if (hasThreeButtonBottomBar) true else !isDark
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = lightStatusIcons
            isAppearanceLightNavigationBars = lightNavIcons
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val statusMask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
            val navMask = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            val appearance = (if (lightStatusIcons) statusMask else 0) or
                (if (lightNavIcons) navMask else 0)
            window.insetsController?.setSystemBarsAppearance(appearance, statusMask or navMask)
        }
    }

    private fun applySystemBarAppearance(isDark: Boolean, useDarkTopBar: Boolean = false) {
        webThemeIsDark = isDark
        val lightStatusIcons = !isDark && !useDarkTopBar
        val lightNavIcons = if (hasThreeButtonBottomBar) true else !isDark
        val bgColor = Color.parseColor(if (isDark) "#141312" else "#F6F4EF")
        rootView.setBackgroundColor(bgColor)
        window.setBackgroundDrawable(ColorDrawable(bgColor))
        updateNavBarBackdropColor()
        enableEdgeToEdge(
            statusBarStyle = if (lightStatusIcons) {
                SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
            } else {
                SystemBarStyle.dark(Color.TRANSPARENT)
            },
            navigationBarStyle = if (lightNavIcons) {
                SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
            } else {
                SystemBarStyle.dark(Color.TRANSPARENT)
            }
        )
        applyCurrentSystemBarController()
        pendingBarAppearanceSync?.let { window.decorView.removeCallbacks(it) }
        val deferredSync = Runnable { applyCurrentSystemBarController() }
        pendingBarAppearanceSync = deferredSync
        window.decorView.post(deferredSync)
        window.decorView.postDelayed(deferredSync, 120L)
    }

    override fun onDestroy() {
        pendingBarAppearanceSync?.let { window.decorView.removeCallbacks(it) }
        pendingBarAppearanceSync = null
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = null
        pendingAudioPermRequest?.deny()
        pendingAudioPermRequest = null
        webView.destroy()
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun dpToPx(dp: Int): Int =
        (dp * resources.displayMetrics.density + 0.5f).toInt()

    private fun createTopBarButton(
        label: String,
        accent: Boolean = false,
        onClick: () -> Unit
    ): Button {
        val fillColor = Color.parseColor(if (accent) "#065F46" else "#1F2937")
        val strokeColor = Color.parseColor(if (accent) "#10B981" else "#374151")
        val textColor = Color.parseColor(if (accent) "#ECFDF5" else "#E5E7EB")
        val rippleColor = ColorStateList.valueOf(Color.parseColor("#33FFFFFF"))
        val radius = dpToPx(8).toFloat()

        val insetV = dpToPx(8)
        val insetH = dpToPx(2)
        val content = InsetDrawable(
            GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = radius
                setColor(fillColor)
                setStroke(dpToPx(1), strokeColor)
            },
            insetH, insetV, insetH, insetV
        )
        val mask = InsetDrawable(
            GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = radius
                setColor(Color.WHITE)
            },
            insetH, insetV, insetH, insetV
        )

        return Button(this).apply {
            text = label
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setTextColor(textColor)
            setAllCaps(false)
            maxLines = 1
            includeFontPadding = false
            minWidth = dpToPx(48)
            minimumWidth = dpToPx(48)
            minHeight = dpToPx(48)
            minimumHeight = dpToPx(48)
            stateListAnimator = null
            background = RippleDrawable(rippleColor, content, mask)
            setPadding(dpToPx(10), dpToPx(6), dpToPx(10), dpToPx(6))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dpToPx(48)
            ).apply {
                marginStart = dpToPx(2)
            }
            setOnClickListener { onClick() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(wv: WebView) {
        val ws = wv.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.allowContentAccess = true
        ws.allowFileAccess = false
        ws.allowFileAccessFromFileURLs = false
        ws.allowUniversalAccessFromFileURLs = false
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.databaseEnabled = false

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false)

        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                isWebPageReady = false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (WebPermissionPolicy.isSameOrigin(url, configStore.serverUrl)) {
                    isWebPageReady = true
                    syncNativeShellInfoToWeb()
                    flushPendingWebHooks()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    runOnUiThread {
                        setNativeTopBarCollapsed(false)
                        applySystemBarAppearance(isDark = false, useDarkTopBar = true)
                    }
                }
            }

            override fun onReceivedSslError(
                view: WebView?,
                handler: SslErrorHandler?,
                error: SslError?
            ) {
                // Reject invalid TLS certificates strictly (fail closed)
                handler?.cancel()
                runOnUiThread {
                    setNativeTopBarCollapsed(false)
                    applySystemBarAppearance(isDark = false, useDarkTopBar = true)
                    statusLabel.text = getString(R.string.status_tls_blocked)
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle(R.string.tls_error_title)
                        .setMessage(R.string.tls_error_body)
                        .setPositiveButton(android.R.string.ok, null)
                        .show()
                }
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val target = request?.url ?: return false
                val configuredUri = runCatching { Uri.parse(configStore.serverUrl) }.getOrNull()
                val configuredHost = configuredUri?.host
                val configuredScheme = configuredUri?.scheme
                if (configuredHost != null &&
                    configuredScheme != null &&
                    target.userInfo.isNullOrEmpty() &&
                    target.encodedAuthority?.contains('@') != true &&
                    target.host.equals(configuredHost, ignoreCase = true) &&
                    target.scheme.equals(configuredScheme, ignoreCase = true) &&
                    effectivePort(target) == effectivePort(configuredUri)
                ) {
                    return false
                }
                if (request.isForMainFrame && target.scheme.equals("https", ignoreCase = true)) {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, target)) }
                }
                return true
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onJsAlert(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message ?: "")
                    .setPositiveButton(android.R.string.ok) { _, _ -> result?.confirm() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                val req = request ?: return
                val grantable = WebPermissionPolicy.filterGrantableAudioResources(
                    requestOrigin = req.origin?.toString(),
                    configuredServerUrl = configStore.serverUrl,
                    requestedResources = req.resources
                )
                if (grantable.isEmpty()) {
                    req.deny()
                    return
                }
                runOnUiThread {
                    if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                        == PackageManager.PERMISSION_GRANTED
                    ) {
                        runCatching { req.grant(grantable) }.onFailure { req.deny() }
                    } else {
                        pendingAudioPermRequest?.deny()
                        pendingAudioPermRequest = req
                        audioPermLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                runOnUiThread {
                    if (request != null && pendingAudioPermRequest == request) {
                        pendingAudioPermRequest = null
                    }
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = filePathCallback
                if (filePathCallback == null) {
                    return false
                }
                val accept = FileChooserMimeNormalizer.normalizeAcceptTypes(
                    acceptTypes = fileChooserParams?.acceptTypes,
                    isCaptureEnabled = fileChooserParams?.isCaptureEnabled == true
                ) { ext ->
                    MimeTypeMap.getSingleton()?.getMimeTypeFromExtension(ext)
                }
                val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                return try {
                    if (allowMultiple) {
                        fileChooserLauncher.launch(accept)
                    } else {
                        singleFileChooserLauncher.launch(accept)
                    }
                    true
                } catch (_: Exception) {
                    pendingFileCallback?.onReceiveValue(null)
                    pendingFileCallback = null
                    true
                }
            }
        }

        wv.setDownloadListener { url, _, contentDisposition, mimetype, contentLength ->
            val pairing = configStore.snapshot()
            val check = DownloadPolicy.validateDownloadUrl(url, pairing.settings.serverUrl)
            if (!check.valid || check.normalizedUrl == null) {
                Toast.makeText(
                    this,
                    "已阻止不安全或跨源下载",
                    Toast.LENGTH_LONG
                ).show()
                return@setDownloadListener
            }
            val safeMime = DownloadPolicy.normalizeMimeType(mimetype)
            val safeName = DownloadPolicy.sanitizeDownloadFileName(
                rawUrl = check.normalizedUrl,
                contentDisposition = contentDisposition,
                mimeType = safeMime
            )
            enqueueAuthenticatedMediaTask(
                url = check.normalizedUrl,
                fileName = safeName,
                mimeType = safeMime,
                estimatedBytes = contentLength.coerceAtLeast(0L),
                mode = MediaDownloadMode.DOWNLOAD,
                pairingGeneration = pairing.generation
            )
        }

        syncWebMessageBridge(wv)
    }

    private fun syncWebMessageBridge(wv: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            return
        }
        runCatching { WebViewCompat.removeWebMessageListener(wv, WEB_BRIDGE_NAME) }
        val serverOrigin = WebPermissionPolicy.extractOrigin(configStore.serverUrl) ?: return
        val allowedOriginRules = setOf(serverOrigin)
        WebViewCompat.addWebMessageListener(
            wv,
            WEB_BRIDGE_NAME,
            allowedOriginRules
        ) { _, message, sourceOrigin, isMainFrame, _ ->
            if (!isMainFrame || !WebPermissionPolicy.isSameOrigin(sourceOrigin.toString(), configStore.serverUrl)) {
                return@addWebMessageListener
            }
            val raw = message.data ?: return@addWebMessageListener
            runOnUiThread {
                handleNativeMediaBridgeMessage(raw)
            }
        }
    }

    private fun syncNativeShellInfoToWeb() {
        if (!isWebPageReady || !WebPermissionPolicy.isSameOrigin(webView.url, configStore.serverUrl)) {
            return
        }
        val pm = getSystemService(PowerManager::class.java)
        val batteryWhitelisted = pm?.isIgnoringBatteryOptimizations(packageName) == true
        val info = JSONObject()
            .put("versionCode", BuildConfig.VERSION_CODE)
            .put("versionName", BuildConfig.VERSION_NAME)
            .put("batteryWhitelisted", batteryWhitelisted)
            .put("connected", true)
        val js = "(function(info){window.__myAiTeamNativeShell=info;if(typeof window.__myAiTeamOnNativeShellSync==='function'){window.__myAiTeamOnNativeShellSync(info);}return document.documentElement&&document.documentElement.getAttribute('data-theme')==='dark';})($info);"
        webView.evaluateJavascript(js) { raw ->
            webThemeIsDark = raw?.trim() == "true"
            syncSystemBarAppearance()
        }
    }

    private fun handleNativeMediaBridgeMessage(rawJson: String) {
        val json = runCatching { JSONObject(rawJson) }.getOrNull() ?: return
        val action = json.optString("action", "").trim()
        when (action) {
            "native_ready" -> {
                setNativeTopBarCollapsed(true)
                return
            }
            "sync_theme" -> {
                webThemeIsDark = json.optBoolean("dark", false)
                syncSystemBarAppearance()
                return
            }
            "open_settings" -> {
                showSettingsDialog()
                return
            }
            "request_battery_whitelist" -> {
                requestBatteryOptimizationExemption()
                return
            }
            "hard_reload" -> {
                webView.clearCache(true)
                connectAndLoad()
                return
            }
        }
        val mode = when (action) {
            "save_gallery" -> MediaDownloadMode.SAVE_GALLERY
            "share_media" -> MediaDownloadMode.SHARE_MEDIA
            "download" -> MediaDownloadMode.DOWNLOAD
            else -> return
        }
        val rawUrl = json.optString("url", "")
        val pairing = configStore.snapshot()
        val check = DownloadPolicy.resolveAndValidateDownloadUrl(rawUrl, pairing.settings.serverUrl)
        if (!check.valid || check.normalizedUrl == null) {
            Toast.makeText(this, "已阻止不安全或跨源媒体请求", Toast.LENGTH_LONG).show()
            return
        }
        val rawMime = json.optString("mime", "")
        val kind = json.optString("kind", "")
        val fallbackMime = when {
            rawMime.isNotBlank() -> rawMime
            kind == "video" -> "video/mp4"
            kind == "audio" -> "audio/mpeg"
            kind == "image" -> "image/png"
            else -> "application/octet-stream"
        }
        val safeMime = DownloadPolicy.normalizeMimeType(fallbackMime)
        val safeName = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = check.normalizedUrl,
            contentDisposition = null,
            mimeType = safeMime,
            explicitName = json.optString("name", "").ifBlank { null }
        )
        enqueueAuthenticatedMediaTask(
            url = check.normalizedUrl,
            fileName = safeName,
            mimeType = safeMime,
            estimatedBytes = 0L,
            mode = mode,
            pairingGeneration = pairing.generation
        )
    }

    private fun enqueueAuthenticatedMediaTask(
        url: String,
        fileName: String,
        mimeType: String,
        estimatedBytes: Long,
        mode: MediaDownloadMode,
        pairingGeneration: String
    ) {
        if (pairingGeneration.isBlank()) {
            Toast.makeText(this, "缺少有效配对，下载已取消", Toast.LENGTH_LONG).show()
            return
        }
        val cookieLookup = runCatching { CookieManager.getInstance().getCookie(url) }
        val currentCookies = cookieLookup.getOrNull().orEmpty()
        val currentPageUrl = runCatching { webView.url }.getOrNull().orEmpty()
        val currentPagePath = runCatching { Uri.parse(currentPageUrl).path.orEmpty() }.getOrDefault("")
        val guestFingerprint = MediaDownloadJobService.extractGuestSessionFingerprint(currentCookies)
        // Fail-closed: treat as guest if on /guest page, guest cookie exists, or CookieManager lookup failed
        val isGuestSession = guestFingerprint != null ||
            currentPagePath.startsWith("/guest") ||
            cookieLookup.isFailure
        if ((mode == MediaDownloadMode.SAVE_GALLERY || mode == MediaDownloadMode.DOWNLOAD) &&
            Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            !MediaStoreHelper.hasLegacyStoragePermission(this)
        ) {
            pendingDownloadRequest = PendingDownloadRequest(
                url = url,
                fileName = fileName,
                mimeType = mimeType,
                estimatedBytes = estimatedBytes,
                mode = mode,
                pairingGeneration = pairingGeneration,
                isGuestSession = isGuestSession,
                sessionFingerprint = guestFingerprint.orEmpty()
            )
            storagePermLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            return
        }
        MediaDownloadScheduler.enqueue(
            context = this,
            url = url,
            fileName = fileName,
            mimeType = mimeType,
            estimatedBytes = estimatedBytes,
            mode = mode,
            pairingGeneration = pairingGeneration,
            isGuestSession = isGuestSession,
            sessionFingerprint = guestFingerprint.orEmpty()
        )
        val hint = when (mode) {
            MediaDownloadMode.SAVE_GALLERY -> "正在保存到系统相册…"
            MediaDownloadMode.SHARE_MEDIA -> "正在准备系统分享…"
            MediaDownloadMode.DOWNLOAD -> "已加入下载队列：$fileName"
        }
        Toast.makeText(this, hint, Toast.LENGTH_SHORT).show()
    }

    private fun effectivePort(uri: Uri): Int {
        if (uri.port != -1) return uri.port
        return when {
            uri.scheme.equals("https", ignoreCase = true) -> 443
            uri.scheme.equals("http", ignoreCase = true) -> 80
            else -> -1
        }
    }

    private fun connectAndLoad() {
        val pairing = configStore.snapshot()
        val validation = UrlValidator.validateAndNormalize(
            pairing.settings.serverUrl,
            allowLocalHttpDebug = pairing.settings.allowLocalHttpDebug
        )
        val baseUrl = validation.normalizedUrl
        val token = pairing.settings.accessToken
        if (!validation.valid || baseUrl == null || token.isBlank()) {
            statusLabel.text = getString(R.string.status_unconfigured)
            showSettingsDialog()
            return
        }

        statusLabel.text = getString(R.string.status_connecting)
        checkAndLoad(baseUrl, token, pairing.generation)
    }

    private fun checkAndLoad(baseUrl: String, token: String, generation: String, replacement: PairingSettings? = null) {
        ioExecutor.execute {
            val outcome = authenticateSessionCookie(baseUrl, token)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                val applied = outcome.activateIfCurrent(generation, replacement, configStore::withCurrent, configStore::savePairing) { cookies ->
                    val cm = CookieManager.getInstance()
                    for (c in cookies) cm.setCookie(baseUrl, c)
                    cm.flush()
                    if (replacement != null) {
                        if (replacement.pushEnabled) {
                            requestNotificationPermissionIfNeeded()
                            PushForegroundService.start(this, reconnect = true)
                        } else {
                            PushForegroundService.stop(this)
                        }
                    }
                    statusLabel.text = getString(R.string.status_connected)
                    syncWebMessageBridge(webView)
                    webView.loadUrl(buildTargetUrl(baseUrl, pendingRoomId))
                }
                if (!applied && replacement != null) {
                    val message = if (outcome.ok) "配置已变更，请重新打开设置" else outcome.message
                    Toast.makeText(this, message, Toast.LENGTH_LONG).show()
                } else if (!outcome.ok) {
                    configStore.withCurrent(generation) {
                        statusLabel.text = when (outcome.httpCode) {
                            401 -> getString(R.string.status_auth_failed)
                            403 -> "访问被拒绝 (403)"
                            else -> "连接异常"
                        }
                        Toast.makeText(this, outcome.message, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
    }

    private fun buildTargetUrl(baseUrl: String, roomId: String?): String {
        val safeRoom = ShareIntentParser.sanitizeRoomId(roomId) ?: return baseUrl
        return "$baseUrl#room=${URLEncoder.encode(safeRoom, "UTF-8")}"
    }

    private fun handleIncomingIntent(incoming: Intent?, fromNewIntent: Boolean) {
        if (incoming == null) return

        val deepLinkRoom = ShareIntentParser.sanitizeRoomId(incoming.getStringExtra(EXTRA_ROOM_ID))
        val invalidShareRoom = incoming.hasExtra(EXTRA_ROOM_ID) && deepLinkRoom == null
        if (deepLinkRoom != null) {
            // An unresolved share predating this link must not use the newly selected room.
            if (pendingShares.removeAll { it.roomId == null }) {
                Toast.makeText(this, "目标房间不可用，未添加分享内容", Toast.LENGTH_SHORT).show()
            }
            pendingRoomId = deepLinkRoom
            incoming.removeExtra(EXTRA_ROOM_ID)
        }

        when (incoming.action) {
            Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> {
                val subject = incoming.getStringExtra(Intent.EXTRA_SUBJECT)
                val rawText = incoming.getStringExtra(Intent.EXTRA_TEXT)
                    ?: incoming.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                val sanitized = ShareIntentParser.sanitizeSharedText(subject, rawText)
                val streams = if (incoming.action == Intent.ACTION_SEND_MULTIPLE) {
                    IntentCompat.getParcelableArrayListExtra(incoming, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                } else {
                    listOfNotNull(IntentCompat.getParcelableExtra(incoming, Intent.EXTRA_STREAM, Uri::class.java))
                }
                if (sanitized != null || streams.isNotEmpty()) {
                    if (invalidShareRoom) {
                        Toast.makeText(this, "目标房间不可用，未添加分享内容", Toast.LENGTH_SHORT).show()
                    } else {
                        stageInboundShare(sanitized, streams, pendingRoomId)
                    }
                }
                incoming.action = Intent.ACTION_MAIN
                incoming.removeExtra(Intent.EXTRA_SUBJECT)
                incoming.removeExtra(Intent.EXTRA_TEXT)
                incoming.removeExtra(Intent.EXTRA_STREAM)
            }
        }

        if (fromNewIntent) {
            if (isWebPageReady && WebPermissionPolicy.isSameOrigin(webView.url, configStore.serverUrl)) {
                flushPendingWebHooks()
            } else if (configStore.hasValidConfig()) {
                connectAndLoad()
            }
        }
    }

    internal class DraftShareBatch<T> private constructor(private val generation: String, private val serverUrl: String, val roomId: String?) {
        val uris = mutableListOf<T>()
        var text: String? = null

        fun matchesPairing(gen: String, url: String) = generation == gen && serverUrl == url

        fun withRoom(
            withCurrent: (String, () -> Unit) -> Boolean,
            pageMatches: (String) -> Boolean,
            readRoom: ((String?) -> Unit) -> Unit,
            onUnavailable: () -> Unit,
            deliver: (String) -> Unit
        ) {
            ifCurrent(withCurrent, pageMatches) {
                if (roomId != null) {
                    deliver(roomId)
                } else {
                    readRoom { target ->
                        ifCurrent(withCurrent, pageMatches) {
                            if (target.isNullOrBlank() || target != ShareIntentParser.sanitizeRoomId(target)) onUnavailable()
                            else deliver(target)
                        }
                    }
                }
            }
        }

        fun ifCurrent(withCurrent: (String, () -> Unit) -> Boolean, pageMatches: (String) -> Boolean, effect: () -> Unit) {
            withCurrent(generation) { if (pageMatches(serverUrl)) effect() }
        }

        companion object {
            fun <T> forPairing(
                previous: DraftShareBatch<T>?,
                generation: String,
                serverUrl: String,
                roomId: String? = null,
                onUnpaired: () -> Unit = {}
            ): DraftShareBatch<T>? {
                if (generation.isBlank() || serverUrl.isBlank()) {
                    onUnpaired()
                    return null
                }
                return previous?.takeIf { it.matchesPairing(generation, serverUrl) && it.roomId == roomId }
                    ?: DraftShareBatch<T>(generation, serverUrl, roomId)
            }
        }
    }

    private fun sharePageMatches(url: String) =
        isWebPageReady && configStore.serverUrl == url && WebPermissionPolicy.isSameOrigin(webView.url, url)

    private fun stageInboundShare(text: String?, uris: List<Uri>, roomId: String?) {
        val pairing = configStore.snapshot()
        val url = pairing.settings.serverUrl
        pendingShares.removeAll { !it.matchesPairing(pairing.generation, url) }
        val previous = pendingShares.firstOrNull { it.roomId == roomId }
        val batch = DraftShareBatch.forPairing(previous, pairing.generation, url, roomId) {
            Toast.makeText(this, "请先配对，再重新分享内容", Toast.LENGTH_SHORT).show()
        } ?: return
        if (text != null) {
            // Keep the existing single pending text slot, without moving any queued images.
            pendingShares.forEach { it.text = null }
            batch.text = text
        }
        if (previous == null) pendingShares.add(batch)
        val otherImageCount = pendingShares.sumOf { if (it === batch) 0 else it.uris.size }
        val pendingShareImageUris = batch.uris
        var rejectedNonContent = false
        for (rawUri in uris) {
            val uri = rawUri.normalizeScheme()
            if (uri.scheme == "content") {
                if (pendingShareImageUris.size + otherImageCount >= DownloadPolicy.MAX_SHARE_IMAGES) {
                    break
                }
                if (!pendingShareImageUris.contains(uri)) {
                    pendingShareImageUris.add(uri)
                }
            } else {
                rejectedNonContent = true
            }
        }
        pendingShares.removeAll { it.text == null && it.uris.isEmpty() }
        if (rejectedNonContent && pendingShareImageUris.isEmpty()) {
            Toast.makeText(this, "仅支持从系统相册通过 content:// 分享图片", Toast.LENGTH_SHORT).show()
        }
    }

    private fun flushPendingWebHooks() {
        if (!isWebPageReady || !WebPermissionPolicy.isSameOrigin(webView.url, configStore.serverUrl)) {
            return
        }
        val roomId = pendingRoomId
        if (roomId != null) {
            pendingRoomId = null
            val quotedRoom = JSONObject.quote(roomId)
            val js = "(function(r){try{window.location.hash='room='+encodeURIComponent(r);}catch(e){}if(typeof window.__myAiTeamSelectRoom==='function'){window.__myAiTeamSelectRoom(r);}})($quotedRoom);"
            webView.evaluateJavascript(js, null)
        }
        val shares = pendingShares.toList()
        pendingShares.clear()
        for (batch in shares) {
            batch.withRoom(configStore::withCurrent, ::sharePageMatches, { receive ->
                val js = "typeof window.__myAiTeamGetImageShareRoomId === 'function' ? window.__myAiTeamGetImageShareRoomId() : null"
                webView.evaluateJavascript(js) { result ->
                    receive(runCatching { JSONArray("[$result]").opt(0) as? String }.getOrNull())
                }
            }, {
                Toast.makeText(this, "目标房间不可用，未添加分享内容", Toast.LENGTH_SHORT).show()
            }) { target ->
                batch.text?.let { text ->
                    // Never fall back to a legacy receiver that ignores the destination.
                    val payload = JSONObject().put("roomId", target).put("text", text)
                    webView.evaluateJavascript("typeof window.__myAiTeamReceiveRoomShare === 'function' && window.__myAiTeamReceiveRoomShare($payload)", null)
                }
                if (batch.uris.isNotEmpty()) deliverSharedImagesToDraft(batch, target)
            }
        }
    }

    private fun deliverSharedImagesToDraft(batch: DraftShareBatch<Uri>, roomId: String) {
        val boundedUris = batch.uris.take(DownloadPolicy.MAX_SHARE_IMAGES)
        ioExecutor.execute {
            val itemsArray = JSONArray()
            var skippedCount = 0
            for ((idx, uri) in boundedUris.withIndex()) {
                val staged = readBoundedSharedImage(uri, idx)
                if (staged != null) {
                    itemsArray.put(staged)
                } else {
                    skippedCount++
                }
            }
            runOnUiThread {
                batch.ifCurrent(configStore::withCurrent, ::sharePageMatches) {
                    if (itemsArray.length() == 0) {
                        if (skippedCount > 0) {
                            Toast.makeText(this, "分享图片格式不支持或超出大小限制", Toast.LENGTH_LONG).show()
                        }
                        return@ifCurrent
                    }
                    // Older receivers understand files but ignore the destination. Do not deliver to them.
                    val js = "typeof window.__myAiTeamGetImageShareRoomId === 'function' && window.__myAiTeamReceiveShareImages && window.__myAiTeamReceiveShareImages(" +
                        JSONObject().put("roomId", roomId).put("files", itemsArray).toString() +
                        ")"
                    webView.evaluateJavascript(js, null)
                    if (skippedCount > 0) {
                        Toast.makeText(this, "部分图片无效或超限，已跳过 $skippedCount 张", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }
    }

    private fun readBoundedSharedImage(rawUri: Uri, index: Int): JSONObject? {
        val uri = rawUri.normalizeScheme()
        if (!(uri.scheme == "content")) return null
        val rawMime = runCatching { contentResolver.getType(uri) }.getOrNull()
        val normMime = DownloadPolicy.normalizeMimeType(rawMime)
        if (rawMime != null && !DownloadPolicy.isAllowedInboundImageMime(normMime)) {
            return null
        }

        val rawBytes = runCatching {
            contentResolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                val hardReadCap = 16 * 1024 * 1024
                while (true) {
                    val read = input.read(buf)
                    if (read == -1) break
                    total += read
                    if (total > hardReadCap) {
                        return@use null
                    }
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            }
        }.getOrNull() ?: return null

        if (rawBytes.isEmpty()) return null

        val directAllowed = normMime in setOf("image/png", "image/jpeg", "image/webp", "image/gif")
        val finalBytes: ByteArray
        val finalMime: String
        if (directAllowed && rawBytes.size <= DownloadPolicy.MAX_SHARE_IMAGE_BYTES) {
            finalBytes = rawBytes
            finalMime = normMime
        } else {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            val maxDim = 2048
            while ((bounds.outWidth / sample) > maxDim || (bounds.outHeight / sample) > maxDim) {
                sample *= 2
            }
            val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
            val bmp = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts) ?: return null
            var encoded: ByteArray? = null
            try {
                for (quality in intArrayOf(88, 75, 60)) {
                    val baos = ByteArrayOutputStream()
                    bmp.compress(Bitmap.CompressFormat.JPEG, quality, baos)
                    val candidate = baos.toByteArray()
                    if (candidate.size <= DownloadPolicy.MAX_SHARE_IMAGE_BYTES) {
                        encoded = candidate
                        break
                    }
                }
            } finally {
                bmp.recycle()
            }
            finalBytes = encoded ?: return null
            finalMime = "image/jpeg"
        }

        val ext = DownloadPolicy.extensionForMime(finalMime) ?: "jpg"
        val safeName = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = null,
            contentDisposition = null,
            mimeType = finalMime,
            explicitName = "share_${index + 1}.$ext"
        )
        val b64 = Base64.encodeToString(finalBytes, Base64.NO_WRAP)
        return JSONObject()
            .put("name", safeName)
            .put("mime", finalMime)
            .put("dataBase64", b64)
    }

    private data class PendingDownloadRequest(
        val url: String,
        val fileName: String,
        val mimeType: String,
        val estimatedBytes: Long,
        val mode: MediaDownloadMode,
        val pairingGeneration: String,
        val isGuestSession: Boolean = false,
        val sessionFingerprint: String = ""
    )

    internal data class AuthOutcome(
        val ok: Boolean,
        val message: String,
        val httpCode: Int = 0,
        val cookies: List<String> = emptyList()
    ) {
        companion object {
            // Match the server's complete one-member success document, allowing JSON whitespace.
            private val loginSuccess = Regex("""[ \t\r\n]*\{[ \t\r\n]*"ok"[ \t\r\n]*:[ \t\r\n]*true[ \t\r\n]*\}[ \t\r\n]*""")

            internal fun selectRootSetCookie(response: okhttp3.Response, expectedName: kotlin.String, nowMillis: kotlin.Long): kotlin.String? {
                fun trimHttp(s: kotlin.String): kotlin.String = s.trim(' ', '\t', '\r', '\n', '\u000c')

                val url = response.request.url
                val root = url.newBuilder().encodedPath("/").query(null).fragment(null).build()
                var result: kotlin.String? = null
                for (raw in response.headers.values("Set-Cookie")) {
                    val pair = raw.substringBefore(';')
                    val eq = pair.indexOf('=')
                    if (eq < 0 || trimHttp(pair.substring(0, eq)) != expectedName) continue
                    if (result != null) return null

                    // Parse at the response URL so an omitted Path gets its actual default.
                    val cookie = okhttp3.Cookie.parse(url, raw) ?: return null
                    if (cookie.name != expectedName || cookie.value.isBlank() || !cookie.hostOnly ||
                        cookie.domain != url.host || cookie.path != "/" || !cookie.matches(root)) return null

                    // The public parser anchors Max-Age to the JVM clock. At the supplied
                    // receipt time only the sign of the last valid Max-Age matters, subject
                    // to OkHttp's year-9999 expiry cap. Max-Age takes precedence over Expires.
                    var positiveMaxAge: kotlin.Boolean? = null
                    for (attr in raw.split(';').drop(1)) {
                        if (!trimHttp(attr.substringBefore('=')).equals("Max-Age", ignoreCase = true)) continue
                        val text = trimHttp(attr.substringAfter('=', ""))
                        val seconds = text.toLongOrNull()
                        if (seconds != null) positiveMaxAge = seconds > 0L
                        else if (kotlin.text.Regex("-?[0-9]+").matches(text)) positiveMaxAge = !text.startsWith('-')
                    }
                    val expired = when (positiveMaxAge) {
                        true -> nowMillis >= 253_402_300_799_999L
                        false -> true
                        null -> cookie.persistent && cookie.expiresAt <= nowMillis
                    }
                    if (expired) return null
                    result = raw
                }
                return result
            }

            fun fromLoginResponse(resp: okhttp3.Response): AuthOutcome {
                if (resp.code != 200) {
                    val msg = when (resp.code) {
                        401 -> "访问口令无效 (401)，请在设置中核对 data/session.token"
                        403 -> "服务器拒绝访问 (403)，请检查服务端 MY_AI_TEAM_ALLOWED_HOSTS 域名白名单或代理配置"
                        429 -> "登录尝试过于频繁 (429)，请稍后再试"
                        else -> "认证失败"
                    }
                    return AuthOutcome(ok = false, message = msg, httpCode = resp.code)
                }
                val cookie = selectRootSetCookie(resp, "my_ai_team_token", System.currentTimeMillis())
                if (cookie == null || !loginSuccess.matches(resp.body?.string().orEmpty())) {
                    return AuthOutcome(ok = false, message = "服务器未确认登录", httpCode = resp.code)
                }
                return AuthOutcome(ok = true, message = "OK", httpCode = resp.code, cookies = listOf(cookie))
            }
        }

        fun activateIfCurrent(
            generation: String,
            replacement: PairingSettings?,
            withCurrent: (String, () -> Unit) -> Boolean,
            savePairing: (String, PairingSettings) -> Boolean,
            activate: (List<String>) -> Unit
        ): Boolean {
            if (!ok) return false
            var applied = false
            val commit: () -> Unit = {
                if (replacement == null || savePairing(generation, replacement)) {
                    activate(cookies)
                    applied = true
                }
            }
            // Before first pairing there is no stored generation for withCurrent.
            // savePairing still compares the dialog's generation before writing.
            if (replacement != null && generation.isEmpty()) commit() else withCurrent(generation, commit)
            return applied
        }
    }

    private fun authenticateSessionCookie(baseUrl: String, token: String): AuthOutcome {
        return try {
            val payload = JSONObject().put("token", token).toString()
            val req = Request.Builder()
                .url("$baseUrl/api/auth/login")
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            authClient.newCall(req).execute().use { resp -> AuthOutcome.fromLoginResponse(resp) }
        } catch (_: Exception) {
            AuthOutcome(ok = false, message = "连接失败，请检查网络或服务器地址")
        }
    }

    private fun showSettingsDialog() {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dpToPx(20), dpToPx(10), dpToPx(20), dpToPx(4))
        }
        val pairingGuide = TextView(this).apply {
            text = getString(R.string.setting_pairing_guide)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setTextColor(Color.parseColor("#5C554F"))
            setPadding(0, dpToPx(6), 0, dpToPx(10))
        }
        val original = configStore.snapshot()
        val urlInput = EditText(this).apply {
            hint = getString(R.string.setting_url_hint)
            setText(original.settings.serverUrl)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }
        val tokenInput = EditText(this).apply {
            hint = getString(R.string.setting_token_hint)
            setText(original.settings.accessToken)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        val localHttpCheck = CheckBox(this).apply {
            text = getString(R.string.setting_allow_local_http)
            isChecked = original.settings.allowLocalHttpDebug
        }
        val pushCheck = CheckBox(this).apply {
            text = getString(R.string.setting_enable_push)
            isChecked = original.settings.pushEnabled
        }
        val notifyAgentRepliesCheck = CheckBox(this).apply {
            text = getString(R.string.setting_notify_agent_replies)
            isChecked = original.settings.notifyAgentReplies
        }
        val importClipboardBtn = Button(this).apply {
            text = getString(R.string.btn_import_pairing_clipboard)
            setAllCaps(false)
            setOnClickListener {
                val cm = getSystemService(ClipboardManager::class.java)
                val rawClip = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                    ?.getItemAt(0)
                    ?.coerceToText(this@MainActivity)
                    ?.toString()
                val parsed = ShareIntentParser.parsePairingClipboard(
                    raw = rawClip,
                    allowLocalHttpDebug = localHttpCheck.isChecked
                )
                if (parsed.ok && parsed.config != null) {
                    urlInput.setText(parsed.config.serverUrl)
                    tokenInput.setText(parsed.config.token)
                    Toast.makeText(
                        this@MainActivity,
                        "已从剪贴板导入服务器地址与口令，请点击保存并连接",
                        Toast.LENGTH_SHORT
                    ).show()
                } else {
                    Toast.makeText(
                        this@MainActivity,
                        parsed.error ?: "剪贴板未检测到有效配对信息",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        }

        layout.addView(importClipboardBtn)
        layout.addView(pairingGuide)
        layout.addView(TextView(this).apply { text = getString(R.string.setting_url_label) })
        layout.addView(urlInput)
        layout.addView(TextView(this).apply { text = getString(R.string.setting_token_label) })
        layout.addView(tokenInput)
        layout.addView(localHttpCheck)
        layout.addView(pushCheck)
        layout.addView(notifyAgentRepliesCheck)

        val scrollContainer = ScrollView(this).apply {
            addView(layout)
        }

        AlertDialog.Builder(this)
            .setTitle(R.string.settings_title)
            .setView(scrollContainer)
            .setPositiveButton(R.string.btn_save_connect) { _, _ ->
                val rawUrl = urlInput.text.toString()
                val rawToken = tokenInput.text.toString().trim()
                val allowHttp = localHttpCheck.isChecked
                val check = UrlValidator.validateAndNormalize(
                    rawUrl,
                    allowLocalHttpDebug = allowHttp
                )
                if (!check.valid || check.normalizedUrl == null) {
                    Toast.makeText(this, check.error ?: "地址无效", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }
                if (rawToken.length < 16) {
                    Toast.makeText(this, "访问口令长度不足", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }
                val settings = PairingSettings(check.normalizedUrl, rawToken, allowHttp, pushCheck.isChecked, notifyAgentRepliesCheck.isChecked)
                checkAndLoad(settings.serverUrl, settings.accessToken, original.generation, replacement = settings)
            }
            .setNeutralButton(R.string.btn_battery_whitelist) { _, _ ->
                requestBatteryOptimizationExemption()
            }
            .setNegativeButton(R.string.btn_cancel, null)
            .setOnDismissListener {
                syncSystemBarAppearance()
            }
            .show()
    }

    private fun showEncryptedStoreRecoveryDialog() {
        AlertDialog.Builder(this)
            .setTitle("无法读取本地加密配置")
            .setMessage("未能初始化本地加密配置存储。\n\n请先点击「重试读取」；仅当系统密钥已损坏无法恢复时，再选择「重置配置」（会清除已保存的服务器地址与口令）。")
            .setCancelable(false)
            .setPositiveButton("重试读取") { _, _ ->
                if (configStore.retryInit()) {
                    if (configStore.hasValidConfig()) {
                        if (configStore.pushEnabled) {
                            requestNotificationPermissionIfNeeded()
                            PushForegroundService.start(this)
                        }
                        connectAndLoad()
                    } else {
                        showSettingsDialog()
                    }
                } else {
                    Toast.makeText(this, "重试失败，仍无法读取加密配置", Toast.LENGTH_LONG).show()
                    showEncryptedStoreRecoveryDialog()
                }
            }
            .setNegativeButton("重置配置") { _, _ ->
                if (configStore.resetEncryptedStore()) {
                    Toast.makeText(this, "已重置本地加密存储，请重新配对", Toast.LENGTH_SHORT).show()
                    showSettingsDialog()
                } else {
                    Toast.makeText(this, "重置加密存储失败，请检查系统锁屏或存储状态", Toast.LENGTH_LONG).show()
                }
            }
            .show()
    }

    private fun updateBatteryButtonVisibility() {
        val pm = getSystemService(PowerManager::class.java)
        val ignoring = pm?.isIgnoringBatteryOptimizations(packageName) == true
        batteryBtn.visibility = if (ignoring) android.view.View.GONE else android.view.View.VISIBLE
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryOptimizationExemption() {
        val pm = getSystemService(PowerManager::class.java)
        if (pm?.isIgnoringBatteryOptimizations(packageName) == true) {
            Toast.makeText(this, R.string.battery_already_ignored, Toast.LENGTH_SHORT).show()
            updateBatteryButtonVisibility()
            return
        }
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:$packageName")
        }
        runCatching { startActivity(intent) }.onFailure {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    companion object {
        const val EXTRA_ROOM_ID = "com.myaiteam.shell.EXTRA_ROOM_ID"
        private const val WEB_BRIDGE_NAME = "myAiTeamAndroid"

        @Volatile
        var isActivityForeground: Boolean = false
            private set
    }
}
