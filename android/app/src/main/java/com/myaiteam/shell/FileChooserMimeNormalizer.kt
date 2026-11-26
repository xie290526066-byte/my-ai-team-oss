package com.myaiteam.shell

import java.util.Locale

object FileChooserMimeNormalizer {

    private val MIME_TOKEN_REGEX = Regex("^([*]/[*]|[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/([*]|[a-z0-9][a-z0-9!#$&^_.+-]{0,126}))$")
    private val MIME_PART_REGEX = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$")
    private val BARE_EXT_REGEX = Regex("^[a-z0-9]{1,16}$")

    private val EXPLICIT_EXTENSION_MIME_MAP = mapOf(
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "jpe" to "image/jpeg",
        "webp" to "image/webp",
        "gif" to "image/gif",
        "bmp" to "image/bmp",
        "svg" to "image/svg+xml",
        "heic" to "image/heic",
        "heif" to "image/heif",
        "avif" to "image/avif",
        "ico" to "image/x-icon",
        "tif" to "image/tiff",
        "tiff" to "image/tiff",
        "pdf" to "application/pdf",
        "txt" to "text/plain",
        "log" to "text/plain",
        "lua" to "text/plain",
        "csv" to "text/csv",
        "json" to "application/json",
        "md" to "text/markdown",
        "mp4" to "video/mp4",
        "m4v" to "video/mp4",
        "mov" to "video/quicktime",
        "webm" to "video/webm"
    )

    private val IMAGE_EXTENSIONS = setOf(
        "png", "jpg", "jpeg", "jpe", "webp", "gif", "bmp", "svg",
        "heic", "heif", "avif", "ico", "tif", "tiff",
        "dng", "raw", "cr2", "nef"
    )

    fun normalizeAcceptTypes(
        acceptTypes: Array<out String?>?,
        isCaptureEnabled: Boolean = false,
        extensionToMime: (String) -> String? = { null }
    ): Array<String> {
        val normalized = LinkedHashSet<String>()
        var sawImageHint = false

        if (acceptTypes != null) {
            for (rawEntry in acceptTypes) {
                if (rawEntry.isNullOrEmpty()) continue

                for (rawToken in rawEntry.split(',')) {
                    if (hasDisallowedControlChar(rawToken)) continue
                    val token = rawToken.substringBefore(';').trim().lowercase(Locale.ROOT)
                    if (token.isEmpty()) continue

                    if (token.contains('/')) {
                        if (isValidMimeType(token)) {
                            if (token == "*/*") return arrayOf("*/*")
                            normalized.add(token)
                        }
                        continue
                    }

                    val ext = token.removePrefix(".")
                    if (ext.isEmpty() || !BARE_EXT_REGEX.matches(ext)) continue
                    if (IMAGE_EXTENSIONS.contains(ext)) sawImageHint = true

                    val rawMapped = EXPLICIT_EXTENSION_MIME_MAP[ext] ?: extensionToMime(ext)
                    if (rawMapped != null && !hasDisallowedControlChar(rawMapped)) {
                        val mapped = rawMapped.substringBefore(';').trim().lowercase(Locale.ROOT)
                        if (isValidMimeType(mapped)) {
                            if (mapped == "*/*") return arrayOf("*/*")
                            normalized.add(mapped)
                        }
                    }
                }
            }
        }

        if (normalized.isEmpty()) {
            return if (isCaptureEnabled || sawImageHint) arrayOf("image/*") else arrayOf("*/*")
        }

        val wildcardPrefixes = normalized
            .filter { it.endsWith("/*") }
            .map { it.removeSuffix("*") }
            .toSet()

        if (wildcardPrefixes.isNotEmpty()) {
            val collapsed = normalized.filter { mime ->
                mime.endsWith("/*") || wildcardPrefixes.none { prefix -> mime.startsWith(prefix) }
            }
            if (collapsed.isNotEmpty()) {
                return collapsed.toTypedArray()
            }
        }

        return normalized.toTypedArray()
    }

    private fun hasDisallowedControlChar(value: String): Boolean {
        for (ch in value) {
            val code = ch.code
            if ((code in 0x00..0x1F && ch != '\t' && ch != '\r' && ch != '\n') || code == 0x7F) {
                return true
            }
        }
        return false
    }

    private fun isValidMimeType(candidate: String): Boolean {
        if (candidate.contains("..") || hasDisallowedControlChar(candidate)) return false
        if (!MIME_TOKEN_REGEX.matches(candidate)) return false
        if (candidate == "*/*") return true
        val slash = candidate.indexOf('/')
        val type = candidate.substring(0, slash)
        val subtype = candidate.substring(slash + 1)
        if (type.contains('*') && type != "*") return false
        if (subtype.contains('*') && subtype != "*") return false
        if (type == "*" && subtype != "*") return false
        if (!MIME_PART_REGEX.matches(type)) return false
        if (subtype != "*" && !MIME_PART_REGEX.matches(subtype)) return false
        return true
    }
}
