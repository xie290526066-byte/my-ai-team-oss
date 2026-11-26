package com.myaiteam.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareIntentParserTest {

    @Test
    fun queuedImagesOnlyAccumulateWithinOnePairing() {
        fun stage(previous: MainActivity.DraftShareBatch<String>?, generation: String) =
            MainActivity.DraftShareBatch.forPairing(previous, generation, "https://example.com")

        assertNull(stage(null, ""))
        val first = stage(null, "first")!!
        first.uris.add("image-a")
        first.text = "draft-a"
        assertEquals(listOf("image-a"), stage(first, "first")!!.uris)
        assertEquals("draft-a", stage(first, "first")!!.text)
        val second = stage(first, "second")!!
        assertTrue(second.uris.isEmpty())
        assertNull(second.text)
    }

    @Test
    fun roomCallbackAndDraftDeliveryUseTheCapturedGeneration() {
        val url = "https://example.org"
        var generation = "first"
        var pairingNotices = 0
        fun startShare(gen: String, server: String, previous: MainActivity.DraftShareBatch<String>? = null) =
            MainActivity.DraftShareBatch.forPairing(previous, gen, server) { pairingNotices++ }

        assertNull(startShare("", url))
        assertEquals(1, pairingNotices)
        assertNull(startShare(generation, " "))
        assertEquals(2, pairingNotices)
        val batch = startShare(generation, url)!!
        assertNotNull(startShare("second", url, batch))
        assertEquals(2, pairingNotices)
        val guard: (String, () -> Unit) -> Boolean = { expected, effect ->
            val current = expected == generation
            if (current) effect()
            current
        }
        var page = url
        val pageMatches: (String) -> Boolean = { it == page }
        batch.text = "shared text"
        batch.uris.add("sample image")
        val drafts = mutableListOf<Pair<String, String>>()
        var unavailable = 0
        var finishImage: (() -> Unit)? = null
        fun resolveRoom(): ((String?) -> Unit)? {
            var callback: ((String?) -> Unit)? = null
            batch.withRoom(guard, pageMatches, { callback = it }, { unavailable++ }) { room ->
                drafts.add(room to batch.text!!)
                finishImage = { batch.ifCurrent(guard, pageMatches) { drafts.add(room to batch.uris.single()) } }
            }
            return callback
        }

        resolveRoom()!!.invoke(null)
        assertEquals(1, unavailable)
        assertTrue(drafts.isEmpty())
        resolveRoom()!!.invoke("room-a")
        finishImage!!.invoke()
        val delayedLookup = resolveRoom()!!
        page = "https://example.com"
        delayedLookup("room-b")
        assertNull(resolveRoom())
        page = url
        generation = "second"
        assertNull(resolveRoom())
        delayedLookup("room-b")
        finishImage!!.invoke()
        assertEquals(listOf("room-a" to "shared text", "room-a" to "sample image"), drafts)

        val linked = MainActivity.DraftShareBatch.forPairing(batch, generation, url, "room-b")!!
        var destination: String? = null
        linked.withRoom(guard, pageMatches, { error("explicit link must not query the active room") },
            { error("valid explicit link") }) { destination = it }
        assertEquals("room-b", destination)
    }

    @Test
    fun localPairingDecodesExactlyFourAsciiHexDigits() {
        fun parse(digits: String) = ShareIntentParser.parsePairingClipboard(
            """{"url":"https://localhost","token":"local-fixture-prefix-\u$digits"}"""
        )
        assertEquals("local-fixture-prefix-Z", parse("005A").config?.token)
        assertEquals("local-fixture-prefix-z", parse("007a").config?.token)
        for (invalid in listOf("+05A", "-05A", "００５Ａ", "05A", "00gA")) assertFalse(parse(invalid).ok)
    }

    @Test
    fun sanitizeSharedTextCombinesSubjectAndBodyAndDeduplicatesPrefix() {
        assertEquals(
            "日报摘要\nhttps://team.example.com/report",
            ShareIntentParser.sanitizeSharedText("日报摘要", "https://team.example.com/report")
        )
        assertEquals(
            "日报摘要：已完成",
            ShareIntentParser.sanitizeSharedText("日报摘要", "日报摘要：已完成")
        )
        assertEquals(
            "只有标题",
            ShareIntentParser.sanitizeSharedText("  只有标题  ", null)
        )
        assertEquals(
            "只有正文",
            ShareIntentParser.sanitizeSharedText("   ", "  只有正文  ")
        )
    }

    @Test
    fun sanitizeSharedTextStripsControlCharsAndCapsAt4000() {
        val dirty = "Hello\u0000\u0007\u001BWorld\r\nLine\t2\u007F\u0085!"
        assertEquals("HelloWorld\nLine\t2!", ShareIntentParser.sanitizeSharedText(null, dirty))

        assertNull(ShareIntentParser.sanitizeSharedText("\u0000\u001B", "   \u007F  "))

        val oversized = "A".repeat(4500)
        val capped = ShareIntentParser.sanitizeSharedText(null, oversized)
        assertNotNull(capped)
        assertEquals(ShareIntentParser.MAX_SHARED_TEXT_CHARS, capped!!.length)
    }

    @Test
    fun sanitizeSharedTextAvoidsSplittingSurrogatePairAtCap() {
        val emoji = "\uD83D\uDE80" // 2 UTF-16 code units
        val input = "a".repeat(3999) + emoji
        val capped = ShareIntentParser.sanitizeSharedText(null, input)
        assertNotNull(capped)
        assertEquals(3999, capped!!.length)
    }

    @Test
    fun sanitizeRoomIdAcceptsSafeIdsAndRejectsInjection() {
        assertEquals("main", ShareIntentParser.sanitizeRoomId("main"))
        assertEquals("dev-team", ShareIntentParser.sanitizeRoomId("  dev-team  "))
        assertEquals("creative_v1.2", ShareIntentParser.sanitizeRoomId("creative_v1.2"))

        assertNull(ShareIntentParser.sanitizeRoomId(null))
        assertNull(ShareIntentParser.sanitizeRoomId("   "))
        assertNull(ShareIntentParser.sanitizeRoomId("main#evil"))
        assertNull(ShareIntentParser.sanitizeRoomId("main?token=abc"))
        assertNull(ShareIntentParser.sanitizeRoomId("../etc"))
        assertNull(ShareIntentParser.sanitizeRoomId("room');alert(1)//"))
        assertNull(ShareIntentParser.sanitizeRoomId("r".repeat(65)))
    }

    @Test
    fun parsePairingClipboardAcceptsTwoLineAndLabeledFormats() {
        val sampleToken = "demo-pair-token-" + "1".repeat(8)
        val twoLine = ShareIntentParser.parsePairingClipboard(
            "https://Team.Example.COM:8443/\r\n$sampleToken"
        )
        assertTrue(twoLine.ok)
        assertEquals("https://team.example.com:8443", twoLine.config?.serverUrl)
        assertEquals(sampleToken, twoLine.config?.token)

        val labeled = ShareIntentParser.parsePairingClipboard(
            "URL: https://team.example.com/\n\nToken: $sampleToken"
        )
        assertTrue(labeled.ok)
        assertEquals("https://team.example.com", labeled.config?.serverUrl)
        assertEquals(sampleToken, labeled.config?.token)
    }

    @Test
    fun parsePairingClipboardAcceptsJsonFormat() {
        val sampleToken = "demo-pair-token-" + "2".repeat(8)
        val json = """{"url": "https://chat.example.com:8443\/", "token": "$sampleToken", "version": 2}"""
        val res = ShareIntentParser.parsePairingClipboard(json)
        assertTrue(res.ok)
        assertEquals("https://chat.example.com:8443", res.config?.serverUrl)
        assertEquals(sampleToken, res.config?.token)
    }

    @Test
    fun parsePairingClipboardRejectsQueryTokenAndCleartextRemote() {
        val sampleToken = "demo-pair-token-" + "3".repeat(8)

        val queryLine = ShareIntentParser.parsePairingClipboard(
            "https://chat.example.com/?token=$sampleToken"
        )
        assertFalse(queryLine.ok)

        val queryWithTokenLine = ShareIntentParser.parsePairingClipboard(
            "https://chat.example.com/?token=$sampleToken\n$sampleToken"
        )
        assertFalse(queryWithTokenLine.ok)

        val queryJson = ShareIntentParser.parsePairingClipboard(
            """{"url":"https://chat.example.com/?token=$sampleToken","token":"$sampleToken"}"""
        )
        assertFalse(queryJson.ok)

        val remoteHttp = ShareIntentParser.parsePairingClipboard(
            "http://198.51.100.42:18980\n$sampleToken",
            allowLocalHttpDebug = true
        )
        assertFalse(remoteHttp.ok)

        val remoteHostHttp = ShareIntentParser.parsePairingClipboard(
            "http://remote.example.com:18980\n$sampleToken",
            allowLocalHttpDebug = true
        )
        assertFalse(remoteHostHttp.ok)

        val localHttpDisabled = ShareIntentParser.parsePairingClipboard(
            "http://127.0.0.1:18980\n$sampleToken",
            allowLocalHttpDebug = false
        )
        assertFalse(localHttpDisabled.ok)

        val localHttpEnabled = ShareIntentParser.parsePairingClipboard(
            "http://127.0.0.1:18980/\n$sampleToken",
            allowLocalHttpDebug = true
        )
        assertTrue(localHttpEnabled.ok)
        assertEquals("http://127.0.0.1:18980", localHttpEnabled.config?.serverUrl)
    }

    @Test
    fun parsePairingClipboardRejectsShortOrMalformedTokensAndJson() {
        assertFalse(ShareIntentParser.parsePairingClipboard("").ok)
        assertFalse(ShareIntentParser.parsePairingClipboard("https://chat.example.com\nshort").ok)
        assertFalse(
            ShareIntentParser.parsePairingClipboard(
                """{"url":"https://chat.example.com","token":"demo-pair-token-12345678","version":01}"""
            ).ok
        )
        assertFalse(
            ShareIntentParser.parsePairingClipboard(
                "https://chat.example.com\ntoken with spaces 123456"
            ).ok
        )
        assertFalse(
            ShareIntentParser.parsePairingClipboard(
                "https://chat.example.com\nabcdef0123456789\u0000"
            ).ok
        )
        assertFalse(ShareIntentParser.parsePairingClipboard("""{"url":"https://chat.example.com"}""").ok)
        assertFalse(ShareIntentParser.parsePairingClipboard("""{"url":"https://chat.example.com", broken""").ok)
    }
}
