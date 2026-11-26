package com.myaiteam.shell

data class SseEvent(
    val id: String? = null,
    val event: String = "message",
    val data: String = "",
    val retryMs: Long? = null
)

sealed class SseParseOutput {
    data object Heartbeat : SseParseOutput()
    data class Event(val sseEvent: SseEvent) : SseParseOutput()
}

class SseParser {
    private var currentEvent: String = "message"
    private val dataLines = mutableListOf<String>()
    private var currentId: String? = null
    private var currentRetryMs: Long? = null
    private var isFirstLine = true

    var lastEventId: String? = null
        private set

    fun feedLine(rawLine: String): SseParseOutput? {
        var line = rawLine.trimEnd('\r')
        if (isFirstLine) {
            isFirstLine = false
            if (line.startsWith("\uFEFF")) {
                line = line.removePrefix("\uFEFF")
            }
        }

        // Blank line dispatches accumulated event
        if (line.isEmpty()) {
            if (dataLines.isEmpty() && currentEvent == "message" && currentRetryMs == null) {
                return null
            }
            val joinedData = dataLines.joinToString("\n")
            val eventName = currentEvent.ifEmpty { "message" }
            val dispatchedId = currentId ?: lastEventId
            if (currentId != null) {
                lastEventId = currentId
            }
            val out = SseEvent(
                id = dispatchedId,
                event = eventName,
                data = joinedData,
                retryMs = currentRetryMs
            )
            currentEvent = "message"
            dataLines.clear()
            currentId = null
            currentRetryMs = null
            return SseParseOutput.Event(out)
        }

        // Comment / keepalive line (e.g. `: ping` or `: connected`)
        if (line.startsWith(":")) {
            return SseParseOutput.Heartbeat
        }

        val colonIdx = line.indexOf(':')
        val field: String
        val value: String
        if (colonIdx == -1) {
            field = line
            value = ""
        } else {
            field = line.substring(0, colonIdx)
            val after = line.substring(colonIdx + 1)
            value = if (after.startsWith(" ")) after.substring(1) else after
        }

        when (field) {
            "event" -> currentEvent = value
            "data" -> dataLines.add(value)
            "id" -> if (!value.contains('\u0000')) {
                currentId = value
                lastEventId = value
            }
            "retry" -> {
                val parsed = value.toLongOrNull()
                if (parsed != null && parsed >= 0L) {
                    currentRetryMs = parsed
                }
            }
        }
        return null
    }

    fun resetStreamBuffer() {
        currentEvent = "message"
        dataLines.clear()
        currentId = null
        currentRetryMs = null
        isFirstLine = true
    }
}
