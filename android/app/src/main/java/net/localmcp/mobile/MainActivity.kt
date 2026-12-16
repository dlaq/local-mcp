package net.localmcp.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import kotlin.math.ceil

class MainActivity : ComponentActivity(), MobileBridge.HostActions {
    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var deviceStore: SecureDeviceStore
    private lateinit var lanDiscovery: LanDiscoveryManager
    private lateinit var notificationHelper: NotificationHelper
    private lateinit var appUpdater: AppUpdater
    private lateinit var assetLoader: WebViewAssetLoader

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingDeepLink: String = ""
    private var pendingSessionId: String = ""
    private var pendingRouteJson: String = ""
    private var pendingWorkbenchUrl: String = ""
    private var lastBackExitPromptMs = 0L
    private var hasLoadedInitialPage = false
    private var wasPaused = false
    private var lastNetworkResumeDispatchMs = 0L
    private var lastNetworkLostDispatchMs = 0L
    private var hasSeenInitialNetwork = false
    private var lastKnownTransport = ""
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    @Volatile
    private var safeTopDp = 0
    @Volatile
    private var safeBottomDp = 0
    @Volatile
    private var safeLeftDp = 0
    @Volatile
    private var safeRightDp = 0
    @Volatile
    private var imeBottomDp = 0

    private val qrScanLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        val raw = res.data?.getStringExtra(QrScannerActivity.EXTRA_QR_RESULT)?.trim() ?: ""
        if (res.resultCode == RESULT_OK && raw.isNotEmpty()) {
            dispatchJsCall("window.__lmcpOnQrScanned", raw)
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        val callback = fileChooserCallback
        fileChooserCallback = null
        if (callback == null) return@registerForActivityResult
        if (res.resultCode != RESULT_OK || res.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = res.data
        val clip = data?.clipData
        if (clip != null && clip.itemCount > 0) {
            val uris = ArrayList<Uri>(clip.itemCount)
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
            callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
        } else {
            val uris = WebChromeClient.FileChooserParams.parseResult(res.resultCode, data)
            callback.onReceiveValue(uris)
        }
    }

    private val notificationPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ -> }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        deviceStore = SecureDeviceStore(this)
        notificationHelper = NotificationHelper(this).also { it.ensureChannels() }
        lanDiscovery = LanDiscoveryManager(this) { peersJson ->
            runOnUiThread {
                dispatchJsCall("window.__lmcpOnLanPeersUpdated", peersJson)
            }
        }
        appUpdater = AppUpdater(
            context = this,
            deviceStore = deviceStore,
            onStateChanged = { stateJson ->
                runOnUiThread {
                    if (::webView.isInitialized) {
                        dispatchJsCall("window.__lmcpOnAppUpdateState", stateJson)
                    }
                }
            },
            onInstallIntentReady = { installIntent ->
                runOnUiThread {
                    try {
                        startActivity(installIntent)
                    } catch (_: Exception) {
                        Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
                    }
                }
            },
            onPermissionSettingsNeeded = { settingsIntent ->
                runOnUiThread {
                    try {
                        startActivity(settingsIntent)
                    } catch (_: Exception) {
                        try {
                            startActivity(
                                Intent(
                                    android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                    Uri.parse("package:$packageName")
                                )
                            )
                        } catch (_: Exception) {
                            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }
        )
        assetLoader = buildWebAssetLoader()

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#111110"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        webView = createConfiguredWebView()
        rootContainer.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(rootContainer)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            val sysBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime()) || ime.bottom > sysBars.bottom
            val imeBottomPx = if (imeVisible) {
                ime.bottom
            } else {
                0
            }
            val bottomPad = imeBottomPx
            if (
                view.paddingLeft != sysBars.left ||
                view.paddingTop != sysBars.top ||
                view.paddingRight != sysBars.right ||
                view.paddingBottom != bottomPad
            ) {
                view.setPadding(sysBars.left, sysBars.top, sysBars.right, bottomPad)
            }
            safeTopDp = 0
            safeLeftDp = 0
            safeRightDp = 0
            safeBottomDp = if (imeVisible) 0 else ceil(sysBars.bottom / density).toInt()
            imeBottomDp = ceil(imeBottomPx / density).toInt()
            injectSafeAreaCssVars()
            WindowInsetsCompat.CONSUMED
        }

        webView.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if ((bottom - top) != (oldBottom - oldTop) || (right - left) != (oldRight - oldLeft)) {
                if (hasLoadedInitialPage) {
                    injectSafeAreaCssVars()
                }
            }
        }

        registerBackStackHandler()
        registerNetworkResumeCallback()
        requestNotificationPermissionIfNeeded()
        captureIncomingIntent(intent, fromNewIntent = false)

        val initialUrl = when {
            pendingDeepLink.isNotEmpty() -> CONNECT_URL
            pendingWorkbenchUrl.isNotEmpty() -> {
                val target = pendingWorkbenchUrl
                pendingWorkbenchUrl = ""
                target
            }
            deviceStore.getActiveDevice() != null -> WORKBENCH_URL
            else -> CONNECT_URL
        }
        webView.loadUrl(initialUrl)
        webView.postDelayed({ appUpdater.checkIfDue(manual = false) }, 3000L)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureIncomingIntent(intent, fromNewIntent = true)
    }

    override fun onResume() {
        super.onResume()
        if (::rootContainer.isInitialized) {
            ViewCompat.requestApplyInsets(rootContainer)
        }
        appUpdater.onActivityResumed(this)
        if (wasPaused && hasLoadedInitialPage) {
            wasPaused = false
            dispatchAppResumeEvent("activity_resume")
            appUpdater.checkIfDue(manual = false)
        }
    }

    override fun onPause() {
        wasPaused = true
        lanDiscovery.stop()
        super.onPause()
    }

    override fun onDestroy() {
        unregisterNetworkResumeCallback()
        lanDiscovery.stop()
        appUpdater.shutdown()
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        webView.removeJavascriptInterface(JS_BRIDGE_NAME)
        webView.destroy()
        super.onDestroy()
    }

    private fun buildWebAssetLoader(): WebViewAssetLoader {
        val webAssetsHandler = WebViewAssetLoader.PathHandler { rawPath ->
            val clean = rawPath.trimStart('/')
            val assetRelPath = when {
                clean.isEmpty() || clean == "index.html" || clean == "remote/chat" || clean.startsWith("remote/chat/") ->
                    "web/index.html"
                clean == "connect.html" ->
                    "web/connect.html"
                clean == "favicon.ico" ->
                    "web/assets/favicon.ico"
                clean == "favicon.png" || clean == "apple-touch-icon.png" ->
                    "web/assets/favicon.png"
                clean.startsWith("assets/") ->
                    "web/$clean"
                else ->
                    "web/$clean"
            }
            if (assetRelPath.contains("..")) return@PathHandler null
            try {
                val input = assets.open(assetRelPath)
                WebResourceResponse(guessMimeType(assetRelPath), guessCharset(assetRelPath), input)
            } catch (_: Exception) {
                null
            }
        }
        return WebViewAssetLoader.Builder()
            .setDomain(EndpointPolicy.EMBEDDED_ASSET_HOST)
            .addPathHandler("/", webAssetsHandler)
            .build()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        return SwipeFriendlyWebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            overScrollMode = WebView.OVER_SCROLL_NEVER
            isHorizontalScrollBarEnabled = false
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                allowFileAccess = false
                allowContentAccess = true
                builtInZoomControls = false
                displayZoomControls = false
                useWideViewPort = true
                loadWithOverviewMode = true
                textZoom = 100
                userAgentString = "$userAgentString LocalMCPAndroid/${appUpdater.currentVersionName}"
            }

            addJavascriptInterface(
                MobileBridge(deviceStore, lanDiscovery, this@MainActivity),
                JS_BRIDGE_NAME
            )

            setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
                handleWebDownload(url, userAgent, contentDisposition, mimeType)
            }

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? {
                    val uri = request.url ?: return null
                    if (uri.host.equals(EndpointPolicy.EMBEDDED_ASSET_HOST, ignoreCase = true)) {
                        return assetLoader.shouldInterceptRequest(uri)
                    }
                    if (!EndpointPolicy.isAllowedNetworkUrl(uri.toString())) {
                        return WebResourceResponse(
                            "text/plain",
                            "utf-8",
                            403,
                            "Blocked Cleartext Public Origin",
                            emptyMap(),
                            ByteArrayInputStream("Public HTTP blocked; HTTPS required.".toByteArray(StandardCharsets.UTF_8))
                        )
                    }
                    return super.shouldInterceptRequest(view, request)
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val uri = request.url ?: return false
                    val scheme = uri.scheme?.lowercase() ?: ""
                    if (scheme == "localmcp") {
                        handleIncomingDeepLinkUri(uri.toString(), fromNewIntent = true)
                        return true
                    }
                    if (uri.host.equals(EndpointPolicy.EMBEDDED_ASSET_HOST, ignoreCase = true)) {
                        val reqPath = uri.path.orEmpty()
                        val curUrl = view.url.orEmpty()
                        if ((reqPath.isEmpty() || reqPath == "/" || reqPath == "/index.html") && curUrl.contains("/remote/chat")) {
                            dispatchJsCall("window.__lmcpOnBrandHomeTap", "")
                            return true
                        }
                        return false
                    }
                    if (scheme == "https" || scheme == "http") {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri))
                        } catch (_: Exception) {
                        }
                        return true
                    }
                    return false
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    super.onPageFinished(view, url)
                    hasLoadedInitialPage = true
                    injectSafeAreaCssVars()
                    val currentUrl = url ?: ""
                    if (pendingRouteJson.isNotEmpty() && currentUrl.contains("/remote/chat")) {
                        val routePayload = pendingRouteJson
                        pendingRouteJson = ""
                        dispatchJsCall("window.__lmcpOpenRemoteChatUrl", routePayload)
                    }
                    if (pendingSessionId.isNotEmpty() && currentUrl.contains("/remote/chat")) {
                        val sid = pendingSessionId
                        pendingSessionId = ""
                        dispatchJsCall("window.__lmcpOpenSessionById", sid)
                    }
                    dispatchJsCall("window.__lmcpOnAppUpdateState", appUpdater.getStateJson())
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val originHost = request.origin?.host ?: ""
                    if (originHost.equals(EndpointPolicy.EMBEDDED_ASSET_HOST, ignoreCase = true)) {
                        request.grant(request.resources)
                    } else {
                        request.deny()
                    }
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    val acceptTypes = fileChooserParams?.acceptTypes
                        ?.map { it.trim() }
                        ?.filter { it.isNotEmpty() }
                        ?: emptyList()
                    val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = if (acceptTypes.size == 1 && acceptTypes[0].contains('/')) acceptTypes[0] else "*/*"
                        if (acceptTypes.size > 1) {
                            val validMimes = acceptTypes.filter { it.contains('/') }.toTypedArray()
                            if (validMimes.isNotEmpty()) {
                                putExtra(Intent.EXTRA_MIME_TYPES, validMimes)
                            }
                        }
                        if (allowMultiple) {
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    }
                    return try {
                        fileChooserLauncher.launch(intent)
                        true
                    } catch (_: Exception) {
                        fileChooserCallback = null
                        false
                    }
                }
            }
        }
    }

    private fun handleWebDownload(
        url: String?,
        userAgent: String?,
        contentDisposition: String?,
        mimeType: String?
    ) {
        val cleanUrl = url?.trim() ?: return
        val resolvedMime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        val fileName = sanitizeFileName(URLUtil.guessFileName(cleanUrl, contentDisposition, resolvedMime))

        if (cleanUrl.startsWith("blob:", ignoreCase = true)) {
            val js = "if(typeof window.__lmcpExportBlobToNative==='function'){window.__lmcpExportBlobToNative(${JSONObject.quote(cleanUrl)},${JSONObject.quote(fileName)},${JSONObject.quote(resolvedMime)});}"
            webView.post { webView.evaluateJavascript(js, null) }
            return
        }
        if (cleanUrl.startsWith("data:", ignoreCase = true)) {
            val comma = cleanUrl.indexOf(',')
            if (comma > 0) {
                val b64 = cleanUrl.substring(comma + 1)
                onSaveBase64Download(b64, fileName, resolvedMime)
            }
            return
        }
        enqueueSystemDownload(cleanUrl, fileName, resolvedMime, userAgent)
    }

    private fun enqueueSystemDownload(
        url: String,
        fileName: String,
        mimeType: String,
        userAgent: String? = null
    ): Boolean {
        if (!EndpointPolicy.isAllowedNetworkUrl(url)) {
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            }
            return false
        }
        return try {
            val dm = getSystemService(Context.DOWNLOAD_SERVICE) as? DownloadManager ?: return false
            val req = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(fileName)
                setMimeType(mimeType)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                val cookie = CookieManager.getInstance().getCookie(url)
                if (!cookie.isNullOrBlank()) {
                    addRequestHeader("Cookie", cookie)
                }
                if (!userAgent.isNullOrBlank()) {
                    addRequestHeader("User-Agent", userAgent)
                }
                val active = deviceStore.getActiveDevice()
                if (active != null) {
                    if (active.token.isNotBlank()) {
                        addRequestHeader("Authorization", "Bearer ${active.token}")
                    }
                    if (active.peerToken.isNotBlank()) {
                        addRequestHeader("x-peer-token", active.peerToken)
                    }
                }
            }
            dm.enqueue(req)
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_started, fileName), Toast.LENGTH_SHORT).show()
            }
            true
        } catch (_: Exception) {
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            }
            false
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw.trim().replace(Regex("[\\\\/:*?\"<>|\\r\\n]"), "_")
        return cleaned.ifBlank { "localmcp-download.bin" }.take(120)
    }

    private fun injectSafeAreaCssVars() {
        val imeOpen = if (imeBottomDp > 0) "1" else "0"
        val js = """
            (function(){
              var r=document.documentElement;
              if(!r||!r.style)return;
              r.classList.add('is-native-insets');
              r.dataset.nativeImeOpen='$imeOpen';
              r.style.setProperty('--safe-top','${safeTopDp}px');
              r.style.setProperty('--safe-bottom','${safeBottomDp}px');
              r.style.setProperty('--safe-left','${safeLeftDp}px');
              r.style.setProperty('--safe-right','${safeRightDp}px');
              r.style.setProperty('--ime-bottom','${imeBottomDp}px');
              if(window.scrollY!==0||window.scrollX!==0){try{window.scrollTo(0,0);}catch(e){}}
              try{window.dispatchEvent(new CustomEvent('localmcp:insets-changed',{detail:{imeBottom:${imeBottomDp}}}));}catch(e){}
            })();
        """.trimIndent()
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun resolveNetworkTransportType(caps: NetworkCapabilities?): String {
        if (caps == null) return "none"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
            else -> "other"
        }
    }

    private fun registerNetworkResumeCallback() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        connectivityManager = cm
        lastKnownTransport = resolveNetworkTransportType(cm.getNetworkCapabilities(cm.activeNetwork))
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val nextTransport = resolveNetworkTransportType(cm.getNetworkCapabilities(network))
                if (!hasSeenInitialNetwork) {
                    hasSeenInitialNetwork = true
                    lastKnownTransport = nextTransport
                    return
                }
                val prevTransport = lastKnownTransport
                lastKnownTransport = nextTransport
                val transportChanged = prevTransport.isNotEmpty() && nextTransport != prevTransport
                dispatchNetworkChangedEvent(
                    reason = if (transportChanged) "transport_changed" else "network_available",
                    online = true,
                    transport = nextTransport,
                    prevTransport = prevTransport
                )
                scheduleNetworkResumeDispatch(
                    if (transportChanged) "network_transport_changed" else "network_available",
                    bypassDebounce = transportChanged
                )
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                if (networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                    val nextTransport = resolveNetworkTransportType(networkCapabilities)
                    if (!hasSeenInitialNetwork) {
                        hasSeenInitialNetwork = true
                        lastKnownTransport = nextTransport
                        return
                    }
                    val prevTransport = lastKnownTransport
                    lastKnownTransport = nextTransport
                    val transportChanged = prevTransport.isNotEmpty() && nextTransport != prevTransport
                    if (transportChanged) {
                        dispatchNetworkChangedEvent(
                            reason = "transport_changed",
                            online = true,
                            transport = nextTransport,
                            prevTransport = prevTransport
                        )
                    }
                    scheduleNetworkResumeDispatch(
                        if (transportChanged) "network_transport_changed" else "network_available",
                        bypassDebounce = transportChanged
                    )
                }
            }

            override fun onLost(network: Network) {
                val activeCaps = cm.getNetworkCapabilities(cm.activeNetwork)
                val hasInternet = activeCaps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
                val nextTransport = if (hasInternet) resolveNetworkTransportType(activeCaps) else "none"
                val prevTransport = lastKnownTransport
                lastKnownTransport = nextTransport
                if (!hasSeenInitialNetwork) {
                    hasSeenInitialNetwork = true
                }
                val now = System.currentTimeMillis()
                if (!hasInternet && now - lastNetworkLostDispatchMs < 250L) return
                lastNetworkLostDispatchMs = now
                if (hasInternet) {
                    dispatchNetworkChangedEvent(
                        reason = "transport_changed",
                        online = true,
                        transport = nextTransport,
                        prevTransport = prevTransport
                    )
                    scheduleNetworkResumeDispatch("network_transport_changed", bypassDebounce = true)
                } else {
                    dispatchNetworkChangedEvent(
                        reason = "network_lost",
                        online = false,
                        transport = "none",
                        prevTransport = prevTransport
                    )
                }
            }
        }
        networkCallback = cb
        try {
            cm.registerDefaultNetworkCallback(cb)
        } catch (_: Exception) {
            networkCallback = null
        }
    }

    private fun unregisterNetworkResumeCallback() {
        val cm = connectivityManager
        val cb = networkCallback
        networkCallback = null
        if (cm != null && cb != null) {
            try {
                cm.unregisterNetworkCallback(cb)
            } catch (_: Exception) {
            }
        }
    }

    private fun scheduleNetworkResumeDispatch(reason: String = "network_available", bypassDebounce: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!bypassDebounce && now - lastNetworkResumeDispatchMs < 350L) return
        lastNetworkResumeDispatchMs = now
        if (!hasLoadedInitialPage) return
        val delayMs = if (bypassDebounce) 60L else 250L
        webView.postDelayed({ dispatchAppResumeEvent(reason) }, delayMs)
    }

    private fun dispatchNetworkChangedEvent(
        reason: String,
        online: Boolean,
        transport: String,
        prevTransport: String = ""
    ) {
        if (!hasLoadedInitialPage) return
        val detail = JSONObject().apply {
            put("reason", reason)
            put("online", online)
            put("transport", transport)
            put("prevTransport", prevTransport)
            put("ts", System.currentTimeMillis())
        }.toString()
        val js = "window.dispatchEvent(new CustomEvent('localmcp:network-changed',{detail:$detail}));"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun dispatchAppResumeEvent(reason: String) {
        val detail = JSONObject().apply {
            put("reason", reason)
            put("ts", System.currentTimeMillis())
        }.toString()
        val js = "window.dispatchEvent(new CustomEvent('localmcp:app-resume',{detail:$detail}));"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun registerBackStackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){try{return window.__lmcpHandleNativeBack?Boolean(window.__lmcpHandleNativeBack()):false;}catch(e){return false;}})()"
                ) { raw ->
                    val consumed = raw?.trim()?.equals("true", ignoreCase = true) == true
                    if (consumed) return@evaluateJavascript
                    val now = System.currentTimeMillis()
                    if (now - lastBackExitPromptMs <= 2000L) {
                        finish()
                    } else {
                        lastBackExitPromptMs = now
                        onHapticTick()
                        Toast.makeText(
                            this@MainActivity,
                            getString(R.string.back_exit_hint),
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            }
        })
    }

    private fun captureIncomingIntent(incoming: Intent?, fromNewIntent: Boolean) {
        if (incoming == null) return
        val sessionId = incoming.getStringExtra(EXTRA_SESSION_ID)?.trim() ?: ""
        if (sessionId.isNotEmpty()) {
            pendingSessionId = sessionId
            if (fromNewIntent) {
                if ((webView.url ?: "").contains("/remote/chat")) {
                    pendingSessionId = ""
                    dispatchJsCall("window.__lmcpOpenSessionById", sessionId)
                } else {
                    webView.loadUrl(WORKBENCH_URL)
                }
            }
        }
        val dataUri = incoming.dataString?.trim() ?: ""
        if (
            dataUri.startsWith("localmcp://", ignoreCase = true) ||
            dataUri.startsWith("https://", ignoreCase = true) ||
            dataUri.startsWith("http://", ignoreCase = true)
        ) {
            handleIncomingDeepLinkUri(dataUri, fromNewIntent = fromNewIntent)
        }
    }

    private fun handleIncomingDeepLinkUri(rawUri: String, fromNewIntent: Boolean) {
        val parsed = DeepLinkRouter.parse(rawUri)
        if (parsed.kind == ParsedChatDeepLink.Kind.REMOTE_CHAT) {
            val matched = deviceStore.findDevice(parsed.deviceId, parsed.origin)
            if (matched != null) {
                val targetOrigin = parsed.origin.ifBlank { matched.origin }
                val updated = if (parsed.token.isNotBlank()) {
                    deviceStore.upsertDevice(
                        matched.copy(
                            origin = targetOrigin,
                            publicUrl = if (targetOrigin.startsWith("https://")) targetOrigin else matched.publicUrl,
                            token = parsed.token,
                            lastActiveAt = System.currentTimeMillis()
                        ),
                        setActive = true
                    )
                } else {
                    deviceStore.selectDevice(matched.deviceId, targetOrigin) ?: matched
                }
                val routeJson = parsed.toRouteJson(
                    resolvedDeviceId = updated.deviceId,
                    resolvedOrigin = updated.origin
                )
                val targetUrl = "${EndpointPolicy.EMBEDDED_ORIGIN}${
                    DeepLinkRouter.buildChatPath(updated.deviceId, parsed.engine, parsed.sessionId)
                }"
                routeToWorkbench(routeJson, targetUrl, fromNewIntent)
                return
            }

            if (parsed.token.isNotBlank() && parsed.origin.isNotBlank()) {
                val resolvedId = parsed.deviceId.ifBlank { DeepLinkRouter.deriveFallbackDeviceId(parsed.origin) }
                val hostAlias = try {
                    Uri.parse(parsed.origin).host ?: resolvedId
                } catch (_: Exception) {
                    resolvedId
                }
                val created = deviceStore.upsertDevice(
                    DeviceRecord(
                        deviceId = resolvedId,
                        alias = hostAlias,
                        origin = parsed.origin,
                        publicUrl = if (parsed.origin.startsWith("https://")) parsed.origin else "",
                        lanCandidates = if (parsed.origin.startsWith("http://")) listOf(parsed.origin) else emptyList(),
                        token = parsed.token,
                        lastActiveAt = System.currentTimeMillis()
                    ),
                    setActive = true
                )
                val routeJson = parsed.toRouteJson(
                    resolvedDeviceId = created.deviceId,
                    resolvedOrigin = created.origin
                )
                val targetUrl = "${EndpointPolicy.EMBEDDED_ORIGIN}${
                    DeepLinkRouter.buildChatPath(created.deviceId, parsed.engine, parsed.sessionId)
                }"
                routeToWorkbench(routeJson, targetUrl, fromNewIntent)
                return
            }

            pendingRouteJson = parsed.toRouteJson()
            handleConnectDeepLinkUri(parsed.rawUri.ifBlank { rawUri }, navigateNow = fromNewIntent)
            return
        }

        if (parsed.kind == ParsedChatDeepLink.Kind.CONNECT_PAIR || rawUri.startsWith("localmcp://", ignoreCase = true)) {
            handleConnectDeepLinkUri(rawUri, navigateNow = fromNewIntent)
        }
    }

    private fun routeToWorkbench(routeJson: String, embeddedTargetUrl: String, fromNewIntent: Boolean) {
        pendingDeepLink = ""
        if (!fromNewIntent) {
            pendingRouteJson = routeJson
            pendingWorkbenchUrl = embeddedTargetUrl
            return
        }
        runOnUiThread {
            if ((webView.url ?: "").contains("/remote/chat")) {
                pendingRouteJson = ""
                dispatchJsCall("window.__lmcpOpenRemoteChatUrl", routeJson)
            } else {
                pendingRouteJson = routeJson
                webView.loadUrl(embeddedTargetUrl)
            }
        }
    }

    private fun handleConnectDeepLinkUri(rawUri: String, navigateNow: Boolean = true) {
        pendingDeepLink = rawUri
        if (!navigateNow) return
        runOnUiThread {
            if ((webView.url ?: "").contains("connect.html")) {
                val uriToSend = pendingDeepLink
                pendingDeepLink = ""
                dispatchJsCall("window.__lmcpOnDeepLink", uriToSend)
            } else {
                webView.loadUrl(CONNECT_URL)
            }
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun dispatchJsCall(fnExpr: String, arg: String) {
        val quoted = JSONObject.quote(arg)
        webView.post {
            webView.evaluateJavascript("if(typeof $fnExpr==='function'){$fnExpr($quoted);}", null)
        }
    }

    override fun onSyncTheme(mode: String, isDark: Boolean, bgHex: String) {
        runOnUiThread {
            val color = try {
                Color.parseColor(bgHex)
            } catch (_: Exception) {
                Color.parseColor(if (isDark) "#111110" else "#F5F4F1")
            }
            rootContainer.setBackgroundColor(color)
            window.decorView.setBackgroundColor(color)
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.isAppearanceLightStatusBars = !isDark
            controller.isAppearanceLightNavigationBars = !isDark
        }
    }

    override fun onHapticTick() {
        runOnUiThread {
            window.decorView.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
        }
    }

    override fun onOpenConnectScreen(reason: String) {
        runOnUiThread {
            val suffix = if (reason.isNotBlank()) "?reason=${Uri.encode(reason)}" else ""
            webView.loadUrl("$CONNECT_URL$suffix")
        }
    }

    override fun onStartQrScan() {
        runOnUiThread {
            qrScanLauncher.launch(Intent(this, QrScannerActivity::class.java))
        }
    }

    override fun onNotify(title: String, body: String, sessionId: String, kind: String) {
        notificationHelper.showTaskNotification(title, body, sessionId, kind)
    }

    override fun consumePendingDeepLink(): String {
        val current = pendingDeepLink
        pendingDeepLink = ""
        return current
    }

    override fun consumePendingRouteJson(): String {
        val current = pendingRouteJson
        pendingRouteJson = ""
        return current
    }

    override fun peekPendingRouteJson(): String = pendingRouteJson

    override fun setPendingRouteJson(routeJson: String) {
        pendingRouteJson = routeJson.trim()
    }

    override fun getSafeInsetsJson(): String {
        return JSONObject().apply {
            put("top", safeTopDp)
            put("bottom", safeBottomDp)
            put("left", safeLeftDp)
            put("right", safeRightDp)
            put("imeBottom", imeBottomDp)
        }.toString()
    }

    override fun onSaveBase64Download(base64Data: String, fileName: String, mimeType: String): Boolean {
        val safeName = sanitizeFileName(fileName)
        val resolvedMime = mimeType.ifBlank { "application/octet-stream" }
        return try {
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                    put(MediaStore.Downloads.MIME_TYPE, resolvedMime)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
                contentResolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                } ?: return false
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                contentResolver.update(uri, values, null, null)
            } else {
                val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
                val target = File(dir, safeName)
                FileOutputStream(target).use { it.write(bytes) }
            }
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_saved, safeName), Toast.LENGTH_SHORT).show()
            }
            true
        } catch (_: Exception) {
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            }
            false
        }
    }

    override fun onDownloadUrl(url: String, fileName: String, mimeType: String): Boolean {
        val safeName = sanitizeFileName(fileName)
        return enqueueSystemDownload(url, safeName, mimeType.ifBlank { "application/octet-stream" })
    }

    override fun getAppVersionName(): String = appUpdater.currentVersionName

    override fun getAppVersionCode(): Int = appUpdater.currentVersionCode.toInt()

    override fun getUpdateChannel(): String = appUpdater.getChannel()

    override fun setUpdateChannel(channel: String): String = appUpdater.setChannel(channel)

    override fun getAppUpdateStateJson(): String = appUpdater.getStateJson()

    override fun checkForAppUpdate(manual: Boolean) {
        appUpdater.checkForUpdates(manual)
    }

    override fun startAppUpdate() {
        appUpdater.startUpdate(this)
    }

    override fun dismissAppUpdate() {
        appUpdater.dismissCurrentUpdate()
    }

    private fun guessMimeType(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".html") -> "text/html"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".ico") -> "image/x-icon"
            lower.endsWith(".webp") -> "image/webp"
            else -> "application/octet-stream"
        }
    }

    private fun guessCharset(path: String): String? {
        val lower = path.lowercase()
        return if (
            lower.endsWith(".html") ||
            lower.endsWith(".js") ||
            lower.endsWith(".mjs") ||
            lower.endsWith(".css") ||
            lower.endsWith(".json") ||
            lower.endsWith(".svg")
        ) {
            "utf-8"
        } else {
            null
        }
    }

    private class SwipeFriendlyWebView(context: Context) : WebView(context) {
        private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
        private val edgeGuardPx = 20f * context.resources.displayMetrics.density
        private var downX = 0f
        private var downY = 0f

        @SuppressLint("ClickableViewAccessibility")
        override fun onTouchEvent(event: MotionEvent): Boolean {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.x
                    downY = event.y
                    val inInterior = downX > edgeGuardPx && downX < (width - edgeGuardPx)
                    if (inInterior) {
                        parent?.requestDisallowInterceptTouchEvent(true)
                    }
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = kotlin.math.abs(event.x - downX)
                    val dy = kotlin.math.abs(event.y - downY)
                    val inInterior = downX > edgeGuardPx && downX < (width - edgeGuardPx)
                    if (inInterior && (dx > touchSlop || dx > dy)) {
                        parent?.requestDisallowInterceptTouchEvent(true)
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    parent?.requestDisallowInterceptTouchEvent(false)
                }
            }
            return super.onTouchEvent(event)
        }
    }

    companion object {
        const val JS_BRIDGE_NAME = "mcpMobile"
        const val EXTRA_SESSION_ID = "localmcp.extra.session_id"
        private const val WORKBENCH_URL = "${EndpointPolicy.EMBEDDED_ORIGIN}/remote/chat"
        private const val CONNECT_URL = "${EndpointPolicy.EMBEDDED_ORIGIN}/connect.html"
    }
}
