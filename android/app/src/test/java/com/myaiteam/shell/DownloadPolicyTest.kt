package com.myaiteam.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadPolicyTest {

    @Test
    fun ownerDownloadDispatchRequiresTheBoundPairAtPreparationAndIssue() {
        var current = "pair-a"
        var requests = 0
        fun issue(bound: String, snapshot: String) = dispatchBoundDownload(
            bound, snapshot,
            withCurrent = { generation, effect ->
                if (generation != current) false else {
                    effect()
                    true
                }
            },
            dispatch = { requests++ }
        )

        assertTrue(issue("pair-a", current))
        assertEquals(1, requests)
        current = "pair-b"
        assertFalse(issue("pair-a", current)) // Job was queued under the old pair.
        assertFalse(issue("pair-a", "pair-a")) // Pair changed after the execution snapshot.
        assertFalse(issue("pair-b", "pair-a")) // Request settings do not belong to the bound pair.
        current = ""
        assertFalse(issue("", current)) // Legacy job with no binding.
        assertEquals(1, requests)
    }

    @Test
    fun extractOrigin_normalizesSchemeHostAndDefaultPorts() {
        assertEquals(
            "https://team.example.com",
            WebPermissionPolicy.extractOrigin("https://Team.Example.com:443/room/main")
        )
        assertEquals(
            "https://team.example.com:8443",
            WebPermissionPolicy.extractOrigin("https://team.example.com:8443/api/artifacts/1")
        )
        assertEquals(
            "http://127.0.0.1:18980",
            WebPermissionPolicy.extractOrigin("http://127.0.0.1:18980/")
        )
        assertEquals(
            "http://localhost",
            WebPermissionPolicy.extractOrigin("http://localhost:80/test")
        )
        assertNull(WebPermissionPolicy.extractOrigin("ftp://team.example.com"))
        assertNull(WebPermissionPolicy.extractOrigin("javascript:alert(1)"))
        assertNull(WebPermissionPolicy.extractOrigin(""))
    }

    @Test
    fun validateDownloadUrl_enforcesSameOriginAndBlocksDangerousSchemes() {
        val cfg = "https://team.example.com"

        val ok = DownloadPolicy.validateDownloadUrl(
            "https://team.example.com/api/artifacts/11111111-1111-4111-8111-111111111111?download=1",
            cfg
        )
        assertTrue(ok.valid)

        assertFalse(DownloadPolicy.validateDownloadUrl("javascript:alert(1)", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("file:///etc/passwd", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("data:text/html,<script>", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("blob:https://team.example.com/abc", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("content://media/external/images/1", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("https://evil.example.org/api/artifacts/1", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("http://team.example.com/api/artifacts/1", cfg).valid)
        assertFalse(DownloadPolicy.validateDownloadUrl("https://user:pass@team.example.com/api/artifacts/1", cfg).valid)
    }

    @Test
    fun resolveAndValidateDownloadUrl_handlesRelativePathsSafely() {
        val cfg = "https://team.example.com:8443"
        val resolved = DownloadPolicy.resolveAndValidateDownloadUrl("/api/artifacts/abc-123", cfg)
        assertTrue(resolved.valid)
        assertEquals("https://team.example.com:8443/api/artifacts/abc-123", resolved.normalizedUrl)

        assertFalse(DownloadPolicy.resolveAndValidateDownloadUrl("//evil.example.org/payload", cfg).valid)
        assertFalse(DownloadPolicy.resolveAndValidateDownloadUrl("javascript:void(0)", cfg).valid)
    }

    @Test
    fun sanitizeDownloadFileName_stripsTraversalSeparatorsControlCharsAndAddsMimeExt() {
        assertEquals(
            "测试 1.mp4",
            DownloadPolicy.sanitizeDownloadFileName(
                rawUrl = "https://team.example.com/api/artifacts/123",
                contentDisposition = "attachment; filename=\"fallback.bin\"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%201.mp4",
                mimeType = "video/mp4"
            )
        )

        val traversal = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = "https://team.example.com/api/artifacts/123",
            contentDisposition = "attachment; filename=\"../../etc/passwd\u0000.txt\"",
            mimeType = "text/plain"
        )
        assertFalse(traversal.contains(".."))
        assertFalse(traversal.contains("/"))
        assertFalse(traversal.contains("\\"))
        assertFalse(traversal.contains("\u0000"))
        assertTrue(traversal.endsWith(".txt"))

        val winPath = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = "https://team.example.com/api/artifacts/123",
            contentDisposition = "attachment; filename=\"C:\\Windows\\System32\\clip\"",
            mimeType = "video/mp4"
        )
        assertFalse(winPath.contains(":"))
        assertFalse(winPath.contains("\\"))
        assertTrue(winPath.endsWith(".mp4"))

        val longName = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = "https://team.example.com/api/artifacts/" + "a".repeat(200),
            contentDisposition = null,
            mimeType = "image/png"
        )
        assertTrue(longName.length <= DownloadPolicy.MAX_FILENAME_LENGTH)
        assertTrue(longName.endsWith(".png"))
    }

    @Test
    fun inboundImageMimeAndGalleryHelpers_behaveDeterministically() {
        assertTrue(DownloadPolicy.isAllowedInboundImageMime("image/png"))
        assertTrue(DownloadPolicy.isAllowedInboundImageMime("image/jpeg; charset=binary"))
        assertTrue(DownloadPolicy.isAllowedInboundImageMime("image/heic"))
        assertFalse(DownloadPolicy.isAllowedInboundImageMime("image/svg+xml"))
        assertFalse(DownloadPolicy.isAllowedInboundImageMime("application/vnd.android.package-archive"))

        assertTrue(DownloadPolicy.isMediaGallerySaveable("video/mp4", "video"))
        assertTrue(DownloadPolicy.isMediaGallerySaveable("application/octet-stream", "image"))
        assertFalse(DownloadPolicy.isMediaGallerySaveable("application/pdf", "doc"))
    }
}
