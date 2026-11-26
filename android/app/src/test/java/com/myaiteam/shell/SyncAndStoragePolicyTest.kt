package com.myaiteam.shell

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SyncAndStoragePolicyTest {

    @Test
    fun rePairingFencesOldReadersEvenAfterReturningToTheSameSettings() {
        val settings = PairingSettings("https://localhost", "fixture-a", false, true, true)
        val first = PairingState(settings, "one", 51L)
        assertEquals(first, first.change("one", settings) { error("unchanged") })
        assertEquals(51L, first.change("one", settings.copy(pushEnabled = false)) { "off" }!!.lastSeq)
        assertEquals(0L, first.change("one", settings.copy(serverUrl = "https://localhost/team")) { "url" }!!.lastSeq)
        val second = first.change("one", settings.copy(accessToken = "fixture-b")) { "two" }!!
        assertEquals(0L, second.lastSeq)
        val third = second.change("two", settings) { "three" }!!
        assertTrue(third.change("one", settings) { error("stale save") } == null)
        assertTrue(third.consumed("one", 52L) == null)
        assertEquals(1L, third.consumed("three", 1L)!!)
        assertTrue(first.consumed("one", 50L) == null)
    }

    @Test
    fun onlyAcceptedCurrentLoginsCanSaveAndActivate() {
        val first = PairingSettings("https://example.com", "fixture-a", false, true, true)
        val next = first.copy(serverUrl = "https://example.org", accessToken = "fixture-b", pushEnabled = false)
        var state = PairingState(first.copy(serverUrl = "", accessToken = ""), "", 0L)
        var serial = 0
        val effects = mutableListOf<String>()
        fun finish(outcome: MainActivity.AuthOutcome, expected: String, proposed: PairingSettings?) =
            outcome.activateIfCurrent(expected, proposed, withCurrent = { generation, effect ->
                val current = generation.isNotEmpty() && generation == state.generation
                if (current) effect()
                current
            }, savePairing = { generation, settings ->
                val saved = state.change(generation, settings) { (++serial).toString() }
                if (saved != null) {
                    state = saved
                    effects.add("save")
                }
                saved != null
            }) { cookies ->
                effects.add("session:${cookies.single()}")
                if (proposed != null) effects.add("push:${state.settings.pushEnabled}")
            }

        val cookieA = "my_ai_team_token=fixture-session-a; Path=/; HttpOnly"
        val cookieB = "my_ai_team_token=fixture-session-b; Path=/; HttpOnly"
        val success = """{ "ok": true }"""
        fun reply(body: String, cookie: String? = cookieB, code: Int = 200, type: String = "application/json"): MainActivity.AuthOutcome {
            val builder = Response.Builder()
                .request(Request.Builder().url("https://example.org/api/auth/login").build())
                .protocol(Protocol.HTTP_1_1).code(code).message("fixture")
                .body(body.toResponseBody(type.toMediaType()))
            if (cookie != null) builder.addHeader("Set-Cookie", cookie)
            return builder.build().use { MainActivity.AuthOutcome.fromLoginResponse(it) }
        }

        val a = reply(success, cookieA)
        val b = reply(success, cookieB)
        assertTrue(finish(a, "", first))
        assertEquals(listOf("save", "session:$cookieA", "push:true"), effects)
        state = state.copy(lastSeq = 51L)
        val working = state
        effects.clear()
        fun rejected(outcome: MainActivity.AuthOutcome) {
            assertFalse(finish(outcome, working.generation, next))
        }
        rejected(reply(success, code = 401))
        rejected(reply(success, code = 201))
        rejected(reply("<html><body>Unrelated page</body></html>", type = "text/html"))
        rejected(reply("""{"ok":false}"""))
        rejected(reply("""{"ok":"true"}"""))
        rejected(reply("{}"))
        rejected(reply("$success trailing text"))
        rejected(reply(success, cookie = null))
        rejected(reply(success, cookie = "other=fixture; Path=/"))
        rejected(reply(success, cookie = "my_ai_team_token=; Path=/"))
        assertFalse(finish(b, "", next)) // A late first-setup response also needs a successful save.
        assertEquals(working, state)
        assertTrue(effects.isEmpty())

        assertTrue(finish(b, working.generation, next))
        assertEquals(next, state.settings)
        assertEquals(0L, state.lastSeq)
        assertEquals(listOf("save", "session:$cookieB", "push:false"), effects)
        state = state.copy(lastSeq = 7L)
        val current = state
        effects.clear()
        assertFalse(finish(a, working.generation, first))
        assertFalse(finish(a, working.generation, null))
        assertTrue(effects.isEmpty())
        assertTrue(finish(b, current.generation, null)) // Reconnect without re-pairing.
        assertEquals(current, state)
        assertEquals(listOf("session:$cookieB"), effects)
    }

    @Test
    fun truncationNeedsACompletedPassThroughTheMissingRows() {
        assertFalse(SyncPass().recoveredThrough(0L))
        assertFalse(SyncPass(200, false, 1000L).recoveredThrough(1000L))
        assertFalse(SyncPass(200, true, 1000L).recoveredThrough(1001L))
        assertTrue(SyncPass(200, true, 1001L).recoveredThrough(1001L))
    }

    @Test
    fun paginationNeverSkipsMessage51WhenLatestSeqExceedsPageEnd() {
        // Page 1: received 50 messages (seq 1..50), while server latestSeq is 51
        val page1 = SyncCursorPolicy.computePageDecision(
            currentLastSeq = 0L,
            pageMaxSeq = 50L,
            latestSeq = 51L,
            receivedCount = 50,
            pageLimit = 50,
            hasMoreFlag = true
        )
        assertEquals(50L, page1.nextLastSeq)
        assertTrue(page1.shouldContinue)

        // Heuristic fallback when older server omits hasMore flag
        val page1Fallback = SyncCursorPolicy.computePageDecision(
            currentLastSeq = 0L,
            pageMaxSeq = 50L,
            latestSeq = 51L,
            receivedCount = 50,
            pageLimit = 50,
            hasMoreFlag = null
        )
        assertEquals(50L, page1Fallback.nextLastSeq)
        assertTrue(page1Fallback.shouldContinue)

        // A wrong false flag ends this pass but must not acknowledge the unseen seq 51.
        val stopped = SyncCursorPolicy.computePageDecision(
            currentLastSeq = 0L, pageMaxSeq = 50L, latestSeq = 51L,
            receivedCount = 50, pageLimit = 50, hasMoreFlag = false
        )
        assertEquals(50L, stopped.nextLastSeq)
        assertFalse(stopped.shouldContinue)

        // The next sync starts at the saved cursor and can still consume seq 51.
        val page2 = SyncCursorPolicy.computePageDecision(
            currentLastSeq = stopped.nextLastSeq,
            pageMaxSeq = 51L,
            latestSeq = 51L,
            receivedCount = 1,
            pageLimit = 50,
            hasMoreFlag = false
        )
        assertEquals(51L, page2.nextLastSeq)
        assertFalse(page2.shouldContinue)
    }

    @Test
    fun emptyAndDuplicatePagesStopWithoutAdvancingToHigherHead() {
        val empty = SyncCursorPolicy.computePageDecision(
            currentLastSeq = 50L, pageMaxSeq = 51L, latestSeq = 51L,
            receivedCount = 0, pageLimit = 50, hasMoreFlag = true
        )
        assertEquals(50L, empty.nextLastSeq)
        assertFalse(empty.shouldContinue)

        val duplicate = SyncCursorPolicy.computePageDecision(
            currentLastSeq = 50L, pageMaxSeq = 50L, latestSeq = 51L,
            receivedCount = 50, pageLimit = 50, hasMoreFlag = true
        )
        assertEquals(50L, duplicate.nextLastSeq)
        assertFalse(duplicate.shouldContinue)
    }

    @Test
    fun shortPageWithoutFlagStopsAtLastConsumedSeq() {
        val page = SyncCursorPolicy.computePageDecision(
            currentLastSeq = 49L, pageMaxSeq = 50L, latestSeq = 51L,
            receivedCount = 1, pageLimit = 50, hasMoreFlag = null
        )
        assertEquals(50L, page.nextLastSeq)
        assertFalse(page.shouldContinue)
    }

    @Test
    fun boundedPassLeavesNextRowForFollowUpSync() {
        val head = 21L
        var cursor = 0L
        repeat(SyncCursorPolicy.MAX_SYNC_PAGES) {
            val page = SyncCursorPolicy.computePageDecision(cursor, cursor + 1L, head, 1, 1, null)
            assertTrue(page.shouldContinue)
            cursor = page.nextLastSeq
        }
        assertEquals(20L, cursor)

        val followUp = SyncCursorPolicy.computePageDecision(cursor, cursor + 1L, head, 1, 1, null)
        assertEquals(head, followUp.nextLastSeq)
        assertFalse(followUp.shouldContinue)
    }

    @Test
    fun quietHoursSuppressesCatchUpSummaryAlerts() {
        assertTrue(SyncCursorPolicy.shouldSuppressCatchUpAlert(quietActiveFlag = true, quietHoursActiveNow = false))
        assertTrue(SyncCursorPolicy.shouldSuppressCatchUpAlert(quietActiveFlag = false, quietHoursActiveNow = true))
        assertTrue(SyncCursorPolicy.shouldSuppressCatchUpAlert(quietActiveFlag = true, quietHoursActiveNow = true))
        assertFalse(SyncCursorPolicy.shouldSuppressCatchUpAlert(quietActiveFlag = false, quietHoursActiveNow = false))
    }

    @Test
    fun atomicUniqueFileCreationNeverOverwritesExistingFilesEvenWhenSequentialLimitExhausted() {
        val tempDir = Files.createTempDirectory("my-ai-team-storage-test-").toFile()
        try {
            val baseFile = File(tempDir, "report.txt")
            baseFile.writeText("ORIGINAL_BASE")
            for (i in 1..3) {
                File(tempDir, "report_$i.txt").writeText("ORIGINAL_$i")
            }

            // Exhaust sequential attempts (maxSequentialAttempts = 3) -> must still create brand-new UUID-suffixed file
            val (createdFile, outStream) = MediaStoreHelper.createUniqueFileAtomically(
                dir = tempDir,
                fileName = "report.txt",
                maxSequentialAttempts = 3
            )
            outStream.use { it.write("NEW_CONTENT".toByteArray()) }

            assertFalse(createdFile.name == "report.txt")
            assertFalse(createdFile.name in setOf("report_1.txt", "report_2.txt", "report_3.txt"))
            assertTrue(createdFile.name.startsWith("report_"))
            assertTrue(createdFile.name.endsWith(".txt"))
            assertEquals("NEW_CONTENT", createdFile.readText())

            // Verify every pre-existing file remained completely intact
            assertEquals("ORIGINAL_BASE", baseFile.readText())
            for (i in 1..3) {
                assertEquals("ORIGINAL_$i", File(tempDir, "report_$i.txt").readText())
            }
        } finally {
            tempDir.deleteRecursively()
        }
    }
}

class RootSetCookieTest {
    @org.junit.Test
    fun selectsOnlyTheUniqueEligibleHeader(): kotlin.Unit {
        // No live response or application source is supplied or needed.
        fun response(vararg headers: kotlin.String): okhttp3.Response {
            val builder = okhttp3.Response.Builder()
                .request(okhttp3.Request.Builder().url("https://example.org/section/item").build())
                .protocol(okhttp3.Protocol.HTTP_1_1).code(200).message("OK")
            for (header in headers) builder.addHeader("Set-Cookie", header)
            return builder.build()
        }
        val now = 4_102_444_800_000L // 2100-01-01 UTC
        fun pick(vararg headers: kotlin.String): kotlin.String? = MainActivity.AuthOutcome.selectRootSetCookie(response(*headers), "wanted", now)

        val good = "wanted=sample; Secure; Path=/; Max-Age=60; HttpOnly"
        val other = "other=wanted; Path=/"
        val narrow = "wanted=sample; Path=/section"
        org.junit.Assert.assertEquals(good, pick(other, good, "another=x; Path=/"))
        org.junit.Assert.assertNull(pick(other))
        org.junit.Assert.assertNull(pick(other, narrow))
        org.junit.Assert.assertNull(pick("wanted=sample")) // Default path is /section.
        org.junit.Assert.assertNull(pick(good, narrow)) // Duplicate name, even at another path.
        org.junit.Assert.assertNull(pick("wanted=sample; Domain=example.org; Path=/"))
        org.junit.Assert.assertNull(pick("wanted=; Path=/"))
        org.junit.Assert.assertNull(pick("wanted=sample; Path=/; Max-Age=0"))
        org.junit.Assert.assertNull(pick("wanted=sample; Path=/; Expires=Tue, 01 Jan 2030 00:00:00 GMT"))
    }
}
