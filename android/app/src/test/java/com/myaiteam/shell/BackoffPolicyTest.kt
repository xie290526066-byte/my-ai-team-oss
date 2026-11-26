package com.myaiteam.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BackoffPolicyTest {

    @Test
    fun growsExponentiallyAndCapsAtMaxDelay() {
        val policy = BackoffPolicy(
            baseDelayMs = 1_000L,
            maxDelayMs = 16_000L,
            jitterRatio = 0.0,
            randomProvider = { 0.5 }
        )
        assertEquals(1_000L, policy.nextDelayMs())
        assertEquals(2_000L, policy.nextDelayMs())
        assertEquals(4_000L, policy.nextDelayMs())
        assertEquals(8_000L, policy.nextDelayMs())
        assertEquals(16_000L, policy.nextDelayMs())
        assertEquals(16_000L, policy.nextDelayMs())
        policy.reset()
        assertEquals(1_000L, policy.nextDelayMs())
    }

    @Test
    fun appliesBoundedJitterWithinClampedRange() {
        val minJitter = BackoffPolicy(
            baseDelayMs = 1_000L,
            maxDelayMs = 10_000L,
            jitterRatio = 0.25,
            randomProvider = { 0.0 }
        )
        minJitter.nextDelayMs() // attempt 0 -> clamped at baseDelayMs
        val second = minJitter.nextDelayMs() // 2000 - 500 = 1500
        assertTrue(second in 1_000L..10_000L)
        assertEquals(1_500L, second)
    }
}
