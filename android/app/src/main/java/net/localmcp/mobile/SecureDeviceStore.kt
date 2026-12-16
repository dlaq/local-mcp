package net.localmcp.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class DeviceRecord(
    val deviceId: String,
    val alias: String,
    val origin: String,
    val publicUrl: String = "",
    val lanCandidates: List<String> = emptyList(),
    val token: String = "",
    val peerToken: String = "",
    val lastActiveAt: Long = System.currentTimeMillis()
) {
    fun toJson(): JSONObject {
        val lanArr = JSONArray()
        lanCandidates.forEach { lanArr.put(it) }
        return JSONObject().apply {
            put("deviceId", deviceId)
            put("alias", alias)
            put("origin", origin)
            put("publicUrl", publicUrl)
            put("lanCandidates", lanArr)
            put("token", token)
            put("peerToken", peerToken)
            put("lastActiveAt", lastActiveAt)
        }
    }

    companion object {
        fun fromJson(obj: JSONObject): DeviceRecord? {
            val id = obj.optString("deviceId", "").trim()
            val rawOrigin = obj.optString("origin", "").trim()
            val origin = EndpointPolicy.normalizeOrigin(rawOrigin) ?: return null
            if (id.isEmpty()) return null
            val rawPublic = obj.optString("publicUrl", "").trim()
            val publicUrl = if (rawPublic.isNotEmpty()) EndpointPolicy.normalizeOrigin(rawPublic) ?: "" else ""
            val lanArr = obj.optJSONArray("lanCandidates")
            val lanList = mutableListOf<String>()
            if (lanArr != null) {
                for (i in 0 until lanArr.length()) {
                    val item = EndpointPolicy.normalizeOrigin(lanArr.optString(i, ""))
                    if (item != null && !lanList.contains(item)) lanList.add(item)
                }
            }
            val alias = obj.optString("alias", "").trim().ifEmpty { id }
            return DeviceRecord(
                deviceId = id,
                alias = alias,
                origin = origin,
                publicUrl = publicUrl,
                lanCandidates = lanList,
                token = obj.optString("token", "").trim(),
                peerToken = obj.optString("peerToken", "").trim(),
                lastActiveAt = obj.optLong("lastActiveAt", System.currentTimeMillis())
            )
        }
    }
}

class SecureDeviceStore(context: Context) {
    private val appContext = context.applicationContext
    private val storeFile = File(appContext.filesDir, "localmcp_devices_v1.enc")
    private val lock = Any()

    private var activeDeviceId: String = ""
    private val devices = LinkedHashMap<String, DeviceRecord>()

    init {
        loadFromDisk()
    }

    fun listDevices(): List<DeviceRecord> = synchronized(lock) {
        devices.values.sortedByDescending { it.lastActiveAt }
    }

    fun listDevicesJson(): String = synchronized(lock) {
        val arr = JSONArray()
        devices.values.sortedByDescending { it.lastActiveAt }.forEach { arr.put(it.toJson()) }
        arr.toString()
    }

    fun getActiveDevice(): DeviceRecord? = synchronized(lock) {
        if (activeDeviceId.isNotEmpty()) {
            devices[activeDeviceId]?.let { return it }
        }
        val fallback = devices.values.maxByOrNull { it.lastActiveAt }
        if (fallback != null) {
            activeDeviceId = fallback.deviceId
        }
        return fallback
    }

    fun getActiveDeviceJson(): String {
        val active = getActiveDevice() ?: return ""
        return active.toJson().toString()
    }

    fun findDevice(deviceId: String = "", origin: String = ""): DeviceRecord? = synchronized(lock) {
        val cleanId = deviceId.trim()
        if (cleanId.isNotEmpty()) {
            devices[cleanId]?.let { return it }
        }
        val normOrigin = EndpointPolicy.normalizeOrigin(origin) ?: return null
        devices.values
            .sortedByDescending { it.lastActiveAt }
            .firstOrNull { dev ->
                dev.origin.equals(normOrigin, ignoreCase = true) ||
                    dev.publicUrl.equals(normOrigin, ignoreCase = true) ||
                    dev.lanCandidates.any { it.equals(normOrigin, ignoreCase = true) }
            }
    }

    fun upsertDevice(record: DeviceRecord, setActive: Boolean = true): DeviceRecord = synchronized(lock) {
        val existing = devices[record.deviceId]
        val mergedLan = LinkedHashSet<String>().apply {
            existing?.lanCandidates?.forEach { add(it) }
            record.lanCandidates.forEach { add(it) }
        }.toList()
        val merged = record.copy(
            alias = record.alias.ifBlank { existing?.alias ?: record.deviceId },
            publicUrl = record.publicUrl.ifBlank { existing?.publicUrl ?: "" },
            lanCandidates = mergedLan,
            token = record.token.ifBlank { existing?.token ?: "" },
            peerToken = record.peerToken.ifBlank { existing?.peerToken ?: "" },
            lastActiveAt = System.currentTimeMillis()
        )
        devices[merged.deviceId] = merged
        if (setActive || activeDeviceId.isEmpty()) {
            activeDeviceId = merged.deviceId
        }
        persistToDiskLocked()
        merged
    }

    fun selectDevice(deviceId: String, preferredOrigin: String = ""): DeviceRecord? = synchronized(lock) {
        val current = devices[deviceId] ?: return null
        val normalizedOrigin = if (preferredOrigin.isNotBlank()) {
            EndpointPolicy.normalizeOrigin(preferredOrigin) ?: current.origin
        } else {
            current.origin
        }
        val updated = current.copy(origin = normalizedOrigin, lastActiveAt = System.currentTimeMillis())
        devices[deviceId] = updated
        activeDeviceId = deviceId
        persistToDiskLocked()
        updated
    }

    fun updateRenewedToken(deviceId: String, renewedToken: String): Boolean = synchronized(lock) {
        val cleanToken = renewedToken.trim()
        if (cleanToken.isEmpty()) return false
        val targetId = deviceId.trim().ifEmpty { activeDeviceId }
        val current = devices[targetId] ?: return false
        devices[targetId] = current.copy(
            token = cleanToken,
            lastActiveAt = System.currentTimeMillis()
        )
        persistToDiskLocked()
        true
    }

    fun removeDevice(deviceId: String): Boolean = synchronized(lock) {
        val removed = devices.remove(deviceId) != null
        if (removed) {
            if (activeDeviceId == deviceId) {
                activeDeviceId = devices.values.maxByOrNull { it.lastActiveAt }?.deviceId ?: ""
            }
            persistToDiskLocked()
        }
        removed
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    private fun encryptPayload(plainJson: String): String {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plainJson.toByteArray(StandardCharsets.UTF_8))
        return JSONObject().apply {
            put("v", 1)
            put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            put("ct", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
        }.toString()
    }

    private fun decryptPayload(rawEnvelope: String): String? {
        val env = JSONObject(rawEnvelope)
        if (env.optInt("v", 0) != 1) return null
        val iv = Base64.decode(env.optString("iv", ""), Base64.NO_WRAP)
        val ct = Base64.decode(env.optString("ct", ""), Base64.NO_WRAP)
        if (iv.size != 12 || ct.isEmpty()) return null
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        val plain = cipher.doFinal(ct)
        return String(plain, StandardCharsets.UTF_8)
    }

    private fun loadFromDisk() = synchronized(lock) {
        if (!storeFile.exists()) return
        try {
            val raw = storeFile.readText(StandardCharsets.UTF_8)
            val plain = decryptPayload(raw) ?: return
            val root = JSONObject(plain)
            activeDeviceId = root.optString("activeDeviceId", "")
            val arr = root.optJSONArray("devices") ?: JSONArray()
            devices.clear()
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val rec = DeviceRecord.fromJson(item) ?: continue
                devices[rec.deviceId] = rec
            }
            if (activeDeviceId.isNotEmpty() && !devices.containsKey(activeDeviceId)) {
                activeDeviceId = devices.values.maxByOrNull { it.lastActiveAt }?.deviceId ?: ""
            }
        } catch (_: Exception) {
            devices.clear()
            activeDeviceId = ""
        }
    }

    private fun persistToDiskLocked() {
        try {
            val arr = JSONArray()
            devices.values.forEach { arr.put(it.toJson()) }
            val plain = JSONObject().apply {
                put("activeDeviceId", activeDeviceId)
                put("devices", arr)
            }.toString()
            val encrypted = encryptPayload(plain)
            val tmp = File(storeFile.parentFile, "${storeFile.name}.tmp")
            tmp.writeText(encrypted, StandardCharsets.UTF_8)
            if (!tmp.renameTo(storeFile)) {
                storeFile.writeText(encrypted, StandardCharsets.UTF_8)
                tmp.delete()
            }
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "localmcp_device_store_v1"
        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
