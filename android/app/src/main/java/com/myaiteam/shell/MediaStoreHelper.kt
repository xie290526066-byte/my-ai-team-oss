package com.myaiteam.shell

import android.Manifest
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.StandardOpenOption
import java.util.UUID

data class MediaSaveResult(
    val ok: Boolean,
    val displayName: String,
    val uri: Uri? = null,
    val error: String? = null,
    val savedLocation: String? = null
)

/**
 * Saves downloaded media (images/videos) to the system gallery via MediaStore
 * (scoped IS_PENDING on API 29+, WRITE_EXTERNAL_STORAGE + atomic CREATE_NEW + MediaScannerConnection on API 26-28),
 * and generic files to Downloads without ever auto-launching APK/HTML intents or overwriting existing files.
 */
object MediaStoreHelper {

    private const val GALLERY_SUBDIR = "MyAiTeam"
    private const val COPY_BUFFER_SIZE = 16 * 1024

    fun hasLegacyStoragePermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.WRITE_EXTERNAL_STORAGE
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun saveStreamToGallery(
        context: Context,
        inputStream: InputStream,
        fileName: String,
        mimeType: String,
        publish: (() -> Unit) -> Unit = { it() }
    ): MediaSaveResult {
        val safeName = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = null,
            contentDisposition = null,
            mimeType = mimeType,
            explicitName = fileName
        )
        val safeMime = DownloadPolicy.normalizeMimeType(mimeType)
        val isVideo = safeMime.startsWith("video/")
        val isImage = safeMime.startsWith("image/")
        if (!isVideo && !isImage) {
            return saveStreamToDownloads(context, inputStream, safeName, safeMime, publish)
        }

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val collection = if (isVideo) {
                MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            } else {
                MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            }
            val relDir = if (isVideo) {
                "${Environment.DIRECTORY_MOVIES}/$GALLERY_SUBDIR"
            } else {
                "${Environment.DIRECTORY_PICTURES}/$GALLERY_SUBDIR"
            }
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                put(MediaStore.MediaColumns.MIME_TYPE, safeMime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relDir)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val insertedUri = context.contentResolver.insert(collection, values)
                ?: return MediaSaveResult(ok = false, displayName = safeName, error = "无法创建相册媒体记录")

            try {
                context.contentResolver.openOutputStream(insertedUri)?.use { out ->
                    copyStream(inputStream, out)
                } ?: throw IllegalStateException("无法打开相册写入流")

                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                publish {
                    check(context.contentResolver.update(insertedUri, doneValues, null, null) == 1)
                }
                MediaSaveResult(
                    ok = true,
                    displayName = safeName,
                    uri = insertedUri,
                    savedLocation = "系统相册/$GALLERY_SUBDIR"
                )
            } catch (_: Exception) {
                runCatching { context.contentResolver.delete(insertedUri, null, null) }
                MediaSaveResult(ok = false, displayName = safeName, error = "保存相册失败")
            }
        } else {
            if (!hasLegacyStoragePermission(context)) {
                return MediaSaveResult(ok = false, displayName = safeName, error = "缺少存储权限，无法保存到相册")
            }
            @Suppress("DEPRECATION")
            val baseDir = Environment.getExternalStoragePublicDirectory(
                if (isVideo) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES
            )
            val targetDir = File(baseDir, GALLERY_SUBDIR).apply { mkdirs() }
            var createdFile: File? = null
            try {
                val (destFile, outputStream) = createUniqueFileAtomically(targetDir, safeName)
                createdFile = destFile
                outputStream.use { out ->
                    copyStream(inputStream, out)
                }
                MediaSaveResult(
                    ok = true,
                    displayName = destFile.name,
                    uri = Uri.fromFile(destFile),
                    savedLocation = "系统相册/$GALLERY_SUBDIR"
                ).also {
                    publish {
                        MediaScannerConnection.scanFile(
                            context.applicationContext,
                            arrayOf(destFile.absolutePath),
                            arrayOf(safeMime),
                            null
                        )
                    }
                }
            } catch (_: Exception) {
                createdFile?.let { f -> runCatching { f.delete() } }
                MediaSaveResult(ok = false, displayName = safeName, error = "保存相册失败")
            }
        }
    }

    fun saveStreamToDownloads(
        context: Context,
        inputStream: InputStream,
        fileName: String,
        mimeType: String,
        publish: (() -> Unit) -> Unit = { it() }
    ): MediaSaveResult {
        val safeName = DownloadPolicy.sanitizeDownloadFileName(
            rawUrl = null,
            contentDisposition = null,
            mimeType = mimeType,
            explicitName = fileName
        )
        val safeMime = DownloadPolicy.normalizeMimeType(mimeType)

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                put(MediaStore.MediaColumns.MIME_TYPE, safeMime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/$GALLERY_SUBDIR")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val insertedUri = context.contentResolver.insert(collection, values)
                ?: return MediaSaveResult(ok = false, displayName = safeName, error = "无法创建下载记录")
            try {
                context.contentResolver.openOutputStream(insertedUri)?.use { out ->
                    copyStream(inputStream, out)
                } ?: throw IllegalStateException("无法打开下载写入流")
                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                publish {
                    check(context.contentResolver.update(insertedUri, doneValues, null, null) == 1)
                }
                MediaSaveResult(
                    ok = true,
                    displayName = safeName,
                    uri = insertedUri,
                    savedLocation = "Downloads/$GALLERY_SUBDIR"
                )
            } catch (_: Exception) {
                runCatching { context.contentResolver.delete(insertedUri, null, null) }
                MediaSaveResult(ok = false, displayName = safeName, error = "保存下载失败")
            }
        } else {
            val hasPublicWrite = hasLegacyStoragePermission(context)
            val targetDir = if (hasPublicWrite) {
                @Suppress("DEPRECATION")
                File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), GALLERY_SUBDIR)
            } else {
                File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir, GALLERY_SUBDIR)
            }
            val locationLabel = if (hasPublicWrite) "Downloads/$GALLERY_SUBDIR" else "应用专属下载目录/$GALLERY_SUBDIR"
            targetDir.mkdirs()
            var createdFile: File? = null
            try {
                val (destFile, outputStream) = createUniqueFileAtomically(targetDir, safeName)
                createdFile = destFile
                outputStream.use { out ->
                    copyStream(inputStream, out)
                }
                MediaSaveResult(
                    ok = true,
                    displayName = destFile.name,
                    uri = Uri.fromFile(destFile),
                    savedLocation = locationLabel
                ).also {
                    publish {
                        if (hasPublicWrite) {
                            MediaScannerConnection.scanFile(
                                context.applicationContext,
                                arrayOf(destFile.absolutePath),
                                arrayOf(safeMime),
                                null
                            )
                        }
                    }
                }
            } catch (_: Exception) {
                createdFile?.let { f -> runCatching { f.delete() } }
                MediaSaveResult(ok = false, displayName = safeName, error = "保存下载失败")
            }
        }
    }

    private fun copyStream(input: InputStream, output: OutputStream) {
        val buf = ByteArray(COPY_BUFFER_SIZE)
        while (true) {
            val read = input.read(buf)
            if (read == -1) break
            output.write(buf, 0, read)
        }
        output.flush()
    }

    /**
     * Atomically creates a brand-new file using CREATE_NEW (O_CREAT | O_EXCL).
     * Never overwrites or returns an existing file; throws IOException if unique creation fails.
     */
    internal fun createUniqueFileAtomically(
        dir: File,
        fileName: String,
        maxSequentialAttempts: Int = 999
    ): Pair<File, OutputStream> {
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory) {
            throw IOException("无法创建目标目录")
        }
        val dotIdx = fileName.lastIndexOf('.')
        val stem = if (dotIdx > 0) fileName.substring(0, dotIdx) else fileName
        val ext = if (dotIdx > 0) fileName.substring(dotIdx) else ""

        fun tryCreate(candidate: File): Pair<File, OutputStream>? {
            return try {
                val os = Files.newOutputStream(
                    candidate.toPath(),
                    StandardOpenOption.CREATE_NEW,
                    StandardOpenOption.WRITE
                )
                candidate to os
            } catch (_: FileAlreadyExistsException) {
                null
            }
        }

        tryCreate(File(dir, fileName))?.let { return it }
        for (seq in 1..maxSequentialAttempts) {
            tryCreate(File(dir, "${stem}_$seq$ext"))?.let { return it }
        }
        for (attempt in 1..8) {
            val suffix = UUID.randomUUID().toString().replace("-", "").take(8)
            tryCreate(File(dir, "${stem}_$suffix$ext"))?.let { return it }
        }
        throw IOException("目标目录存在过多同名文件，无法原子创建新文件")
    }
}
