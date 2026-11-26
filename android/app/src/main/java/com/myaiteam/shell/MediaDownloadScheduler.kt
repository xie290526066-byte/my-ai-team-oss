package com.myaiteam.shell

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.Bundle
import java.util.concurrent.atomic.AtomicInteger

enum class MediaDownloadMode(val wireName: String) {
    DOWNLOAD("download"),
    SAVE_GALLERY("save_gallery"),
    SHARE_MEDIA("share_media");

    companion object {
        fun fromWireName(raw: String?): MediaDownloadMode {
            return entries.firstOrNull { it.wireName == raw } ?: DOWNLOAD
        }
    }
}

internal fun dispatchBoundDownload(
    boundGeneration: String,
    snapshotGeneration: String,
    withCurrent: (String, () -> Unit) -> Boolean,
    dispatch: () -> Unit
): Boolean = boundGeneration.isNotBlank() && boundGeneration == snapshotGeneration &&
    withCurrent(boundGeneration, dispatch)

/**
 * Schedules authenticated native media/document downloads via JobScheduler.
 * On Android 14+ (API 34+), uses User-Initiated Data Transfer Jobs (setUserInitiated(true) +
 * setEstimatedNetworkBytes); on API 26-33, schedules a standard network JobInfo.
 * Never persists accessToken or cookies in job extras (credentials are read at runtime).
 */
object MediaDownloadScheduler {

    private const val JOB_ID_BASE = 4100
    private val nextJobId = AtomicInteger(JOB_ID_BASE)

    fun enqueue(
        context: Context,
        url: String,
        fileName: String,
        mimeType: String,
        estimatedBytes: Long,
        mode: MediaDownloadMode,
        pairingGeneration: String,
        isGuestSession: Boolean = false,
        sessionFingerprint: String = ""
    ): Boolean {
        val appCtx = context.applicationContext
        val jobId = nextJobId.updateAndGet { cur ->
            if (cur >= JOB_ID_BASE + 900) JOB_ID_BASE else cur + 1
        }
        val extras = Bundle().apply {
            putString(MediaDownloadJobService.EXTRA_URL, url)
            putString(MediaDownloadJobService.EXTRA_FILE_NAME, fileName)
            putString(MediaDownloadJobService.EXTRA_MIME_TYPE, mimeType)
            putString(MediaDownloadJobService.EXTRA_MODE, mode.wireName)
            putString(MediaDownloadJobService.EXTRA_PAIRING_GENERATION, pairingGeneration)
            putLong(MediaDownloadJobService.EXTRA_ESTIMATED_BYTES, estimatedBytes)
            putBoolean(MediaDownloadJobService.EXTRA_IS_GUEST_SESSION, isGuestSession)
            putString(MediaDownloadJobService.EXTRA_SESSION_FINGERPRINT, sessionFingerprint)
        }

        val scheduler = appCtx.getSystemService(JobScheduler::class.java)
        if (scheduler != null) {
            val builder = JobInfo.Builder(
                jobId,
                ComponentName(appCtx, MediaDownloadJobService::class.java)
            )
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setTransientExtras(extras)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val estDown = estimatedBytes.coerceAtLeast(64L * 1024L)
                builder.setUserInitiated(true)
                builder.setEstimatedNetworkBytes(estDown, 0L)
            }

            val result = runCatching { scheduler.schedule(builder.build()) }.getOrDefault(JobScheduler.RESULT_FAILURE)
            if (result == JobScheduler.RESULT_SUCCESS) {
                return true
            }
        }

        // Clean fallback for OEM/background throttling when foregrounded
        MediaDownloadJobService.executeImmediateFallback(
            context = appCtx,
            url = url,
            fileName = fileName,
            mimeType = mimeType,
            mode = mode,
            pairingGeneration = pairingGeneration,
            isGuestSession = isGuestSession,
            sessionFingerprint = sessionFingerprint
        )
        return true
    }
}
