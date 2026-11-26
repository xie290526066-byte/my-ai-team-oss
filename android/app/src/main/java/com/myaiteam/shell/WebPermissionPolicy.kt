package com.myaiteam.shell

import java.net.URI
import java.util.Locale

/**
 * Pure-Kotlin WebView PermissionRequest policy (JVM-testable without Robolectric).
 * Fail-closed: grants ONLY RESOURCE_AUDIO_CAPTURE and ONLY to the configured server origin
 * (exact scheme + host + effective port). Never grants camera, MIDI, or third-party origins.
 */
object WebPermissionPolicy {

    const val RESOURCE_AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    fun extractOrigin(configuredServerUrl: String?): String? {
        if (configuredServerUrl.isNullOrBlank()) return null
        val uri = runCatching { URI(configuredServerUrl.trim()) }.getOrNull() ?: return null
        if (!uri.rawUserInfo.isNullOrEmpty() || !uri.userInfo.isNullOrEmpty() || uri.rawAuthority?.contains('@') == true) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme != "https" && scheme != "http") return null
        val host = uri.host?.lowercase(Locale.ROOT) ?: return null
        val rawHost = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
        val defaultPort = if (scheme == "https") 443 else 80
        val port = uri.port
        return if (port == -1 || port == defaultPort) {
            "$scheme://$rawHost"
        } else {
            "$scheme://$rawHost:$port"
        }
    }

    fun isSameOrigin(requestOrigin: String?, configuredServerUrl: String?): Boolean {
        if (requestOrigin.isNullOrBlank() || configuredServerUrl.isNullOrBlank()) return false
        val reqUri = runCatching { URI(requestOrigin.trim()) }.getOrNull() ?: return false
        val cfgUri = runCatching { URI(configuredServerUrl.trim()) }.getOrNull() ?: return false
        if (!reqUri.rawUserInfo.isNullOrEmpty() || !reqUri.userInfo.isNullOrEmpty() || reqUri.rawAuthority?.contains('@') == true) {
            return false
        }
        if (!cfgUri.rawUserInfo.isNullOrEmpty() || !cfgUri.userInfo.isNullOrEmpty() || cfgUri.rawAuthority?.contains('@') == true) {
            return false
        }
        val reqScheme = reqUri.scheme?.lowercase(Locale.ROOT) ?: return false
        val cfgScheme = cfgUri.scheme?.lowercase(Locale.ROOT) ?: return false
        val reqHost = reqUri.host?.lowercase(Locale.ROOT) ?: return false
        val cfgHost = cfgUri.host?.lowercase(Locale.ROOT) ?: return false
        if (reqScheme != "https" && reqScheme != "http") return false
        return reqScheme == cfgScheme &&
            reqHost == cfgHost &&
            effectivePort(reqScheme, reqUri.port) == effectivePort(cfgScheme, cfgUri.port)
    }

    fun filterGrantableAudioResources(
        requestOrigin: String?,
        configuredServerUrl: String?,
        requestedResources: Array<String>?
    ): Array<String> {
        if (requestedResources.isNullOrEmpty()) return emptyArray()
        if (!isSameOrigin(requestOrigin, configuredServerUrl)) return emptyArray()
        return if (requestedResources.any { it == RESOURCE_AUDIO_CAPTURE }) {
            arrayOf(RESOURCE_AUDIO_CAPTURE)
        } else {
            emptyArray()
        }
    }

    private fun effectivePort(scheme: String, port: Int): Int {
        if (port != -1) return port
        return when (scheme) {
            "https" -> 443
            "http" -> 80
            else -> -1
        }
    }
}
