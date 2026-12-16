package net.localmcp.mobile

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

data class NearbyLanPeer(
    val deviceId: String,
    val displayName: String,
    val hostname: String,
    val platform: String,
    val address: String,
    val httpPort: Int,
    val publicUrl: String,
    val lastSeenAt: Long
) {
    fun toJson(): JSONObject {
        val lanUrl = if (address.isNotBlank() && httpPort in 1..65535) {
            "http://$address:$httpPort"
        } else {
            ""
        }
        return JSONObject().apply {
            put("deviceId", deviceId)
            put("displayName", displayName)
            put("hostname", hostname)
            put("platform", platform)
            put("address", address)
            put("httpPort", httpPort)
            put("lanUrl", lanUrl)
            put("publicUrl", publicUrl)
            put("lastSeenAt", lastSeenAt)
        }
    }
}

class LanDiscoveryManager(
    context: Context,
    private val onPeersChanged: (String) -> Unit
) {
    private val appContext = context.applicationContext
    private val running = AtomicBoolean(false)
    private val peers = ConcurrentHashMap<String, NearbyLanPeer>()
    private val selfHubId = "android_${UUID.randomUUID().toString().replace("-", "").take(12)}"
    private val ephemeralPubKeyB64: String = ByteArray(32).also { SecureRandom().nextBytes(it) }.let {
        Base64.encodeToString(it, Base64.NO_WRAP)
    }

    @Volatile
    private var controlSocket: DatagramSocket? = null

    @Volatile
    private var multicastSocket: MulticastSocket? = null

    @Volatile
    private var multicastLock: WifiManager.MulticastLock? = null

    private var workerThread: Thread? = null
    private var multicastThread: Thread? = null
    private var probeThread: Thread? = null

    fun start() {
        if (!running.compareAndSet(false, true)) return
        peers.clear()
        acquireMulticastLock()

        val ctl = try {
            DatagramSocket(null).apply {
                reuseAddress = true
                broadcast = true
                soTimeout = 1200
                bind(InetSocketAddress(0))
            }
        } catch (_: Exception) {
            stop()
            return
        }
        controlSocket = ctl

        @Suppress("DEPRECATION")
        val mcast = try {
            MulticastSocket(null).apply {
                reuseAddress = true
                broadcast = true
                soTimeout = 1200
                bind(InetSocketAddress(DEFAULT_DISCOVERY_PORT))
                try {
                    joinGroup(InetAddress.getByName(DEFAULT_MULTICAST_ADDR))
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
            null
        }
        multicastSocket = mcast

        workerThread = Thread({ receiveLoop(ctl) }, "lmcp-lan-ctl").apply {
            isDaemon = true
            start()
        }
        if (mcast != null) {
            multicastThread = Thread({ receiveLoop(mcast) }, "lmcp-lan-mcast").apply {
                isDaemon = true
                start()
            }
        }
        probeThread = Thread({ probeLoop(ctl) }, "lmcp-lan-probe").apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        if (!running.compareAndSet(true, false)) {
            releaseMulticastLock()
            return
        }
        val ctl = controlSocket
        if (ctl != null && !ctl.isClosed) {
            try {
                sendPacketToTargets(ctl, buildDiscoveryPacket("GOODBYE", ctl.localPort))
            } catch (_: Exception) {
            }
        }
        controlSocket = null
        @Suppress("DEPRECATION")
        multicastSocket?.let { sock ->
            try {
                sock.leaveGroup(InetAddress.getByName(DEFAULT_MULTICAST_ADDR))
            } catch (_: Exception) {
            }
            try {
                sock.close()
            } catch (_: Exception) {
            }
        }
        multicastSocket = null
        try {
            ctl?.close()
        } catch (_: Exception) {
        }
        workerThread?.interrupt()
        multicastThread?.interrupt()
        probeThread?.interrupt()
        workerThread = null
        multicastThread = null
        probeThread = null
        peers.clear()
        releaseMulticastLock()
    }

    fun getPeersJson(): String {
        pruneStale()
        val arr = JSONArray()
        peers.values.sortedByDescending { it.lastSeenAt }.forEach { arr.put(it.toJson()) }
        return arr.toString()
    }

    private fun acquireMulticastLock() {
        try {
            val wm = appContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
            val lock = wm.createMulticastLock("localmcp-airdrop-discovery").apply {
                setReferenceCounted(false)
                acquire()
            }
            multicastLock = lock
        } catch (_: Exception) {
        }
    }

    private fun releaseMulticastLock() {
        val lock = multicastLock
        multicastLock = null
        try {
            if (lock != null && lock.isHeld) {
                lock.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun probeLoop(sock: DatagramSocket) {
        while (running.get() && !sock.isClosed) {
            try {
                pruneStale()
                val payload = buildDiscoveryPacket("DISCOVER_PROBE", sock.localPort)
                sendPacketToTargets(sock, payload)
                Thread.sleep(PROBE_INTERVAL_MS)
            } catch (_: InterruptedException) {
                break
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    private fun receiveLoop(sock: DatagramSocket) {
        val buf = ByteArray(MAX_UDP_PACKET_BYTES)
        while (running.get() && !sock.isClosed) {
            try {
                val packet = DatagramPacket(buf, buf.size)
                sock.receive(packet)
                val senderHost = packet.address?.hostAddress ?: ""
                val text = String(packet.data, packet.offset, packet.length, StandardCharsets.UTF_8)
                handleIncomingJson(text, senderHost)
            } catch (_: java.net.SocketTimeoutException) {
                if (pruneStale()) emitPeers()
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    private fun handleIncomingJson(raw: String, senderHost: String) {
        val pkt = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        if (pkt.optString("app") != APP_MAGIC || pkt.optInt("v", 0) != 1) return
        val type = pkt.optString("type", "")
        val hubId = pkt.optString("hubId", "").trim()
        if (hubId.isEmpty() || hubId == selfHubId) return

        if (type == "GOODBYE") {
            if (peers.remove(hubId) != null) emitPeers()
            return
        }
        if (type != "DISCOVER_RESPONSE" && type != "ANNOUNCE" && type != "DISCOVER_PROBE") return

        val httpPort = pkt.optInt("httpPort", 0)
        val lanAddr = pickBestLanAddress(pkt.optJSONArray("lanAddresses"), senderHost)
        val publicWs = pkt.optString("publicWsUrl", "").trim()
        val publicHttp = when {
            publicWs.startsWith("wss://", ignoreCase = true) -> "https://" + publicWs.substring(6)
            publicWs.startsWith("https://", ignoreCase = true) -> publicWs
            else -> ""
        }
        val name = pkt.optString("displayName", "").trim()
            .ifEmpty { pkt.optString("hostname", "").trim() }
            .ifEmpty { hubId }
        val peer = NearbyLanPeer(
            deviceId = hubId,
            displayName = name,
            hostname = pkt.optString("hostname", "").trim(),
            platform = pkt.optString("platform", "desktop").trim(),
            address = lanAddr,
            httpPort = httpPort,
            publicUrl = publicHttp,
            lastSeenAt = System.currentTimeMillis()
        )
        peers[hubId] = peer
        emitPeers()
    }

    private fun pickBestLanAddress(arr: JSONArray?, fallbackHost: String): String {
        val cleanFallback = fallbackHost.trim().removePrefix("::ffff:")
        if (cleanFallback.isNotEmpty() && EndpointPolicy.isPrivateOrLoopbackHost(cleanFallback)) {
            return cleanFallback
        }
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val raw = arr.optString(i, "").trim()
                val hostOnly = raw.removePrefix("http://").removePrefix("https://").substringBefore(':').substringBefore('/')
                if (hostOnly.isNotEmpty() && EndpointPolicy.isPrivateOrLoopbackHost(hostOnly)) {
                    return hostOnly
                }
            }
        }
        return cleanFallback
    }

    private fun buildDiscoveryPacket(type: String, localUdpPort: Int): ByteArray {
        val model = Build.MODEL?.take(48) ?: "Android"
        val obj = JSONObject().apply {
            put("app", APP_MAGIC)
            put("v", 1)
            put("type", type)
            put("hubId", selfHubId)
            put("displayName", model)
            put("hostname", model)
            put("platform", "android")
            put("httpPort", 0)
            put("udpPort", localUdpPort)
            put("publicWsUrl", "")
            put("lanAddresses", JSONArray())
            put("ipv6Addresses", JSONArray())
            put("ecdhPubKey", ephemeralPubKeyB64)
            put("ts", System.currentTimeMillis())
        }
        return obj.toString().toByteArray(StandardCharsets.UTF_8)
    }

    private fun sendPacketToTargets(sock: DatagramSocket, data: ByteArray) {
        val targets = LinkedHashSet<InetAddress>()
        try {
            targets.add(InetAddress.getByName(DEFAULT_MULTICAST_ADDR))
        } catch (_: Exception) {
        }
        try {
            targets.add(InetAddress.getByName("255.255.255.255"))
        } catch (_: Exception) {
        }
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            while (interfaces != null && interfaces.hasMoreElements()) {
                val iface = interfaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                for (ifaceAddr in iface.interfaceAddresses) {
                    val bcast = ifaceAddr.broadcast
                    if (bcast is Inet4Address) {
                        targets.add(bcast)
                    }
                }
            }
        } catch (_: Exception) {
        }
        for (addr in targets) {
            try {
                sock.send(DatagramPacket(data, data.size, addr, DEFAULT_DISCOVERY_PORT))
            } catch (_: Exception) {
            }
        }
    }

    private fun pruneStale(): Boolean {
        val cutoff = System.currentTimeMillis() - NEARBY_STALE_MS
        var removed = false
        val it = peers.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (e.value.lastSeenAt < cutoff) {
                it.remove()
                removed = true
            }
        }
        return removed
    }

    private fun emitPeers() {
        onPeersChanged(getPeersJson())
    }

    companion object {
        const val DEFAULT_DISCOVERY_PORT = 41237
        const val DEFAULT_MULTICAST_ADDR = "239.255.87.87"
        const val APP_MAGIC = "localmcp-airdrop"
        private const val MAX_UDP_PACKET_BYTES = 8192
        private const val PROBE_INTERVAL_MS = 2200L
        private const val NEARBY_STALE_MS = 12_000L
    }
}
