package com.myaiteam.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UrlValidatorTest {

    @Test
    fun malformedUriHasAStableError() {
        for (input in listOf("https://localhost/bad path", "https://localhost/%xx")) {
            val result = UrlValidator.validateAndNormalize(input)
            assertFalse(result.valid)
            assertEquals("URL 格式无效", result.error)
        }
    }

    @Test
    fun acceptsHttpsRemoteAndNormalizesTrailingSlash() {
        val res = UrlValidator.validateAndNormalize("https://Team.Example.COM:8443/")
        assertTrue(res.valid)
        assertEquals("https://team.example.com:8443", res.normalizedUrl)
    }

    @Test
    fun rejectsCleartextRemoteEvenWhenLocalDebugEnabled() {
        val docIpRes = UrlValidator.validateAndNormalize(
            "http://198.51.100.42:18980",
            allowLocalHttpDebug = true
        )
        assertFalse(docIpRes.valid)

        val remoteHostRes = UrlValidator.validateAndNormalize(
            "http://remote.example.com:18980",
            allowLocalHttpDebug = true
        )
        assertFalse(remoteHostRes.valid)
    }

    @Test
    fun rejectsLocalhostHttpWhenDebugDisabledAndAllowsWhenEnabled() {
        val blocked = UrlValidator.validateAndNormalize(
            "http://127.0.0.1:18980/",
            allowLocalHttpDebug = false
        )
        assertFalse(blocked.valid)

        val allowed = UrlValidator.validateAndNormalize(
            "http://127.0.0.1:18980/",
            allowLocalHttpDebug = true
        )
        assertTrue(allowed.valid)
        assertEquals("http://127.0.0.1:18980", allowed.normalizedUrl)

        val allowedLocalhost = UrlValidator.validateAndNormalize(
            "http://localhost:18980/",
            allowLocalHttpDebug = true
        )
        assertTrue(allowedLocalhost.valid)
        assertEquals("http://localhost:18980", allowedLocalhost.normalizedUrl)

        val blockedIpv6 = UrlValidator.validateAndNormalize(
            "http://[::1]:18980/",
            allowLocalHttpDebug = true
        )
        assertFalse(blockedIpv6.valid)
    }

    @Test
    fun explicitPortsMustBeDecimalAndInRange() {
        for (port in listOf("", "0", "65536", "999999999999", "-1", "+80", "abc")) {
            assertFalse("port '$port'", UrlValidator.validateAndNormalize("https://example.com:$port/").valid)
        }
        for (authority in listOf("fixture.invalid", "fixture.invalid:1", "fixture.invalid:65535", "[2001:db8::1]", "[2001:db8::1]:443")) {
            assertTrue(authority, UrlValidator.validateAndNormalize("https://$authority/path/").valid)
        }
        assertFalse(UrlValidator.validateAndNormalize("https://[::1]:/").valid)
    }

    @Test
    fun rejectsQueryTokenAndUserInfo() {
        val withQuery = UrlValidator.validateAndNormalize("https://chat.example.com/?token=secret")
        assertFalse(withQuery.valid)

        val withUser = UrlValidator.validateAndNormalize("https://user:pass@chat.example.com")
        assertFalse(withUser.valid)
    }
}
