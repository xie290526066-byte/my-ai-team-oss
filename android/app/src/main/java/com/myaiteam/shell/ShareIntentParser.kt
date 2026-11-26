package com.myaiteam.shell

import java.util.Locale

/**
 * Pure-Kotlin helpers for Android Share Sheet payloads, room deep-link IDs,
 * and clipboard pairing snippets (JVM-testable without Android framework or org.json).
 */
object ShareIntentParser {

    const val MAX_SHARED_TEXT_CHARS = 4000
    const val MIN_TOKEN_LENGTH = 16
    const val MAX_TOKEN_LENGTH = 512

    private val ROOM_ID_REGEX = Regex("^[A-Za-z0-9._-]{1,64}$")
    private val URL_LABEL_PREFIX_REGEX = Regex(
        "^(?:url|server|server_url|serverUrl|host|地址|服务器地址)\\s*[:：=]\\s*",
        RegexOption.IGNORE_CASE
    )
    private val TOKEN_LABEL_PREFIX_REGEX = Regex(
        "^(?:token|access_token|accessToken|session_token|sessionToken|口令|访问口令)\\s*[:：=]\\s*",
        RegexOption.IGNORE_CASE
    )

    data class PairingConfig(
        val serverUrl: String,
        val token: String
    )

    data class PairingParseResult(
        val ok: Boolean,
        val config: PairingConfig? = null,
        val error: String? = null
    )

    fun stripControlChars(raw: String): String {
        val normalized = raw
            .removePrefix("\uFEFF")
            .replace("\r\n", "\n")
            .replace('\r', '\n')
        val sb = StringBuilder(normalized.length)
        for (ch in normalized) {
            val code = ch.code
            if (ch == '\n' || ch == '\t') {
                sb.append(ch)
            } else if (code in 0x00..0x1F || code == 0x7F || code in 0x80..0x9F) {
                continue
            } else {
                sb.append(ch)
            }
        }
        return sb.toString()
    }

    fun sanitizeSharedText(
        subject: String?,
        text: String?,
        maxLength: Int = MAX_SHARED_TEXT_CHARS
    ): String? {
        val cap = maxLength.coerceAtLeast(1)
        val cleanSubject = subject?.let { stripControlChars(it).trim() }.orEmpty()
        val cleanText = text?.let { stripControlChars(it).trim() }.orEmpty()

        val combined = when {
            cleanSubject.isEmpty() && cleanText.isEmpty() -> return null
            cleanSubject.isEmpty() -> cleanText
            cleanText.isEmpty() -> cleanSubject
            cleanText == cleanSubject || cleanText.startsWith(cleanSubject) -> cleanText
            else -> "$cleanSubject\n$cleanText"
        }

        val bounded = truncateSafely(combined, cap).trim()
        return bounded.ifEmpty { null }
    }

    fun sanitizeRoomId(rawRoomId: String?): String? {
        if (rawRoomId.isNullOrBlank()) return null
        val cleaned = stripControlChars(rawRoomId).trim()
        if (!ROOM_ID_REGEX.matches(cleaned)) return null
        return cleaned
    }

    fun parsePairingClipboard(
        raw: String?,
        allowLocalHttpDebug: Boolean = false
    ): PairingParseResult {
        if (raw.isNullOrBlank()) {
            return PairingParseResult(false, error = "剪贴板为空")
        }
        val trimmed = raw.removePrefix("\uFEFF").trim()
        if (trimmed.isEmpty()) {
            return PairingParseResult(false, error = "剪贴板为空")
        }
        if (hasDisallowedControlChar(trimmed)) {
            return PairingParseResult(false, error = "剪贴板包含非法控制字符")
        }

        val extracted = if (trimmed.startsWith("{")) {
            extractFromJson(trimmed)
                ?: return PairingParseResult(false, error = "JSON 配对格式无效，需包含 url 与 token 字段")
        } else {
            extractFromLines(trimmed)
                ?: return PairingParseResult(false, error = "未识别到配对信息，请复制「HTTPS 地址 + 换行 + 口令」或 JSON")
        }

        val rawUrl = extracted.first.trim()
        val rawToken = extracted.second.trim()

        if (containsQueryTokenParam(rawUrl)) {
            return PairingParseResult(false, error = "禁止在 URL 查询参数中携带口令，请分两行或使用 JSON 传入")
        }

        val urlCheck = UrlValidator.validateAndNormalize(
            rawUrl,
            allowLocalHttpDebug = allowLocalHttpDebug
        )
        if (!urlCheck.valid || urlCheck.normalizedUrl == null) {
            return PairingParseResult(false, error = urlCheck.error ?: "服务器地址无效")
        }

        if (rawToken.length < MIN_TOKEN_LENGTH || rawToken.length > MAX_TOKEN_LENGTH) {
            return PairingParseResult(false, error = "访问口令长度无效（需 $MIN_TOKEN_LENGTH~$MAX_TOKEN_LENGTH 字符）")
        }
        if (rawToken.any { it.isWhitespace() } || hasDisallowedControlChar(rawToken)) {
            return PairingParseResult(false, error = "访问口令不能包含空白或控制字符")
        }
        val lowerToken = rawToken.lowercase(Locale.ROOT)
        if (lowerToken.startsWith("http://") || lowerToken.startsWith("https://")) {
            return PairingParseResult(false, error = "访问口令格式无效")
        }

        return PairingParseResult(
            ok = true,
            config = PairingConfig(
                serverUrl = urlCheck.normalizedUrl,
                token = rawToken
            )
        )
    }

    private fun truncateSafely(text: String, maxChars: Int): String {
        if (text.length <= maxChars) return text
        var end = maxChars
        if (end > 0 && Character.isHighSurrogate(text[end - 1])) {
            end -= 1
        }
        return text.substring(0, end)
    }

    private fun hasDisallowedControlChar(value: String): Boolean {
        for (ch in value) {
            val code = ch.code
            if (ch == '\n' || ch == '\r' || ch == '\t') continue
            if (code in 0x00..0x1F || code == 0x7F || code in 0x80..0x9F) {
                return true
            }
        }
        return false
    }

    private fun containsQueryTokenParam(rawUrl: String): Boolean {
        val queryIdx = rawUrl.indexOf('?')
        if (queryIdx == -1) return false
        val query = rawUrl.substring(queryIdx + 1).substringBefore('#')
        for (pair in query.split('&')) {
            val key = pair.substringBefore('=').trim().lowercase(Locale.ROOT)
            if (key == "token" || key == "access_token") {
                return true
            }
        }
        return false
    }

    private fun extractFromLines(raw: String): Pair<String, String>? {
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val lines = normalized
            .split('\n')
            .map { it.trim() }
            .filter { it.isNotEmpty() }

        if (lines.isEmpty()) return null

        // Single-line whitespace-separated "<url> <token>" (only when no query token smuggling)
        if (lines.size == 1) {
            val parts = lines[0].split(Regex("\\s+")).filter { it.isNotEmpty() }
            if (parts.size == 2 && isHttpScheme(parts[0])) {
                return parts[0] to parts[1]
            }
            return null
        }

        var foundUrl: String? = null
        var foundToken: String? = null

        for (line in lines) {
            val strippedUrl = URL_LABEL_PREFIX_REGEX.replaceFirst(line, "").trim()
            if (foundUrl == null && isHttpScheme(strippedUrl)) {
                foundUrl = strippedUrl
                continue
            }
            val strippedToken = TOKEN_LABEL_PREFIX_REGEX.replaceFirst(line, "").trim()
            if (foundToken == null && strippedToken.isNotEmpty() && !isHttpScheme(strippedToken)) {
                foundToken = strippedToken
            }
        }

        if (foundUrl == null || foundToken == null) return null
        return foundUrl to foundToken
    }

    private fun isHttpScheme(candidate: String): Boolean {
        val lower = candidate.lowercase(Locale.ROOT)
        return lower.startsWith("https://") || lower.startsWith("http://")
    }

    private fun extractFromJson(json: String): Pair<String, String>? {
        val fields = parseFlatJsonStrings(json) ?: return null
        val url = fields["url"]
            ?: fields["serverUrl"]
            ?: fields["server_url"]
            ?: return null
        val token = fields["token"]
            ?: fields["accessToken"]
            ?: fields["access_token"]
            ?: fields["sessionToken"]
            ?: fields["session_token"]
            ?: return null
        return url to token
    }

    /**
     * Minimal RFC 8259 flat-object parser for string fields without org.json dependency.
     * Skips valid primitive/nested values for unrelated keys while validating overall structure.
     */
    private fun parseFlatJsonStrings(input: String): Map<String, String>? {
        val n = input.length
        var idx = skipWs(input, 0)
        if (idx >= n || input[idx] != '{') return null
        idx = skipWs(input, idx + 1)

        val result = LinkedHashMap<String, String>()
        if (idx < n && input[idx] == '}') {
            return if (skipWs(input, idx + 1) == n) result else null
        }

        while (idx < n) {
            if (input[idx] != '"') return null
            val keyRes = parseJsonString(input, idx) ?: return null
            val key = keyRes.first
            idx = skipWs(input, keyRes.second)
            if (idx >= n || input[idx] != ':') return null
            idx = skipWs(input, idx + 1)
            if (idx >= n) return null

            if (input[idx] == '"') {
                val valRes = parseJsonString(input, idx) ?: return null
                result[key] = valRes.first
                idx = skipWs(input, valRes.second)
            } else {
                val nextIdx = skipJsonValue(input, idx, depth = 0) ?: return null
                idx = skipWs(input, nextIdx)
            }

            if (idx >= n) return null
            when (input[idx]) {
                ',' -> {
                    idx = skipWs(input, idx + 1)
                    if (idx >= n) return null
                }
                '}' -> {
                    return if (skipWs(input, idx + 1) == n) result else null
                }
                else -> return null
            }
        }
        return null
    }

    private fun skipWs(s: String, start: Int): Int {
        var i = start
        while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) {
            i++
        }
        return i
    }

    private fun parseJsonString(s: String, startQuote: Int): Pair<String, Int>? {
        val n = s.length
        if (startQuote >= n || s[startQuote] != '"') return null
        val sb = StringBuilder()
        var i = startQuote + 1
        while (i < n) {
            val ch = s[i]
            if (ch == '"') {
                return sb.toString() to (i + 1)
            }
            if (ch == '\\') {
                i++
                if (i >= n) return null
                when (val esc = s[i]) {
                    '"', '\\', '/' -> sb.append(esc)
                    'b' -> sb.append('\b')
                    'f' -> sb.append('\u000C')
                    'n' -> sb.append('\n')
                    'r' -> sb.append('\r')
                    't' -> sb.append('\t')
                    'u' -> {
                        if (i + 4 >= n) return null
                        val hex = s.substring(i + 1, i + 5)
                        if (!hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) return null
                        val code = hex.toInt(16)
                        sb.append(code.toChar())
                        i += 4
                    }
                    else -> return null
                }
                i++
            } else if (ch.code < 0x20) {
                return null
            } else {
                sb.append(ch)
                i++
            }
        }
        return null
    }

    private fun skipJsonValue(s: String, start: Int, depth: Int): Int? {
        if (depth > 8) return null
        val n = s.length
        val i = skipWs(s, start)
        if (i >= n) return null
        return when (s[i]) {
            '"' -> parseJsonString(s, i)?.second
            '{' -> {
                var cur = skipWs(s, i + 1)
                if (cur < n && s[cur] == '}') return cur + 1
                while (cur < n) {
                    val keyEnd = parseJsonString(s, cur)?.second ?: return null
                    cur = skipWs(s, keyEnd)
                    if (cur >= n || s[cur] != ':') return null
                    cur = skipJsonValue(s, cur + 1, depth + 1) ?: return null
                    cur = skipWs(s, cur)
                    if (cur >= n) return null
                    if (s[cur] == ',') {
                        cur = skipWs(s, cur + 1)
                    } else if (s[cur] == '}') {
                        return cur + 1
                    } else {
                        return null
                    }
                }
                null
            }
            '[' -> {
                var cur = skipWs(s, i + 1)
                if (cur < n && s[cur] == ']') return cur + 1
                while (cur < n) {
                    cur = skipJsonValue(s, cur, depth + 1) ?: return null
                    cur = skipWs(s, cur)
                    if (cur >= n) return null
                    if (s[cur] == ',') {
                        cur = skipWs(s, cur + 1)
                    } else if (s[cur] == ']') {
                        return cur + 1
                    } else {
                        return null
                    }
                }
                null
            }
            't' -> if (s.startsWith("true", i)) i + 4 else null
            'f' -> if (s.startsWith("false", i)) i + 5 else null
            'n' -> if (s.startsWith("null", i)) i + 4 else null
            else -> {
                var cur = i
                if (cur < n && s[cur] == '-') cur++
                val numStart = cur
                if (cur < n && s[cur] == '0') {
                    cur++
                    if (cur < n && s[cur] in '0'..'9') return null
                } else {
                    while (cur < n && s[cur] in '0'..'9') cur++
                }
                if (cur == numStart) return null
                if (cur < n && s[cur] == '.') {
                    cur++
                    val fracStart = cur
                    while (cur < n && s[cur] in '0'..'9') cur++
                    if (cur == fracStart) return null
                }
                if (cur < n && (s[cur] == 'e' || s[cur] == 'E')) {
                    cur++
                    if (cur < n && (s[cur] == '+' || s[cur] == '-')) cur++
                    val expStart = cur
                    while (cur < n && s[cur] in '0'..'9') cur++
                    if (cur == expStart) return null
                }
                cur
            }
        }
    }
}
