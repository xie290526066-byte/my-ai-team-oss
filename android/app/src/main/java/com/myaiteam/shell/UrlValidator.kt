package com.myaiteam.shell

import java.net.URI
import java.util.Locale

object UrlValidator {

    data class ValidationResult(
        val valid: Boolean,
        val normalizedUrl: String? = null,
        val error: String? = null
    )

    private val LOOPBACK_HOSTS = setOf("127.0.0.1", "localhost")

    fun isLoopbackHost(host: String?): Boolean {
        val h = host?.trim()?.lowercase(Locale.ROOT) ?: return false
        return LOOPBACK_HOSTS.contains(h)
    }

    fun validateAndNormalize(
        rawUrl: String,
        allowLocalHttpDebug: Boolean = false
    ): ValidationResult {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) {
            return ValidationResult(false, error = "服务器地址不能为空")
        }
        val uri = try {
            URI(trimmed)
        } catch (_: java.net.URISyntaxException) {
            return ValidationResult(false, error = "URL 格式无效")
        }

        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "https" && scheme != "http") {
            return ValidationResult(false, error = "仅支持 https://（或本机调试开启时的 http://127.0.0.1）")
        }
        if (!uri.userInfo.isNullOrEmpty()) {
            return ValidationResult(false, error = "URL 中禁止包含用户名或密码")
        }
        val host = uri.host?.lowercase(Locale.ROOT)
            ?: return ValidationResult(false, error = "缺少有效主机名")

        if (!uri.rawQuery.isNullOrEmpty() || !uri.rawFragment.isNullOrEmpty()) {
            return ValidationResult(false, error = "服务器基础地址不能包含查询参数（如 ?token=）或片段")
        }

        if (scheme == "http") {
            if (!allowLocalHttpDebug) {
                return ValidationResult(false, error = "远程连接必须使用 HTTPS；仅本机调试可开启 HTTP")
            }
            if (!isLoopbackHost(host)) {
                return ValidationResult(false, error = "HTTP 仅允许 127.0.0.1 / localhost，非本机必须使用 HTTPS")
            }
        }

        // Only a colon outside a bracketed IPv6 literal introduces a port.
        val authorityTail = uri.rawAuthority.orEmpty().substringAfterLast('@').substringAfterLast(']')
        if (':' in authorityTail) {
            val digits = authorityTail.substringAfter(':')
            if (digits.isEmpty() || digits.any { it !in '0'..'9' } || uri.port !in 1..65535) {
                return ValidationResult(false, error = "端口必须是 1 至 65535 之间的整数")
            }
        }
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        val pathPart = uri.rawPath?.trimEnd('/') ?: ""
        val normalized = "$scheme://$host$portPart$pathPart"
        return ValidationResult(true, normalizedUrl = normalized)
    }
}
