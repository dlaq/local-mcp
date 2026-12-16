package net.localmcp.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

data class AndroidUpdateManifest(
    val channel: String,
    val versionCode: Long,
    val versionName: String,
    val apkName: String,
    val downloadUrl: String,
    val sha256: String,
    val sizeBytes: Long,
    val publishedAt: String
)

class AppUpdater(
    context: Context,
    private val deviceStore: SecureDeviceStore,
    private val onStateChanged: (String) -> Unit,
    private val onInstallIntentReady: (Intent) -> Unit,
    private val onPermissionSettingsNeeded: (Intent) -> Unit
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val stateLock = Any()

    val currentVersionCode: Long
    val currentVersionName: String
    val buildChannel: String

    private var channel: String
    private var status: String = STATUS_IDLE
    private var latestManifest: AndroidUpdateManifest? = null
    private var downloadedBytes: Long = 0L
    private var totalBytes: Long = 0L
    private var progress: Int = 0
    private var viaProxy: Boolean = false
    private var dismissedVersionCode: Long = 0L
    private var lastManualCheck: Boolean = false
    private var errorCode: String = ""
    private var errorMessage: String = ""
    private var lastAttemptMs: Long = 0L
    private var verifiedApkPath: String = ""
    private var verifiedApkSha256: String = ""
    private var pendingInstallApkPath: String = ""
    private var pendingInstallSha256: String = ""

    init {
        val pkgInfo = try {
            appContext.packageManager.getPackageInfo(appContext.packageName, 0)
        } catch (_: Exception) {
            null
        }
        currentVersionCode = if (pkgInfo != null) PackageInfoCompat.getLongVersionCode(pkgInfo) else 30000L
        currentVersionName = pkgInfo?.versionName?.takeIf { it.isNotBlank() } ?: "0.3.0-preview"
        buildChannel = normalizeChannel(
            try {
                appContext.getString(R.string.app_update_channel)
            } catch (_: Exception) {
                CHANNEL_PREVIEW
            }
        )
        channel = normalizeChannel(prefs.getString(KEY_CHANNEL, buildChannel) ?: buildChannel)
        dismissedVersionCode = prefs.getLong(KEY_DISMISSED_CODE, 0L)

        executor.execute {
            cleanupUpdatesDir()
        }
    }

    fun getChannel(): String = synchronized(stateLock) { channel }

    fun setChannel(rawChannel: String): String {
        val normalized = normalizeChannel(rawChannel)
        val changed = synchronized(stateLock) {
            if (channel == normalized) {
                false
            } else {
                channel = normalized
                prefs.edit()
                    .putString(KEY_CHANNEL, normalized)
                    .putLong(KEY_LAST_CHECK_MS, 0L)
                    .putLong(KEY_DISMISSED_CODE, 0L)
                    .apply()
                dismissedVersionCode = 0L
                latestManifest = null
                verifiedApkPath = ""
                verifiedApkSha256 = ""
                pendingInstallApkPath = ""
                pendingInstallSha256 = ""
                status = STATUS_IDLE
                downloadedBytes = 0L
                totalBytes = 0L
                progress = 0
                errorCode = ""
                errorMessage = ""
                true
            }
        }
        if (changed) {
            emitState()
            checkForUpdates(manual = true)
        }
        return normalized
    }

    fun getStateJson(): String = synchronized(stateLock) { buildStateJsonLocked() }

    fun dismissCurrentUpdate() {
        synchronized(stateLock) {
            val latestCode = latestManifest?.versionCode ?: 0L
            if (latestCode > 0L) {
                dismissedVersionCode = latestCode
                prefs.edit().putLong(KEY_DISMISSED_CODE, latestCode).apply()
            }
        }
        emitState()
    }

    fun checkIfDue(manual: Boolean = false) {
        if (manual) {
            checkForUpdates(manual = true)
            return
        }
        val now = System.currentTimeMillis()
        val lastSuccessMs = prefs.getLong(KEY_LAST_CHECK_MS, 0L)
        val shouldRun = synchronized(stateLock) {
            if (isBusyLocked()) {
                false
            } else if (lastSuccessMs > 0L && now - lastSuccessMs < AUTO_CHECK_INTERVAL_MS) {
                false
            } else if (lastAttemptMs > 0L && now - lastAttemptMs < AUTO_RETRY_BACKOFF_MS) {
                false
            } else {
                true
            }
        }
        if (shouldRun) {
            checkForUpdates(manual = false)
        }
    }

    fun checkForUpdates(manual: Boolean) {
        val targetChannel = synchronized(stateLock) {
            if (isBusyLocked()) return
            status = STATUS_CHECKING
            lastManualCheck = manual
            lastAttemptMs = System.currentTimeMillis()
            errorCode = ""
            errorMessage = ""
            if (manual) {
                dismissedVersionCode = 0L
                prefs.edit().putLong(KEY_DISMISSED_CODE, 0L).apply()
            }
            channel
        }
        emitState()

        executor.execute {
            try {
                val fetched = fetchManifestWithFallback(targetChannel, manual)
                val manifest = fetched.first
                val usedProxy = fetched.second
                prefs.edit().putLong(KEY_LAST_CHECK_MS, System.currentTimeMillis()).apply()
                synchronized(stateLock) {
                    if (channel != targetChannel) return@execute
                    viaProxy = usedProxy
                    if (manifest.versionCode > currentVersionCode) {
                        latestManifest = manifest
                        totalBytes = manifest.sizeBytes
                        downloadedBytes = 0L
                        progress = 0
                        status = STATUS_AVAILABLE
                    } else {
                        latestManifest = manifest
                        status = if (manual) STATUS_UP_TO_DATE else STATUS_IDLE
                    }
                    errorCode = ""
                    errorMessage = ""
                }
                emitState()
            } catch (err: Exception) {
                synchronized(stateLock) {
                    if (channel != targetChannel) return@execute
                    if (manual) {
                        status = STATUS_ERROR
                        val msg = err.message ?: "Network error"
                        errorCode = if (msg.contains("404")) "not_found" else "check_failed"
                        errorMessage = msg.take(140)
                    } else {
                        status = STATUS_IDLE
                        errorCode = ""
                        errorMessage = ""
                    }
                }
                emitState()
            }
        }
    }

    fun startUpdate(activity: Activity) {
        val snapshot = synchronized(stateLock) {
            if (status == STATUS_DOWNLOADING || status == STATUS_VERIFYING) return
            val manifest = latestManifest ?: return
            if (manifest.versionCode <= currentVersionCode) return
            val existingVerified = verifiedApkPath.takeIf {
                it.isNotBlank() && verifiedApkSha256 == manifest.sha256 && File(it).isFile
            }
            Triple(manifest, existingVerified, channel)
        }
        val manifest = snapshot.first
        val existingVerifiedPath = snapshot.second
        val targetChannel = snapshot.third

        if (existingVerifiedPath != null) {
            executor.execute {
                val existingFile = File(existingVerifiedPath)
                if (verifyDownloadedApk(existingFile, manifest.sha256)) {
                    dispatchInstallFlow(activity, existingFile, manifest.sha256)
                } else {
                    existingFile.delete()
                    synchronized(stateLock) {
                        verifiedApkPath = ""
                        verifiedApkSha256 = ""
                    }
                    downloadVerifyAndInstall(activity, manifest, targetChannel)
                }
            }
            return
        }

        executor.execute {
            downloadVerifyAndInstall(activity, manifest, targetChannel)
        }
    }

    fun onActivityResumed(activity: Activity) {
        val pending = synchronized(stateLock) {
            if (pendingInstallApkPath.isBlank() || pendingInstallSha256.isBlank()) {
                null
            } else {
                Pair(pendingInstallApkPath, pendingInstallSha256)
            }
        } ?: return

        val canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            activity.packageManager.canRequestPackageInstalls()
        if (!canInstall) {
            synchronized(stateLock) {
                pendingInstallApkPath = ""
                pendingInstallSha256 = ""
                status = STATUS_AVAILABLE
                errorCode = "permission_denied"
                errorMessage = "Install permission not granted"
            }
            emitState()
            return
        }

        synchronized(stateLock) {
            pendingInstallApkPath = ""
            pendingInstallSha256 = ""
            status = STATUS_VERIFYING
            errorCode = ""
            errorMessage = ""
        }
        emitState()

        executor.execute {
            val apkFile = File(pending.first)
            val expectedSha = pending.second
            if (!apkFile.isFile || !verifyDownloadedApk(apkFile, expectedSha)) {
                apkFile.delete()
                synchronized(stateLock) {
                    verifiedApkPath = ""
                    verifiedApkSha256 = ""
                    status = STATUS_ERROR
                    errorCode = "sha256_mismatch"
                    errorMessage = "Cached APK verification failed"
                }
                emitState()
                return@execute
            }
            dispatchInstallFlow(activity, apkFile, expectedSha)
        }
    }

    fun shutdown() {
        try {
            executor.shutdownNow()
        } catch (_: Exception) {
        }
    }

    private fun downloadVerifyAndInstall(
        activity: Activity,
        manifest: AndroidUpdateManifest,
        targetChannel: String
    ) {
        synchronized(stateLock) {
            status = STATUS_DOWNLOADING
            downloadedBytes = 0L
            totalBytes = manifest.sizeBytes
            progress = 0
            errorCode = ""
            errorMessage = ""
        }
        emitState()

        val updatesDir = File(appContext.cacheDir, UPDATES_SUBDIR).apply { mkdirs() }
        val tmpFile = File(updatesDir, "update-${manifest.versionCode}.apk.tmp")
        val finalFile = File(updatesDir, "localmcp-${manifest.channel}-${manifest.versionCode}.apk")

        try {
            val usedProxy = downloadApkWithFallback(manifest, targetChannel, tmpFile)
            synchronized(stateLock) {
                viaProxy = usedProxy
                status = STATUS_VERIFYING
                progress = 100
            }
            emitState()

            if (!verifyDownloadedApk(tmpFile, manifest.sha256)) {
                tmpFile.delete()
                synchronized(stateLock) {
                    status = STATUS_ERROR
                    errorCode = "sha256_mismatch"
                    errorMessage = "SHA-256 verification failed"
                }
                emitState()
                return
            }

            if (finalFile.exists()) {
                finalFile.delete()
            }
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.copyTo(finalFile, overwrite = true)
                tmpFile.delete()
            }

            synchronized(stateLock) {
                verifiedApkPath = finalFile.absolutePath
                verifiedApkSha256 = manifest.sha256
            }
            dispatchInstallFlow(activity, finalFile, manifest.sha256)
        } catch (err: Exception) {
            tmpFile.delete()
            synchronized(stateLock) {
                status = STATUS_ERROR
                errorCode = "download_failed"
                errorMessage = (err.message ?: "Download failed").take(140)
            }
            emitState()
        }
    }

    private fun dispatchInstallFlow(activity: Activity, apkFile: File, expectedSha256: String) {
        val needsPerm = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        if (needsPerm) {
            synchronized(stateLock) {
                pendingInstallApkPath = apkFile.absolutePath
                pendingInstallSha256 = expectedSha256
                status = STATUS_PERMISSION_REQUIRED
                errorCode = ""
                errorMessage = ""
            }
            emitState()
            val settingsIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${appContext.packageName}")
            )
            onPermissionSettingsNeeded(settingsIntent)
            return
        }

        val apkUri = FileProvider.getUriForFile(
            appContext,
            "${appContext.packageName}.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        synchronized(stateLock) {
            status = STATUS_INSTALLING
            errorCode = ""
            errorMessage = ""
        }
        emitState()
        onInstallIntentReady(installIntent)
    }

    private fun fetchManifestWithFallback(targetChannel: String, manual: Boolean): Pair<AndroidUpdateManifest, Boolean> {
        val active = deviceStore.getActiveDevice()
        if (active != null && hasDeviceCredential(active) && EndpointPolicy.isAllowedNetworkUrl(active.origin)) {
            val proxyUrl = buildString {
                append(active.origin.trimEnd('/'))
                append("/api/mobile/update-manifest?channel=")
                append(targetChannel)
                if (manual) append("&refresh=1")
            }
            try {
                val raw = fetchSmallTextFromProxy(proxyUrl, active)
                val parsed = parseAndValidateManifest(raw, targetChannel)
                return Pair(parsed, true)
            } catch (_: Exception) {
            }
        }

        val directUrl = if (targetChannel == CHANNEL_STABLE) STABLE_MANIFEST_URL else PREVIEW_MANIFEST_URL
        val raw = fetchSmallTextFromGitHub(directUrl)
        val parsed = parseAndValidateManifest(raw, targetChannel)
        return Pair(parsed, false)
    }

    private fun downloadApkWithFallback(
        manifest: AndroidUpdateManifest,
        targetChannel: String,
        destFile: File
    ): Boolean {
        val active = deviceStore.getActiveDevice()
        if (active != null && hasDeviceCredential(active) && EndpointPolicy.isAllowedNetworkUrl(active.origin)) {
            val proxyUrl = "${active.origin.trimEnd('/')}/api/mobile/update-apk?channel=$targetChannel"
            try {
                destFile.delete()
                val conn = openProxyConnection(proxyUrl, active, connectTimeoutMs = 8_000, readTimeoutMs = 25_000)
                try {
                    if (conn.responseCode == HttpURLConnection.HTTP_OK) {
                        streamResponseToFile(conn, destFile, manifest.sizeBytes)
                        return true
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                destFile.delete()
            }
        }

        destFile.delete()
        val conn = openAllowlistedGitHubConnection(
            manifest.downloadUrl,
            accept = "application/vnd.android.package-archive, application/octet-stream",
            connectTimeoutMs = 10_000,
            readTimeoutMs = 30_000
        )
        try {
            if (conn.responseCode != HttpURLConnection.HTTP_OK) {
                throw IOException("HTTP ${conn.responseCode}")
            }
            streamResponseToFile(conn, destFile, manifest.sizeBytes)
            return false
        } finally {
            conn.disconnect()
        }
    }

    private fun streamResponseToFile(conn: HttpURLConnection, destFile: File, fallbackTotalBytes: Long) {
        val declaredLen = conn.contentLengthLong
        if (declaredLen > MAX_APK_BYTES) {
            throw IOException("APK exceeds 8 MB limit")
        }
        val expectedTotal = if (declaredLen > 0L) declaredLen else fallbackTotalBytes
        val buf = ByteArray(8192)
        var written = 0L
        var lastEmitMs = 0L
        var lastPct = -1

        conn.inputStream.use { input ->
            FileOutputStream(destFile).use { output ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    written += read
                    if (written > MAX_APK_BYTES) {
                        throw IOException("APK exceeds 8 MB limit")
                    }
                    output.write(buf, 0, read)

                    val pct = if (expectedTotal > 0L) {
                        ((written * 100L) / expectedTotal).toInt().coerceIn(0, 99)
                    } else {
                        0
                    }
                    val now = System.currentTimeMillis()
                    if (pct != lastPct && (now - lastEmitMs >= 120L || pct - lastPct >= 5)) {
                        lastEmitMs = now
                        lastPct = pct
                        synchronized(stateLock) {
                            downloadedBytes = written
                            totalBytes = expectedTotal
                            progress = pct
                        }
                        emitState()
                    }
                }
                output.flush()
            }
        }
        if (written <= 0L) {
            throw IOException("Empty APK payload")
        }
        synchronized(stateLock) {
            downloadedBytes = written
            totalBytes = if (expectedTotal > 0L) expectedTotal else written
            progress = 100
        }
        emitState()
    }

    private fun fetchSmallTextFromProxy(urlStr: String, active: DeviceRecord): String {
        val conn = openProxyConnection(urlStr, active, connectTimeoutMs = 6_000, readTimeoutMs = 8_000)
        try {
            if (conn.responseCode != HttpURLConnection.HTTP_OK) {
                throw IOException("Proxy HTTP ${conn.responseCode}")
            }
            return readBoundedText(conn, MAX_MANIFEST_BYTES)
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchSmallTextFromGitHub(urlStr: String): String {
        val conn = openAllowlistedGitHubConnection(
            urlStr,
            accept = "application/json",
            connectTimeoutMs = 8_000,
            readTimeoutMs = 12_000
        )
        try {
            if (conn.responseCode != HttpURLConnection.HTTP_OK) {
                throw IOException("GitHub HTTP ${conn.responseCode}")
            }
            return readBoundedText(conn, MAX_MANIFEST_BYTES)
        } finally {
            conn.disconnect()
        }
    }

    private fun openProxyConnection(
        urlStr: String,
        active: DeviceRecord,
        connectTimeoutMs: Int,
        readTimeoutMs: Int
    ): HttpURLConnection {
        if (!EndpointPolicy.isAllowedNetworkUrl(urlStr)) {
            throw IOException("Blocked proxy URL")
        }
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
            setRequestProperty("Accept", "application/json, application/vnd.android.package-archive")
            setRequestProperty("User-Agent", "LocalMCPAndroid/$currentVersionName")
            setRequestProperty("X-LocalMCP-Client", "android")
            if (active.token.isNotBlank()) {
                setRequestProperty("Authorization", "Bearer ${active.token}")
            }
            if (active.peerToken.isNotBlank()) {
                setRequestProperty("x-peer-token", active.peerToken)
            }
        }
        conn.connect()
        return conn
    }

    private fun openAllowlistedGitHubConnection(
        initialUrl: String,
        accept: String,
        connectTimeoutMs: Int,
        readTimeoutMs: Int
    ): HttpURLConnection {
        if (!isAllowedGitHubReleaseUrl(initialUrl, isInitial = true)) {
            throw IOException("Disallowed update URL")
        }
        var current = initialUrl
        for (hop in 0..MAX_REDIRECTS) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                setRequestProperty("Accept", accept)
                setRequestProperty("User-Agent", "LocalMCPAndroid/$currentVersionName")
            }
            conn.connect()
            val code = conn.responseCode
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                val loc = conn.getHeaderField("Location")?.trim() ?: ""
                conn.disconnect()
                if (hop >= MAX_REDIRECTS || loc.isEmpty()) {
                    throw IOException("Invalid redirect")
                }
                val resolved = URL(URL(current), loc).toString()
                if (!isAllowedGitHubReleaseUrl(resolved, isInitial = false)) {
                    throw IOException("Blocked redirect host")
                }
                current = resolved
                continue
            }
            return conn
        }
        throw IOException("Too many redirects")
    }

    private fun readBoundedText(conn: HttpURLConnection, maxBytes: Int): String {
        val declared = conn.contentLengthLong
        if (declared > maxBytes) {
            throw IOException("Response exceeds size cap")
        }
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        conn.inputStream.use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                if (out.size() + n > maxBytes) {
                    throw IOException("Response exceeds size cap")
                }
                out.write(buf, 0, n)
            }
        }
        return out.toString(StandardCharsets.UTF_8.name())
    }

    private fun verifyDownloadedApk(file: File, expectedHexSha256: String): Boolean {
        if (!file.isFile) return false
        val len = file.length()
        if (len < 4L || len > MAX_APK_BYTES) return false
        val expectedBytes = hexToBytes(expectedHexSha256) ?: return false
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            val buf = ByteArray(8192)
            var checkedMagic = false
            FileInputStream(file).use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    if (!checkedMagic) {
                        if (read < 4 || buf[0] != 0x50.toByte() || buf[1] != 0x4B.toByte() ||
                            buf[2] != 0x03.toByte() || buf[3] != 0x04.toByte()
                        ) {
                            return false
                        }
                        checkedMagic = true
                    }
                    digest.update(buf, 0, read)
                }
            }
            MessageDigest.isEqual(digest.digest(), expectedBytes)
        } catch (_: Exception) {
            false
        }
    }

    private fun parseAndValidateManifest(rawJson: String, expectedChannel: String): AndroidUpdateManifest {
        val obj = JSONObject(rawJson)
        val ch = obj.optString("channel", "").trim().lowercase(Locale.US)
        if (ch != expectedChannel) {
            throw IOException("Manifest channel mismatch")
        }
        val versionCode = obj.optLong("versionCode", 0L)
        if (versionCode <= 0L || versionCode > Int.MAX_VALUE.toLong()) {
            throw IOException("Invalid versionCode")
        }
        val versionName = obj.optString("versionName", "").trim()
        if (versionName.isEmpty() || versionName.length > 64) {
            throw IOException("Invalid versionName")
        }
        val apkName = obj.optString("apkName", "").trim()
        if (!APK_NAME_REGEX.matches(apkName)) {
            throw IOException("Invalid apkName")
        }
        val downloadUrl = obj.optString("downloadUrl", "").trim()
        if (!isAllowedGitHubReleaseUrl(downloadUrl, isInitial = true) || !downloadUrl.endsWith(".apk")) {
            throw IOException("Disallowed downloadUrl")
        }
        val sha256 = obj.optString("sha256", "").trim().lowercase(Locale.US)
        if (!SHA256_REGEX.matches(sha256)) {
            throw IOException("Invalid sha256")
        }
        val sizeBytes = obj.optLong("sizeBytes", 0L)
        if (sizeBytes <= 0L || sizeBytes > MAX_APK_BYTES) {
            throw IOException("Invalid sizeBytes")
        }
        val publishedAt = obj.optString("publishedAt", "").trim()
        return AndroidUpdateManifest(
            channel = ch,
            versionCode = versionCode,
            versionName = versionName,
            apkName = apkName,
            downloadUrl = downloadUrl,
            sha256 = sha256,
            sizeBytes = sizeBytes,
            publishedAt = publishedAt
        )
    }

    private fun cleanupUpdatesDir() {
        try {
            val dir = File(appContext.cacheDir, UPDATES_SUBDIR)
            if (!dir.isDirectory) return
            dir.listFiles()?.forEach { f ->
                if (f.isFile && (f.name.endsWith(".apk") || f.name.endsWith(".tmp"))) {
                    f.delete()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun hasDeviceCredential(device: DeviceRecord): Boolean {
        return device.token.isNotBlank() || device.peerToken.isNotBlank()
    }

    private fun isBusyLocked(): Boolean {
        return status == STATUS_CHECKING || status == STATUS_DOWNLOADING || status == STATUS_VERIFYING
    }

    private fun emitState() {
        val json = synchronized(stateLock) { buildStateJsonLocked() }
        onStateChanged(json)
    }

    private fun buildStateJsonLocked(): String {
        val m = latestManifest
        val dismissed = m != null && dismissedVersionCode > 0L && dismissedVersionCode == m.versionCode
        return JSONObject().apply {
            put("status", status)
            put("channel", channel)
            put("buildChannel", buildChannel)
            put("currentVersionName", currentVersionName)
            put("currentVersionCode", currentVersionCode)
            put("latestVersionName", m?.versionName ?: "")
            put("latestVersionCode", m?.versionCode ?: 0L)
            put("apkName", m?.apkName ?: "")
            put("sizeBytes", m?.sizeBytes ?: totalBytes)
            put("downloadedBytes", downloadedBytes)
            put("progress", progress)
            put("viaProxy", viaProxy)
            put("dismissed", dismissed)
            put("manual", lastManualCheck)
            put("errorCode", errorCode)
            put("errorMessage", errorMessage)
        }.toString()
    }

    companion object {
        const val CHANNEL_PREVIEW = "preview"
        const val CHANNEL_STABLE = "stable"

        const val STATUS_IDLE = "idle"
        const val STATUS_CHECKING = "checking"
        const val STATUS_UP_TO_DATE = "up_to_date"
        const val STATUS_AVAILABLE = "available"
        const val STATUS_DOWNLOADING = "downloading"
        const val STATUS_VERIFYING = "verifying"
        const val STATUS_PERMISSION_REQUIRED = "permission_required"
        const val STATUS_INSTALLING = "installing"
        const val STATUS_ERROR = "error"

        private const val PREFS_NAME = "localmcp_updater"
        private const val KEY_CHANNEL = "channel"
        private const val KEY_LAST_CHECK_MS = "last_check_ms"
        private const val KEY_DISMISSED_CODE = "dismissed_version_code"

        private const val UPDATES_SUBDIR = "updates"
        private const val AUTO_CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L
        private const val AUTO_RETRY_BACKOFF_MS = 5L * 60L * 1000L
        private const val MAX_MANIFEST_BYTES = 32 * 1024
        private const val MAX_APK_BYTES = 8L * 1024L * 1024L
        private const val MAX_REDIRECTS = 5

        private const val PREVIEW_MANIFEST_URL =
            "https://github.com/ssesweb/local-mcp/releases/download/preview/android-version.json"
        private const val STABLE_MANIFEST_URL =
            "https://github.com/ssesweb/local-mcp/releases/latest/download/android-version.json"

        private val ALLOWED_GITHUB_HOSTS = setOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com"
        )
        private val APK_NAME_REGEX = Regex("^[A-Za-z0-9._-]{1,120}\\.apk$")
        private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")

        fun normalizeChannel(raw: String?): String {
            return if (raw?.trim()?.lowercase(Locale.US) == CHANNEL_STABLE) CHANNEL_STABLE else CHANNEL_PREVIEW
        }

        fun isAllowedGitHubReleaseUrl(rawUrl: String?, isInitial: Boolean): Boolean {
            val clean = rawUrl?.trim() ?: return false
            if (clean.isEmpty() || clean.length > 2048) return false
            val lowerClean = clean.lowercase(Locale.US)
            if (clean.contains('\\') || clean.contains("..") ||
                lowerClean.contains("%2e%2e") || lowerClean.contains("%2e.") || lowerClean.contains(".%2e")
            ) {
                return false
            }
            val parsed = try {
                URL(clean)
            } catch (_: Exception) {
                return false
            }
            if (!parsed.protocol.equals("https", ignoreCase = true)) return false
            if (!parsed.userInfo.isNullOrEmpty()) return false
            if (parsed.port != -1 && parsed.port != 443) return false
            val host = parsed.host?.lowercase(Locale.US) ?: return false
            if (!ALLOWED_GITHUB_HOSTS.contains(host)) return false
            val path = parsed.path ?: ""
            if (path.contains('\\') || path.contains("..") || path.lowercase(Locale.US).contains("%2e%2e")) {
                return false
            }
            if (host == "github.com") {
                return path.startsWith("/ssesweb/local-mcp/releases/")
            }
            return !isInitial
        }

        private fun hexToBytes(hex: String): ByteArray? {
            if (!SHA256_REGEX.matches(hex)) return null
            val out = ByteArray(32)
            for (i in 0 until 32) {
                val hi = Character.digit(hex[i * 2], 16)
                val lo = Character.digit(hex[i * 2 + 1], 16)
                if (hi < 0 || lo < 0) return null
                out[i] = ((hi shl 4) or lo).toByte()
            }
            return out
        }
    }
}
