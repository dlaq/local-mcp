package net.localmcp.mobile

import android.webkit.JavascriptInterface
import org.json.JSONObject

class MobileBridge(
    private val deviceStore: SecureDeviceStore,
    private val lanDiscovery: LanDiscoveryManager,
    private val host: HostActions
) {
    interface HostActions {
        fun onSyncTheme(mode: String, isDark: Boolean, bgHex: String)
        fun onHapticTick()
        fun onOpenConnectScreen(reason: String)
        fun onStartQrScan()
        fun onNotify(title: String, body: String, sessionId: String, kind: String)
        fun consumePendingDeepLink(): String
        fun consumePendingRouteJson(): String
        fun peekPendingRouteJson(): String
        fun setPendingRouteJson(routeJson: String)
        fun getSafeInsetsJson(): String
        fun onSaveBase64Download(base64Data: String, fileName: String, mimeType: String): Boolean
        fun onDownloadUrl(url: String, fileName: String, mimeType: String): Boolean
        fun getAppVersionName(): String
        fun getAppVersionCode(): Int
        fun getUpdateChannel(): String
        fun setUpdateChannel(channel: String): String
        fun getAppUpdateStateJson(): String
        fun checkForAppUpdate(manual: Boolean)
        fun startAppUpdate()
        fun dismissAppUpdate()
    }

    @JavascriptInterface
    fun getPlatform(): String = "android"

    @JavascriptInterface
    fun getAppVersion(): String = host.getAppVersionName()

    @JavascriptInterface
    fun getAppVersionCode(): Int = host.getAppVersionCode()

    @JavascriptInterface
    fun getUpdateChannel(): String = host.getUpdateChannel()

    @JavascriptInterface
    fun setUpdateChannel(channel: String): String = host.setUpdateChannel(channel)

    @JavascriptInterface
    fun getAppUpdateStateJson(): String = host.getAppUpdateStateJson()

    @JavascriptInterface
    fun checkForAppUpdate(manual: Boolean) {
        host.checkForAppUpdate(manual)
    }

    @JavascriptInterface
    fun startAppUpdate() {
        host.startAppUpdate()
    }

    @JavascriptInterface
    fun dismissAppUpdate() {
        host.dismissAppUpdate()
    }

    @JavascriptInterface
    fun getApiBaseUrl(): String = deviceStore.getActiveDevice()?.origin ?: ""

    @JavascriptInterface
    fun getAuthToken(): String {
        val active = deviceStore.getActiveDevice() ?: return ""
        return active.token.ifBlank { active.peerToken }
    }

    @JavascriptInterface
    fun listDevicesJson(): String = deviceStore.listDevicesJson()

    @JavascriptInterface
    fun getActiveDeviceJson(): String = deviceStore.getActiveDeviceJson()

    @JavascriptInterface
    fun saveAndConnectDevice(recordJson: String): Boolean {
        return try {
            val obj = JSONObject(recordJson)
            val record = DeviceRecord.fromJson(obj) ?: return false
            deviceStore.upsertDevice(record, setActive = true)
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun selectDevice(deviceId: String, preferredOrigin: String): Boolean {
        return deviceStore.selectDevice(deviceId, preferredOrigin) != null
    }

    @JavascriptInterface
    fun removeDevice(deviceId: String): Boolean {
        return deviceStore.removeDevice(deviceId)
    }

    @JavascriptInterface
    fun onTokenRenewed(renewedToken: String, expiresAt: Long): Boolean {
        val activeId = deviceStore.getActiveDevice()?.deviceId ?: ""
        return deviceStore.updateRenewedToken(activeId, renewedToken)
    }

    @JavascriptInterface
    fun onTokenRenewedForDevice(deviceId: String, renewedToken: String, expiresAt: Long): Boolean {
        return deviceStore.updateRenewedToken(deviceId, renewedToken)
    }

    @JavascriptInterface
    fun onAuthExpired(deviceId: String) {
        host.onOpenConnectScreen("auth_expired")
    }

    @JavascriptInterface
    fun openConnectScreen(reason: String) {
        host.onOpenConnectScreen(reason)
    }

    @JavascriptInterface
    fun startQrScan() {
        host.onStartQrScan()
    }

    @JavascriptInterface
    fun startLanDiscovery() {
        lanDiscovery.start()
    }

    @JavascriptInterface
    fun stopLanDiscovery() {
        lanDiscovery.stop()
    }

    @JavascriptInterface
    fun getLanPeersJson(): String = lanDiscovery.getPeersJson()

    @JavascriptInterface
    fun consumePendingDeepLink(): String = host.consumePendingDeepLink()

    @JavascriptInterface
    fun consumePendingRouteJson(): String = host.consumePendingRouteJson()

    @JavascriptInterface
    fun peekPendingRouteJson(): String = host.peekPendingRouteJson()

    @JavascriptInterface
    fun setPendingRouteJson(routeJson: String) {
        host.setPendingRouteJson(routeJson)
    }

    @JavascriptInterface
    fun getSafeInsetsJson(): String = host.getSafeInsetsJson()

    @JavascriptInterface
    fun saveBase64Download(base64Data: String, fileName: String, mimeType: String): Boolean {
        return host.onSaveBase64Download(base64Data, fileName, mimeType)
    }

    @JavascriptInterface
    fun downloadUrl(url: String, fileName: String, mimeType: String): Boolean {
        return host.onDownloadUrl(url, fileName, mimeType)
    }

    @JavascriptInterface
    fun syncTheme(mode: String, isDark: Boolean, bgHex: String) {
        host.onSyncTheme(mode, isDark, bgHex)
    }

    @JavascriptInterface
    fun hapticTick() {
        host.onHapticTick()
    }

    @JavascriptInterface
    fun notify(title: String, body: String, sessionId: String, kind: String) {
        host.onNotify(title, body, sessionId, kind)
    }
}
