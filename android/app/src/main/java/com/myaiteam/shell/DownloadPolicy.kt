package com.myaiteam.shell

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Locale

data class DownloadUrlValidation(
    val valid: Boolean,
    val normalizedUrl: String? = null,
    val error: String? = null
)

/**
 * Pure-Kotlin download URL, origin, and filename sanitization policy (JVM-testable without Robolectric).
 * Fail-closed: rejects javascript:, file:, data:, blob:, content:, protocol-relative, and cross-origin URLs
 * before any session Cookie or Authorization Bearer token is ever attached.
 */
object DownloadPolicy {

    const val MAX_FILENAME_LENGTH = 120
    const val MAX_SHARE_IMAGES = 6
    const val MAX_SHARE_IMAGE_BYTES = 5 * 1024 * 1024

    private val MIME_EXTENSION_MAP = mapOf(
        "image/png" to "png",
        "image/jpeg" to "jpg",
        "image/jpg" to "jpg",
        "image/webp" to "webp",
        "image/gif" to "gif",
        "video/mp4" to "mp4",
        "video/webm" to "webm",
        "video/quicktime" to "mov",
        "audio/mpeg" to "mp3",
        "audio/mp4" to "m4a",
        "audio/ogg" to "ogg",
        "audio/wav" to "wav",
        "application/pdf" to "pdf",
        "text/markdown" to "md",
        "text/plain" to "txt",
        "text/csv" to "csv",
        "application/json" to "json",
        "application/zip" to "zip"
    )

    private val ALLOWED_INBOUND_IMAGE_MIMES = setOf(
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/webp",
        "image/gif",
        "image/heic",
        "image/heif",
        "image/bmp"
    )

    private val CONTROL_CHARS_RE = Regex("[\\u0000-\\u001F\\u007F-\\u009F]")
    private val UNSAFE_NAME_CHARS_RE = Regex("[/\\\\:*?\"<>|]+")

    fun validateDownloadUrl(rawUrl: String?, configuredServerUrl: String?): DownloadUrlValidation {
        if (rawUrl.isNullOrBlank()) {
            return DownloadUrlValidation(valid = false, error = "下载地址为空")
        }
        if (configuredServerUrl.isNullOrBlank()) {
            return DownloadUrlValidation(valid = false, error = "服务器尚未配置")
        }
        val trimmed = rawUrl.trim()
        if (CONTROL_CHARS_RE.containsMatchIn(trimmed)) {
            return DownloadUrlValidation(valid = false, error = "下载地址包含非法控制字符")
        }
        val parsed = runCatching { URI(trimmed) }.getOrNull()
            ?: return DownloadUrlValidation(valid = false, error = "下载地址格式无效")
        val scheme = parsed.scheme?.lowercase(Locale.ROOT)
        if (scheme != "https" && scheme != "http") {
            return DownloadUrlValidation(valid = false, error = "仅允许 HTTP(S) 下载协议")
        }
        if (!parsed.rawUserInfo.isNullOrEmpty()) {
            return DownloadUrlValidation(valid = false, error = "下载地址禁止包含认证信息")
        }
        if (!WebPermissionPolicy.isSameOrigin(trimmed, configuredServerUrl)) {
            return DownloadUrlValidation(valid = false, error = "拒绝跨源下载地址")
        }
        return DownloadUrlValidation(valid = true, normalizedUrl = parsed.toASCIIString())
    }

    fun resolveAndValidateDownloadUrl(rawUrl: String?, configuredServerUrl: String?): DownloadUrlValidation {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return DownloadUrlValidation(valid = false, error = "下载地址为空")
        }
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
            val origin = WebPermissionPolicy.extractOrigin(configuredServerUrl)
                ?: return DownloadUrlValidation(valid = false, error = "服务器地址无效")
            return validateDownloadUrl("$origin$trimmed", configuredServerUrl)
        }
        return validateDownloadUrl(trimmed, configuredServerUrl)
    }

    fun normalizeMimeType(rawMime: String?): String {
        if (rawMime.isNullOrBlank()) return "application/octet-stream"
        val clean = rawMime.substringBefore(';').trim().lowercase(Locale.ROOT)
        return if (clean.contains('/')) clean else "application/octet-stream"
    }

    fun isMediaGallerySaveable(mimeType: String?, kind: String? = null): Boolean {
        val norm = normalizeMimeType(mimeType)
        if (norm.startsWith("image/") || norm.startsWith("video/")) return true
        val cleanKind = kind?.trim()?.lowercase(Locale.ROOT)
        return cleanKind == "image" || cleanKind == "video"
    }

    fun isAllowedInboundImageMime(mimeType: String?): Boolean {
        val norm = normalizeMimeType(mimeType)
        return norm in ALLOWED_INBOUND_IMAGE_MIMES
    }

    fun extensionForMime(mimeType: String?): String? {
        val norm = normalizeMimeType(mimeType)
        return MIME_EXTENSION_MAP[norm]
    }

    fun extractFileNameFromContentDisposition(contentDisposition: String?): String? {
        if (contentDisposition.isNullOrBlank()) return null
        val extStarMatch = Regex("""filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)""")
            .find(contentDisposition)
        if (extStarMatch != null) {
            val raw = extStarMatch.groupValues[1].trim().trim('"')
            val decoded = runCatching {
                URLDecoder.decode(raw, StandardCharsets.UTF_8.name())
            }.getOrDefault(raw)
            if (decoded.isNotBlank()) return decoded
        }
        val quotedMatch = Regex("""filename\s*=\s*"([^"\r\n]+)"""", RegexOption.IGNORE_CASE)
            .find(contentDisposition)
        if (quotedMatch != null && quotedMatch.groupValues[1].isNotBlank()) {
            return quotedMatch.groupValues[1]
        }
        val bareMatch = Regex("""filename\s*=\s*([^;\r\n]+)""", RegexOption.IGNORE_CASE)
            .find(contentDisposition)
        if (bareMatch != null && bareMatch.groupValues[1].isNotBlank()) {
            return bareMatch.groupValues[1].trim().trim('"')
        }
        return null
    }

    fun sanitizeDownloadFileName(
        rawUrl: String?,
        contentDisposition: String? = null,
        mimeType: String? = null,
        explicitName: String? = null
    ): String {
        val urlSegment = runCatching {
            val path = URI(rawUrl?.trim().orEmpty()).path.orEmpty()
            val seg = path.substringAfterLast('/')
            if (seg.isBlank()) null else URLDecoder.decode(seg, StandardCharsets.UTF_8.name())
        }.getOrNull()

        val rawCandidate = extractFileNameFromContentDisposition(contentDisposition)
            ?: explicitName?.takeIf { it.isNotBlank() }
            ?: urlSegment
            ?: "download"

        var cleaned = CONTROL_CHARS_RE.replace(rawCandidate, "")
            .trim()
            .let { UNSAFE_NAME_CHARS_RE.replace(it, "_") }

        // Explicitly neutralize ".." traversal sequences
        while (cleaned.contains("..")) {
            cleaned = cleaned.replace("..", "_")
        }
        cleaned = cleaned.trim('.', ' ', '_')

        if (cleaned.isEmpty()) {
            cleaned = "download"
        }

        val dotIdx = cleaned.lastIndexOf('.')
        val existingExt = if (dotIdx in 1 until cleaned.length - 1) {
            cleaned.substring(dotIdx + 1).lowercase(Locale.ROOT)
        } else {
            null
        }
        val safeExt = existingExt?.takeIf { it.length in 1..10 && it.all { ch -> ch.isLetterOrDigit() } }
            ?: extensionForMime(mimeType)

        val stemRaw = if (existingExt != null && dotIdx > 0) cleaned.substring(0, dotIdx) else cleaned
        val stem = stemRaw.trim('.', ' ').ifEmpty { "download" }

        return if (safeExt != null) {
            val maxStemLen = (MAX_FILENAME_LENGTH - safeExt.length - 1).coerceAtLeast(8)
            val boundedStem = stem.take(maxStemLen).trimEnd('.', ' ').ifEmpty { "download" }
            "$boundedStem.$safeExt"
        } else {
            stem.take(MAX_FILENAME_LENGTH).trimEnd('.', ' ').ifEmpty { "download" }
        }
    }
}
