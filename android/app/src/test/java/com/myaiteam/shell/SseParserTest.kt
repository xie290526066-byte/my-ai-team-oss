package com.myaiteam.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SseParserTest {

    @Test
    fun stripsLeadingUtf8BomAndParsesMessageWithId() {
        val parser = SseParser()
        assertNull(parser.feedLine("\uFEFFid: 42"))
        assertNull(parser.feedLine("event: message"))
        assertNull(parser.feedLine("data: {\"seq\":42,\"content\":\"你好\"}"))
        val out = parser.feedLine("") as SseParseOutput.Event
        assertEquals("42", out.sseEvent.id)
        assertEquals("message", out.sseEvent.event)
        assertEquals("{\"seq\":42,\"content\":\"你好\"}", out.sseEvent.data)
        assertEquals("42", parser.lastEventId)
    }

    @Test
    fun emitsHeartbeatForCommentLines() {
        val parser = SseParser()
        val out = parser.feedLine(": ping")
        assertTrue(out is SseParseOutput.Heartbeat)
    }

    @Test
    fun handlesMultiLineDataAndRetryField() {
        val parser = SseParser()
        assertNull(parser.feedLine("event: action_created"))
        assertNull(parser.feedLine("retry: 5000"))
        assertNull(parser.feedLine("data: line1"))
        assertNull(parser.feedLine("data: line2"))
        val out = parser.feedLine("") as SseParseOutput.Event
        assertEquals("action_created", out.sseEvent.event)
        assertEquals(5000L, out.sseEvent.retryMs)
        assertEquals("line1\nline2", out.sseEvent.data)
    }

    @Test
    fun parsesTruncatedSyncSignalEventAndPreservesLastEventId() {
        val parser = SseParser()
        assertNull(parser.feedLine("id: 100"))
        assertNull(parser.feedLine("data: {\"seq\":100}"))
        val first = parser.feedLine("") as SseParseOutput.Event
        assertEquals("100", first.sseEvent.id)

        assertNull(parser.feedLine("event: sync_required"))
        assertNull(parser.feedLine("data: {\"truncated\":true,\"latestSeq\":250}"))
        val syncEvt = parser.feedLine("") as SseParseOutput.Event
        assertEquals("sync_required", syncEvt.sseEvent.event)
        assertTrue(syncEvt.sseEvent.data.contains("\"truncated\":true"))
        assertEquals("100", syncEvt.sseEvent.id)
    }

    @Test
    fun handlesCrlfLinesAndEmptySyncRequiredEvent() {
        val parser = SseParser()
        assertNull(parser.feedLine("id: 101\r"))
        assertNull(parser.feedLine("event: sync_required\r"))
        val syncEvt = parser.feedLine("\r") as SseParseOutput.Event
        assertEquals("101", syncEvt.sseEvent.id)
        assertEquals("sync_required", syncEvt.sseEvent.event)
        assertEquals("", syncEvt.sseEvent.data)
        assertEquals("101", parser.lastEventId)

        assertNull(parser.feedLine("event: message\r"))
        assertNull(parser.feedLine("data: {\"seq\":102}\r"))
        val msgEvt = parser.feedLine("\r") as SseParseOutput.Event
        assertEquals("message", msgEvt.sseEvent.event)
        assertEquals("{\"seq\":102}", msgEvt.sseEvent.data)
        assertEquals("101", msgEvt.sseEvent.id)
    }
}
