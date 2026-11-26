package com.myaiteam.shell

import com.myaiteam.shell.MediaDownloadJobService.DownloadGenerationFence
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DownloadGenerationFenceTest {
    @get:Rule val temp = TemporaryFolder()

    private class Binding {
        var generation = "pairing-a"
        var cookieMatches = true
        var cancelled = false
        var insidePairingFence = false
        var onSessionLookup: () -> Unit = {}

        val fence = DownloadGenerationFence(
            generation,
            withCurrent = { expected, effect ->
                if (expected != generation) false else {
                    insidePairingFence = true
                    try {
                        effect()
                        true
                    } finally {
                        insidePairingFence = false
                    }
                }
            },
            sessionValid = {
                assertFalse("Session lookup held the pairing lock", insidePairingFence)
                onSessionLookup()
                cookieMatches && !cancelled
            },
            cancel = {
                assertFalse("Cancellation held the pairing lock", insidePairingFence)
                cancelled = true
            }
        )
    }

    private fun expectRejection(effect: () -> Unit) {
        try {
            effect()
            fail("Expected the stale download to be rejected")
        } catch (_: IOException) {
            // Fence rejection, not an assertion failure.
        }
    }

    @Test fun staleReadsDoNotTouchTheBody() {
        for (bulk in listOf(false, true)) {
            val binding = Binding()
            val input = binding.fence.guard(object : InputStream() {
                override fun read(): Int = error("Stale read reached the body")
            })
            if (bulk) binding.cookieMatches = false else binding.generation = "pairing-b"
            expectRejection { if (bulk) input.read(ByteArray(1)) else input.read() }
            assertTrue(binding.cancelled)
        }
    }

    @Test fun changeDuringUnlockedReadRejectsBothDataAndEof() {
        for (bulk in listOf(false, true)) {
            for (answer in listOf(1, -1)) {
                val binding = Binding()
                val input = binding.fence.guard(object : InputStream() {
                    override fun read(): Int {
                        assertFalse(binding.insidePairingFence)
                        if (bulk) binding.generation = "pairing-b" else binding.cookieMatches = false
                        return answer
                    }
                })
                expectRejection { if (bulk) input.read(ByteArray(1)) else input.read() }
                assertTrue(binding.cancelled)
            }
        }
    }

    @Test fun eofDoesNotAuthorizeLaterPublication() {
        val binding = Binding()
        val input = binding.fence.guard(ByteArrayInputStream(byteArrayOf(7)))
        assertEquals(7, input.read())
        assertEquals(-1, input.read(ByteArray(1)))
        binding.generation = "pairing-b"
        var pending = true
        expectRejection { binding.fence.publish { pending = false } }
        assertTrue(pending)
        assertTrue(binding.cancelled)
    }

    @Test fun currentPublicationSucceedsButStaleSuccessIsSuppressed() {
        val binding = Binding()
        var published = false
        binding.fence.publish {
            assertTrue(binding.insidePairingFence)
            published = true
        }
        assertFalse(binding.cancelled)
        binding.cookieMatches = false
        var reported = false
        expectRejection { binding.fence.publish { reported = true } }
        assertTrue(published)
        assertFalse(reported)
        assertTrue(binding.cancelled)
    }

    @Test fun committedSaveStatusRechecksAtNotificationAndAtQueuedToast() {
        val binding = Binding()
        var notifications = 0
        var toasts = 0
        val queue = mutableListOf<() -> Unit>()
        fun reportSaved() = binding.fence.reportStatus(
            notify = { assertTrue(binding.insidePairingFence); notifications++ },
            post = { assertFalse(binding.insidePairingFence); queue.add(it) },
            toast = { assertTrue(binding.insidePairingFence); toasts++ }
        )

        reportSaved()
        queue.removeAt(0).invoke()
        assertEquals(1, notifications)
        assertEquals(1, toasts)

        reportSaved()
        binding.generation = "pairing-b"
        queue.removeAt(0).invoke()
        reportSaved()
        assertEquals(2, notifications)
        assertEquals(1, toasts)
        assertTrue(queue.isEmpty())
        assertFalse(binding.cancelled)
    }

    @Test fun queuedShareRechecksBindingAndDiscardsOnlyUncommittedTarget() {
        for (changePairing in listOf(false, true)) {
            val binding = Binding()
            var launches = 0
            var readyReports = 0
            val launch: () -> Unit = { assertTrue(binding.insidePairingFence); launches++ }
            fun queuedLaunch(target: File): () -> Unit = {
                binding.fence.completeStagedShare(
                    target,
                    prepare = { assertFalse(binding.insidePairingFence); launch },
                    ready = { assertTrue(binding.insidePairingFence); readyReports++ },
                    failed = { fail("Obsolete or successful share reported failure") }
                )
            }

            val committed = temp.newFile().apply { writeText("fixture") }
            queuedLaunch(committed).invoke()
            val staged = temp.newFile().apply { writeText("fixture") }
            val runOnMain = queuedLaunch(staged)
            if (changePairing) binding.generation = "pairing-b" else binding.cookieMatches = false
            runOnMain()
            assertEquals(1, readyReports)
            assertEquals(1, launches)
            assertTrue(binding.cancelled)
            assertFalse(staged.exists())
            assertTrue(committed.isFile)
        }
    }

    @Test fun changeDuringChooserPreparationRejectsFinalLaunch() {
        val binding = Binding()
        val staged = temp.newFile().apply { writeText("fixture") }
        val launch: () -> Unit = { fail("Stale chooser launched") }
        binding.fence.completeStagedShare(
            staged,
            prepare = {
                assertFalse(binding.insidePairingFence)
                binding.cookieMatches = false
                launch
            },
            ready = { fail("Stale share reported ready") },
            failed = { fail("Stale share reported failure") }
        )
        assertTrue(binding.cancelled)
        assertFalse(staged.exists())
    }

    @Test fun rePairAfterChooserLaunchDropsOnlyTheStatus() {
        val binding = Binding()
        val target = temp.newFile().apply { writeText("fixture") }
        var launches = 0
        val launch: () -> Unit = {
            assertTrue(binding.insidePairingFence)
            launches++
            binding.onSessionLookup = { binding.generation = "pairing-b" }
        }
        binding.fence.completeStagedShare(
            target,
            prepare = { assertFalse(binding.insidePairingFence); launch },
            ready = { fail("Obsolete share reported ready") },
            failed = { fail("Launched share reported failure") }
        )
        assertEquals(1, launches)
        assertFalse(binding.cancelled)
        assertEquals("fixture", target.readText())
    }

    @Test fun currentChooserFailureDiscardsStagedFileAndReportsFailure() {
        val binding = Binding()
        val staged = temp.newFile().apply { writeText("fixture") }
        var failures = 0
        val launch: () -> Unit = {
            assertTrue(binding.insidePairingFence)
            throw IllegalStateException("Chooser unavailable")
        }
        binding.fence.completeStagedShare(
            staged,
            prepare = { assertFalse(binding.insidePairingFence); launch },
            ready = { fail("Failed share reported ready") },
            failed = { assertTrue(binding.insidePairingFence); failures++ }
        )
        assertEquals(1, failures)
        assertFalse(staged.exists())
        assertFalse(binding.cancelled)
    }
}
