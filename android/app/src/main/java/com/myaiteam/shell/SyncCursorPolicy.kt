package com.myaiteam.shell

internal data class SyncPass(val httpCode: Int = 0, val finished: Boolean = false, val consumed: Long = 0L) {
    fun recoveredThrough(target: Long): Boolean = httpCode in 200..299 && finished && consumed >= target
}

internal data class SyncPageDecision(
    val nextLastSeq: Long,
    val shouldContinue: Boolean
)

/**
 * Pure-JVM pagination & quiet-hours policy for PushForegroundService delta sync and catch-up.
 */
internal object SyncCursorPolicy {

    const val MAX_SYNC_PAGES = 20

    fun computePageDecision(
        currentLastSeq: Long,
        pageMaxSeq: Long,
        latestSeq: Long,
        receivedCount: Int,
        pageLimit: Int,
        hasMoreFlag: Boolean?
    ): SyncPageDecision {
        if (receivedCount <= 0) {
            return SyncPageDecision(
                nextLastSeq = currentLastSeq,
                shouldContinue = false
            )
        }
        val advancedSeq = maxOf(currentLastSeq, pageMaxSeq)
        if (advancedSeq <= currentLastSeq) {
            return SyncPageDecision(
                nextLastSeq = currentLastSeq,
                shouldContinue = false
            )
        }
        val moreByFlag = hasMoreFlag == true
        val moreByHeuristic = hasMoreFlag == null &&
            pageLimit > 0 &&
            receivedCount >= pageLimit &&
            advancedSeq < latestSeq
        val shouldContinue = moreByFlag || moreByHeuristic
        return SyncPageDecision(nextLastSeq = advancedSeq, shouldContinue = shouldContinue)
    }

    fun shouldSuppressCatchUpAlert(
        quietActiveFlag: Boolean,
        quietHoursActiveNow: Boolean
    ): Boolean = quietActiveFlag || quietHoursActiveNow
}
