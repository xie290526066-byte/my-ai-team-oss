package com.myaiteam.shell

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebPermissionPolicyTest {

    @Test
    fun grantsAudioOnlyForExactConfiguredOrigin() {
        val cfg = "https://team.example.com"
        val res = WebPermissionPolicy.filterGrantableAudioResources(
            requestOrigin = "https://team.example.com/",
            configuredServerUrl = cfg,
            requestedResources = arrayOf(
                WebPermissionPolicy.RESOURCE_AUDIO_CAPTURE,
                "android.webkit.resource.VIDEO_CAPTURE"
            )
        )
        assertArrayEquals(arrayOf(WebPermissionPolicy.RESOURCE_AUDIO_CAPTURE), res)
    }

    @Test
    fun normalizesDefaultHttpsPort() {
        assertTrue(
            WebPermissionPolicy.isSameOrigin(
                "https://team.example.com:443",
                "https://team.example.com"
            )
        )
        assertFalse(
            WebPermissionPolicy.isSameOrigin(
                "https://team.example.com:8443",
                "https://team.example.com"
            )
        )
    }

    @Test
    fun rejectsForeignOriginOrSchemeDowngrade() {
        val cfg = "https://team.example.com"
        val foreign = WebPermissionPolicy.filterGrantableAudioResources(
            requestOrigin = "https://evil.example.com",
            configuredServerUrl = cfg,
            requestedResources = arrayOf(WebPermissionPolicy.RESOURCE_AUDIO_CAPTURE)
        )
        assertArrayEquals(emptyArray<String>(), foreign)

        val downgraded = WebPermissionPolicy.filterGrantableAudioResources(
            requestOrigin = "http://team.example.com",
            configuredServerUrl = cfg,
            requestedResources = arrayOf(WebPermissionPolicy.RESOURCE_AUDIO_CAPTURE)
        )
        assertArrayEquals(emptyArray<String>(), downgraded)
    }

    @Test
    fun rejectsVideoOnlyOrEmptyResources() {
        val cfg = "https://team.example.com"
        val videoOnly = WebPermissionPolicy.filterGrantableAudioResources(
            requestOrigin = "https://team.example.com",
            configuredServerUrl = cfg,
            requestedResources = arrayOf("android.webkit.resource.VIDEO_CAPTURE")
        )
        assertArrayEquals(emptyArray<String>(), videoOnly)
        assertArrayEquals(
            emptyArray<String>(),
            WebPermissionPolicy.filterGrantableAudioResources(cfg, cfg, emptyArray())
        )
    }

    @Test
    fun rejectsUserInfoInOriginOrConfiguredServerUrl() {
        assertNull(WebPermissionPolicy.extractOrigin("https://user:pass@team.example.com"))
        assertNull(WebPermissionPolicy.extractOrigin("https://@team.example.com"))
        assertFalse(
            WebPermissionPolicy.isSameOrigin(
                "https://user:pass@team.example.com",
                "https://team.example.com"
            )
        )
        assertFalse(
            WebPermissionPolicy.isSameOrigin(
                "https://team.example.com",
                "https://user:pass@team.example.com"
            )
        )
        assertFalse(
            WebPermissionPolicy.isSameOrigin(
                "https://@team.example.com",
                "https://team.example.com"
            )
        )
        assertArrayEquals(
            emptyArray<String>(),
            WebPermissionPolicy.filterGrantableAudioResources(
                requestOrigin = "https://user:pass@team.example.com",
                configuredServerUrl = "https://team.example.com",
                requestedResources = arrayOf(WebPermissionPolicy.RESOURCE_AUDIO_CAPTURE)
            )
        )
    }
}
