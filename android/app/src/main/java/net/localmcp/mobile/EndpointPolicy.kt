package net.localmcp.mobile

import android.net.Uri
import java.util.Locale

object EndpointPolicy {
    const val EMBEDDED_ASSET_HOST = "appassets.androidplatform.net"
    const val EMBEDDED_ORIGIN = "https://$EMBEDDED_ASSET_HOST"

    fun isPrivateOrLoopbackHost(rawHost: String?): Boolean {
        val host = rawHost?.trim()?.lowercase(Locale.US)?.trim('[', ']') ?: return false
        if (host.isEmpty()) return false
        if (host == "localhost" || host == "::1" || host == "0:0:0:0:0:0:0:1") return true
        if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".localhost")) return true
        if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
            if (host.contains(':')) return true
        }
        val parts = host.split('.')
        if (parts.size != 4) return false
        val octets = parts.map { it.toIntOrNull() ?: return false }
        if (octets.any { it < 0 || it > 255 }) return false
        val a = octets[0]
        val b = octets[1]
        if (a == 127 || a == 10) return true
        if (a == 192 && b == 168) return true
        if (a == 172 && b in 16..31) return true
        if (a == 169 && b == 254) return true
        return false
    }

    fun isAllowedNetworkUrl(rawUrl: String?): Boolean {
        val clean = rawUrl?.trim() ?: return false
        if (clean.isEmpty()) return false
        val uri = try {
            Uri.parse(clean)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
        val host = uri.host ?: return false
        return when (scheme) {
            "https", "wss" -> true
            "http", "ws" -> isPrivateOrLoopbackHost(host)
            "data", "blob", "about" -> true
            else -> false
        }
    }

    fun normalizeOrigin(rawUrl: String?): String? {
        val clean = rawUrl?.trim() ?: return null
        if (clean.isEmpty()) return null
        val uri = try {
            Uri.parse(clean)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        val rawHost = uri.host?.trim()?.lowercase(Locale.US) ?: return null
        if (rawHost.isEmpty()) return null
        if (scheme == "http" && !isPrivateOrLoopbackHost(rawHost)) return null
        if (scheme != "http" && scheme != "https") return null
        val host = if (rawHost.contains(':') && !rawHost.startsWith("[")) "[$rawHost]" else rawHost
        val port = uri.port
        val defaultPort = if (scheme == "https") 443 else 80
        val portSuffix = if (port > 0 && port != defaultPort) ":$port" else ""
        return "$scheme://$host$portSuffix"
    }
}
