package com.myaiteam.shell

import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong
import kotlin.random.Random

class BackoffPolicy(
    private val baseDelayMs: Long = 1_000L,
    private val maxDelayMs: Long = 60_000L,
    private val multiplier: Double = 2.0,
    private val jitterRatio: Double = 0.25,
    private val randomProvider: () -> Double = { Random.Default.nextDouble() }
) {
    private var attempt: Int = 0

    @Synchronized
    fun nextDelayMs(): Long {
        val cappedExponent = min(attempt, 16)
        val raw = (baseDelayMs.toDouble() * multiplier.pow(cappedExponent)).roundToLong()
        val clampedBase = min(raw, maxDelayMs)
        val spread = (clampedBase * jitterRatio).roundToLong()
        // Map random [0.0, 1.0) -> [-1.0, +1.0)
        val signedRandom = (randomProvider().coerceIn(0.0, 0.999999999) * 2.0) - 1.0
        val jittered = (clampedBase + (spread * signedRandom)).roundToLong()
        attempt++
        return jittered.coerceIn(baseDelayMs, maxDelayMs)
    }

    @Synchronized
    fun reset() {
        attempt = 0
    }

    @Synchronized
    fun currentAttempt(): Int = attempt
}
