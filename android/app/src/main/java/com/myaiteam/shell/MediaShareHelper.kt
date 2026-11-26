package com.myaiteam.shell

import android.app.Activity
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File
import java.util.UUID

/**
 * Stages media strictly inside cacheDir/shared_media with canonical path containment
 * and launches Android system share sheet via FileProvider (exported="false").
 */
object MediaShareHelper {

    private const val SHARE_SUBDIR = "shared_media"
    private const val STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000L

    fun getShareDir(context: Context): File {
        return File(context.cacheDir, SHARE_SUBDIR).apply { mkdirs() }
    }

    fun prepareShareTarget(context: Context, fileName: String, mimeType: String?): File {
        val shareDir = getShareDir(context)
        pruneStaleCacheFiles(shareDir)
        val safeName = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = null,
            contentDisposition = null,
            mimeType = mimeType,
            explicitName = fileName
        )
        val nonceDir = File(shareDir, UUID.randomUUID().toString().replace("-", "").take(16)).apply { mkdirs() }
        val target = File(nonceDir, safeName)
        val baseCanonical = shareDir.canonicalPath
        val targetCanonical = target.canonicalPath
        require(targetCanonical.startsWith(baseCanonical + File.separator)) {
            "Unsafe share target path outside shared_media"
        }
        return target
    }

    fun launchSystemShare(
        context: Context,
        target: File,
        mimeType: String?,
        chooserTitle: String? = null
    ) {
        prepareSystemShare(context, target, mimeType, chooserTitle).invoke()
    }

    internal fun prepareSystemShare(
        context: Context,
        target: File,
        mimeType: String?,
        chooserTitle: String? = null
    ): () -> Unit {
        val shareDir = getShareDir(context)
        val baseCanonical = shareDir.canonicalPath
        val targetCanonical = target.canonicalPath
        require(targetCanonical.startsWith(baseCanonical + File.separator)) {
            "Share file escaped dedicated cache directory"
        }
        require(target.exists() && target.isFile && target.length() > 0L) {
            "Share file missing or empty"
        }

        val contentUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            target
        )
        val safeMime = DownloadPolicy.normalizeMimeType(mimeType)
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = safeMime
            putExtra(Intent.EXTRA_STREAM, contentUri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val title = chooserTitle ?: context.getString(R.string.share_media_chooser_title)
        val chooser = Intent.createChooser(shareIntent, title).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (context !is Activity) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return { context.startActivity(chooser) }
    }

    private fun pruneStaleCacheFiles(shareDir: File) {
        val cutoff = System.currentTimeMillis() - STALE_MAX_AGE_MS
        val children = shareDir.listFiles() ?: return
        for (child in children) {
            if (child.lastModified() in 1L until cutoff) {
                if (child.isDirectory) {
                    runCatching { child.deleteRecursively() }
                } else if (child.isFile) {
                    runCatching { child.delete() }
                }
            }
        }
    }
}
