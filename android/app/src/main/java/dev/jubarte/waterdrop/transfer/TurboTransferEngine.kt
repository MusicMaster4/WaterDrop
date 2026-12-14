package dev.jubarte.waterdrop.transfer

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.ShelfFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.Deflater
import java.util.zip.GZIPOutputStream
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

data class TransferProgressEvent(
    val loadedBytes: Long,
    val totalBytes: Long,
    val speedBps: Double,
    val etaSeconds: Long,
    val parallelCount: Int,
    val compressed: Boolean,
)

data class DownloadResult(
    val savedUri: String,
    val compressed: Boolean,
    val parallelCount: Int,
)

data class UploadResult(
    val deleted: Boolean = false,
    val compressed: Boolean = false,
    val parallelCount: Int = 1,
)

/**
 * Native multi-socket streaming transfer engine.
 *
 * Advantages over mobile browsers:
 *  - Unlimited file size: writes parallel download chunks directly to disk via
 *    positioned `FileChannel.write(buf, pos)` (0 RAM buffering ceiling).
 *  - Up to 16 independent HTTP/1.1 TCP sockets directly over WireGuard
 *    (`http://<tailnet-ip>:41737`) with tuned 2 MB socket buffers and no
 *    browser 6-connection limit or Tailscale Serve reverse-proxy bottleneck.
 *  - Adaptive chunk sizing (256 KB on slow links up to 8 MB on fast LAN) with
 *    tail splitting so all sockets finish together, plus fast level-1 gzip
 *    probed in <1ms for compressible files.
 *  - Zero-copy parallel reads directly from Android `ContentResolver`
 *    `FileChannel` on uploads, per-chunk retries, endpoint failover, and
 *    server-assisted chunk resume.
 */
class TurboTransferEngine(
    private val bulkClient: OkHttpClient = TransferHttpClient.bulkClient,
) {

    companion object {
        const val MIN_CHUNK_BYTES = 256L * 1024L
        const val INITIAL_SMALL_CHUNK_BYTES = 512L * 1024L
        const val INITIAL_LARGE_CHUNK_BYTES = 1024L * 1024L
        const val MAX_CHUNK_BYTES = 8L * 1024L * 1024L
        const val PARALLEL_MIN_BYTES = 512L * 1024L
        const val COMPRESS_MIN_BYTES = 32L * 1024L
        const val COMPRESS_PROBE_BYTES = 64 * 1024
        const val INITIAL_WORKERS = 6
        const val MAX_WORKERS = 16
        const val STREAM_BUFFER_BYTES = 64 * 1024
        private val RETRY_DELAYS_MS = longArrayOf(200L, 500L, 1200L, 2500L, 4000L)
        private const val PROGRESS_THROTTLE_MS = 65L

        private val INCOMPRESSIBLE_EXT = Regex(
            """\.(?:jpe?g|png|gif|webp|avif|heic|heif|jxl|mp4|m4v|mov|mkv|webm|avi|flv|3gp|m2ts|mp3|aac|m4a|ogg|opus|flac|wma|zip|rar|7z|gz|tgz|bz2|xz|zst|lz4|br|apk|ipa|jar|war|docx|xlsx|pptx|odt|ods|odp|epub|woff2?|deb|rpm|cab|dmg|pkg)$""",
            RegexOption.IGNORE_CASE,
        )

        fun isLikelyIncompressible(name: String, mimeType: String): Boolean {
            if (INCOMPRESSIBLE_EXT.containsMatchIn(name)) return true
            val mime = mimeType.lowercase()
            if (mime.startsWith("video/")) return true
            if (mime.startsWith("image/") &&
                !Regex("svg|bmp|tiff|x-icon|vnd\\.microsoft\\.icon|x-portable").containsMatchIn(mime)
            ) return true
            if (mime.startsWith("audio/") &&
                !Regex("wav|wave|aiff|pcm|basic").containsMatchIn(mime)
            ) return true
            return false
        }

        private fun roundToStep(value: Long, step: Long): Long =
            max(step, ((value.toDouble() / step.toDouble()).roundToLong()) * step)

        fun computeAdaptiveChunkSize(
            remaining: Long,
            totalSize: Long,
            allocatedCount: Int,
            activeWorkers: Int,
            speedBps: Double,
            isParallel: Boolean,
        ): Long {
            if (!isParallel) return remaining
            val initialChunk = if (totalSize <= 12L * 1024L * 1024L) {
                INITIAL_SMALL_CHUNK_BYTES
            } else {
                INITIAL_LARGE_CHUNK_BYTES
            }
            if (allocatedCount < activeWorkers || speedBps <= 0.0) {
                val evenInitial = max(
                    MIN_CHUNK_BYTES,
                    roundToStep(ceil(totalSize.toDouble() / max(2, activeWorkers * 2)).toLong(), 64L * 1024L),
                )
                return min(remaining, min(initialChunk, evenInitial))
            }
            val perWorkerBps = speedBps / max(1, activeWorkers)
            var target = roundToStep((perWorkerBps * 1.1).toLong(), MIN_CHUNK_BYTES)
            target = target.coerceIn(MIN_CHUNK_BYTES, MAX_CHUNK_BYTES)
            if (remaining <= target * activeWorkers) {
                val split = roundToStep(ceil(remaining.toDouble() / max(1, activeWorkers)).toLong(), 64L * 1024L)
                target = min(target, max(MIN_CHUNK_BYTES, split))
            }
            return min(remaining, target)
        }

        private fun gzipFastBytes(input: ByteArray, length: Int = input.size): ByteArray {
            val out = ByteArrayOutputStream(min(length, 64 * 1024))
            object : GZIPOutputStream(out, 32 * 1024) {
                init {
                    def.setLevel(Deflater.BEST_SPEED)
                }
            }.use { gz ->
                gz.write(input, 0, length)
            }
            return out.toByteArray()
        }
    }

    /**
     * Streams a file from the PC directly to `targetFile` on disk using up to
     * 16 parallel HTTP/1.1 connections (zero RAM cap, arbitrary multi-GB size).
     */
    suspend fun downloadToFile(
        file: ShelfFile,
        endpoints: List<String>,
        targetFile: File,
        onProgress: (TransferProgressEvent) -> Unit,
    ): Pair<Boolean, Int> = withContext(Dispatchers.IO) {
        require(endpoints.isNotEmpty()) { "No server endpoints available" }
        targetFile.parentFile?.mkdirs()

        if (file.isFolder) {
            downloadFolderZipToFile(file, endpoints, targetFile, onProgress)
            return@withContext Pair(false, 1)
        }

        val size = file.size
        if (size <= 0L) {
            targetFile.writeBytes(ByteArray(0))
            onProgress(TransferProgressEvent(0L, 0L, 0.0, 0L, 1, false))
            return@withContext Pair(false, 1)
        }

        val isParallel = size >= PARALLEL_MIN_BYTES
        val maxWorkers = when {
            !isParallel -> 1
            size < 4L * 1024L * 1024L -> 6
            size < 16L * 1024L * 1024L -> 12
            else -> MAX_WORKERS
        }
        val initialWorkers = min(maxWorkers, INITIAL_WORKERS)

        val healthyEndpoints = java.util.concurrent.CopyOnWriteArrayList(endpoints)
        val speedTracker = SpeedTracker()
        val downloadedBytes = AtomicLong(0L)
        val compressedFlag = AtomicBoolean(false)
        val useChunkEndpoint = AtomicBoolean(true)
        val activeWorkers = AtomicInteger(initialWorkers)
        val lastEmitAt = AtomicLong(0L)

        val cursorLock = Any()
        var cursor = 0L
        var allocatedSeq = 0

        fun emit(force: Boolean = false) {
            val now = System.currentTimeMillis()
            if (!force) {
                val prev = lastEmitAt.get()
                if (now - prev < PROGRESS_THROTTLE_MS) return
                if (!lastEmitAt.compareAndSet(prev, now)) return
            } else {
                lastEmitAt.set(now)
            }
            val loaded = downloadedBytes.get().coerceAtMost(size)
            val speed = speedTracker.update(loaded, now)
            onProgress(
                TransferProgressEvent(
                    loadedBytes = loaded,
                    totalBytes = size,
                    speedBps = speed,
                    etaSeconds = speedTracker.getEtaSeconds(loaded, size),
                    parallelCount = activeWorkers.get(),
                    compressed = compressedFlag.get(),
                )
            )
        }

        data class ChunkTask(val seq: Int, val start: Long, val length: Long)

        fun nextTask(): ChunkTask? = synchronized(cursorLock) {
            if (cursor >= size) return null
            val remaining = size - cursor
            val len = computeAdaptiveChunkSize(
                remaining = remaining,
                totalSize = size,
                allocatedCount = allocatedSeq,
                activeWorkers = activeWorkers.get(),
                speedBps = speedTracker.getSpeed(),
                isParallel = isParallel,
            )
            val task = ChunkTask(seq = allocatedSeq++, start = cursor, length = len)
            cursor += len
            task
        }

        fun pickEndpoint(workerId: Int, attempt: Int): String {
            val list = healthyEndpoints
            return if (list.isNotEmpty() && attempt < 2) {
                list[(workerId + attempt) % list.size]
            } else {
                endpoints.last()
            }
        }

        RandomAccessFile(targetFile, "rw").use { raf ->
            raf.setLength(size)
            val channel = raf.channel

            suspend fun fetchChunkOnce(task: ChunkTask, baseUrl: String) {
                var chunkWritten = 0L
                try {
                    val reqBuilder = Request.Builder().header("Cache-Control", "no-store")
                    if (task.seq > 0) reqBuilder.header("X-WaterDrop-No-Count", "1")

                    var response = if (useChunkEndpoint.get()) {
                        val url = WaterDropApi.joinUrl(
                            baseUrl,
                            "api/files/${file.id}/chunk?offset=${task.start}&length=${task.length}",
                        )
                        bulkClient.newCall(reqBuilder.url(url).get().build()).execute()
                    } else {
                        null
                    }

                    if (response != null && response.code == 404) {
                        response.close()
                        useChunkEndpoint.set(false)
                        response = null
                    }

                    if (response == null) {
                        val rangeUrl = WaterDropApi.joinUrl(baseUrl, "api/files/${file.id}/download")
                        val rangeReq = Request.Builder()
                            .url(rangeUrl)
                            .header("Cache-Control", "no-store")
                            .header("Range", "bytes=${task.start}-${task.start + task.length - 1}")
                            .apply { if (task.seq > 0) header("X-WaterDrop-No-Count", "1") }
                            .get()
                            .build()
                        response = bulkClient.newCall(rangeReq).execute()
                    }

                    response.use { res ->
                        if (!res.isSuccessful && res.code != 206) {
                            throw IOException("HTTP ${res.code}")
                        }
                        if (res.header("X-WaterDrop-Compressed") == "1") {
                            compressedFlag.set(true)
                        }
                        val bodyStream = res.body?.byteStream() ?: throw IOException("Empty response body")
                        val buffer = ByteArray(STREAM_BUFFER_BYTES)
                        var writePos = task.start
                        while (true) {
                            if (!coroutineContext.isActive) throw CancellationException("Download cancelled")
                            val read = bodyStream.read(buffer)
                            if (read == -1) break
                            if (read > 0) {
                                val bb = ByteBuffer.wrap(buffer, 0, read)
                                while (bb.hasRemaining()) {
                                    val w = channel.write(bb, writePos)
                                    if (w <= 0) throw IOException("Short disk write")
                                    writePos += w
                                }
                                chunkWritten += read
                                downloadedBytes.addAndGet(read.toLong())
                                emit()
                            }
                        }
                        if (chunkWritten != task.length) {
                            throw IOException("Chunk mismatch: expected ${task.length}, got $chunkWritten")
                        }
                    }
                } catch (err: Throwable) {
                    if (chunkWritten > 0L) {
                        downloadedBytes.addAndGet(-chunkWritten)
                        emit(force = true)
                    }
                    throw err
                }
            }

            emit(force = true)
            val extraSpawned = AtomicBoolean(false)

            coroutineScope {
                val workerJobs = mutableListOf<Job>()
                fun spawnWorker(workerId: Int) {
                    val job = launch(Dispatchers.IO) {
                        while (isActive) {
                            val task = nextTask() ?: break
                            var lastError: Throwable? = null
                            var ok = false
                            for (attempt in 0..RETRY_DELAYS_MS.size) {
                                if (!isActive) throw CancellationException("Cancelled")
                                val ep = pickEndpoint(workerId, attempt)
                                try {
                                    fetchChunkOnce(task, ep)
                                    ok = true
                                    if (maxWorkers > initialWorkers &&
                                        size >= 4L * 1024L * 1024L &&
                                        extraSpawned.compareAndSet(false, true)
                                    ) {
                                        for (extraId in initialWorkers until maxWorkers) {
                                            activeWorkers.incrementAndGet()
                                            spawnWorker(extraId)
                                        }
                                    }
                                    break
                                } catch (ce: CancellationException) {
                                    throw ce
                                } catch (err: Throwable) {
                                    lastError = err
                                    if (healthyEndpoints.size > 1) {
                                        healthyEndpoints.remove(ep)
                                    }
                                    if (attempt < RETRY_DELAYS_MS.size) {
                                        delay(RETRY_DELAYS_MS[attempt])
                                    }
                                }
                            }
                            if (!ok) throw lastError ?: IOException("Chunk download failed")
                        }
                    }
                    synchronized(workerJobs) { workerJobs.add(job) }
                }

                for (i in 0 until initialWorkers) spawnWorker(i)
                // Wait for both initial and ramped-up worker coroutines.
                var idx = 0
                while (true) {
                    val nextJob = synchronized(workerJobs) {
                        if (idx < workerJobs.size) workerJobs[idx++] else null
                    } ?: break
                    nextJob.join()
                }
            }
            channel.force(false)
        }

        emit(force = true)
        Pair(compressedFlag.get(), activeWorkers.get())
    }

    private suspend fun downloadFolderZipToFile(
        file: ShelfFile,
        endpoints: List<String>,
        targetFile: File,
        onProgress: (TransferProgressEvent) -> Unit,
    ) = withContext(Dispatchers.IO) {
        val speedTracker = SpeedTracker()
        var lastError: Throwable? = null
        for (ep in endpoints) {
            var loaded = 0L
            try {
                val url = WaterDropApi.joinUrl(ep, "api/files/${file.id}/download")
                val req = Request.Builder().url(url).header("Cache-Control", "no-store").get().build()
                bulkClient.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                    val total = res.body?.contentLength()?.takeIf { it > 0 } ?: file.size
                    val input = res.body?.byteStream() ?: throw IOException("Empty ZIP body")
                    FileOutputStream(targetFile).use { out ->
                        val buf = ByteArray(STREAM_BUFFER_BYTES)
                        var lastEmit = 0L
                        while (true) {
                            if (!coroutineContext.isActive) throw CancellationException("Cancelled")
                            val read = input.read(buf)
                            if (read == -1) break
                            out.write(buf, 0, read)
                            loaded += read
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= PROGRESS_THROTTLE_MS || (total > 0 && loaded >= total)) {
                                lastEmit = now
                                val speed = speedTracker.update(loaded, now)
                                onProgress(
                                    TransferProgressEvent(
                                        loadedBytes = loaded,
                                        totalBytes = max(total, loaded),
                                        speedBps = speed,
                                        etaSeconds = speedTracker.getEtaSeconds(loaded, total),
                                        parallelCount = 1,
                                        compressed = false,
                                    )
                                )
                            }
                        }
                    }
                }
                return@withContext
            } catch (ce: CancellationException) {
                targetFile.delete()
                throw ce
            } catch (err: Throwable) {
                lastError = err
                targetFile.delete()
            }
        }
        throw lastError ?: IOException("ZIP download failed")
    }

    /**
     * Downloads a file into a temporary `.part` file at max parallel speed,
     * then publishes it cleanly into Android `Downloads/WaterDrop/<filename>`.
     */
    suspend fun downloadToPublicDownloads(
        context: Context,
        file: ShelfFile,
        endpoints: List<String>,
        onProgress: (TransferProgressEvent) -> Unit,
    ): DownloadResult = withContext(Dispatchers.IO) {
        val dlCache = File(context.cacheDir, "downloads").apply { mkdirs() }
        val finalName = if (file.isFolder) {
            if (file.name.endsWith(".zip", true)) file.name else "${file.name}.zip"
        } else {
            file.name.ifBlank { "download" }
        }
        val partFile = File(dlCache, "${file.id}-${System.currentTimeMillis()}.part")
        try {
            val (compressed, parallelCount) = downloadToFile(file, endpoints, partFile, onProgress)
            val savedUri = publishToDownloads(
                context = context,
                sourceFile = partFile,
                displayName = finalName,
                mimeType = if (file.isFolder) "application/zip" else file.mimeType.ifBlank { "application/octet-stream" },
            )
            DownloadResult(savedUri = savedUri, compressed = compressed, parallelCount = parallelCount)
        } finally {
            partFile.delete()
        }
    }

    private fun publishToDownloads(
        context: Context,
        sourceFile: File,
        displayName: String,
        mimeType: String,
    ): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, displayName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/WaterDrop")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = context.contentResolver
            val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("Could not create MediaStore entry")
            try {
                resolver.openOutputStream(itemUri)?.use { out ->
                    FileInputStream(sourceFile).use { input ->
                        input.copyTo(out, 256 * 1024)
                    }
                } ?: throw IOException("Could not open MediaStore output stream")
                val publish = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                resolver.update(itemUri, publish, null, null)
                return itemUri.toString()
            } catch (err: Throwable) {
                resolver.delete(itemUri, null, null)
                throw err
            }
        } else {
            @Suppress("DEPRECATION")
            val downloadsDir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                "WaterDrop",
            ).apply { mkdirs() }
            val dest = uniqueFile(downloadsDir, displayName)
            FileInputStream(sourceFile).use { input ->
                FileOutputStream(dest).use { out ->
                    input.copyTo(out, 256 * 1024)
                }
            }
            MediaScannerConnection.scanFile(context, arrayOf(dest.absolutePath), arrayOf(mimeType), null)
            return Uri.fromFile(dest).toString()
        }
    }

    private fun uniqueFile(dir: File, name: String): File {
        val base = File(dir, name)
        if (!base.exists()) return base
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        for (i in 1..999) {
            val candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "${System.currentTimeMillis()}-$name")
    }

    /**
     * Uploads a local file directly via positioned `FileChannel` reads across
     * up to 16 parallel HTTP/1.1 sockets with adaptive chunk sizing, fast gzip
     * probe, per-chunk retries, failover, and server-assisted resume.
     */
    suspend fun uploadFile(
        uploadId: String,
        sourceFile: File,
        displayName: String,
        mimeType: String,
        folderId: String?,
        endpoints: List<String>,
        resume: Boolean = false,
        onProgress: (TransferProgressEvent) -> Unit,
    ): UploadResult = withContext(Dispatchers.IO) {
        FileInputStream(sourceFile).use { fis ->
            uploadFromChannel(
                uploadId = uploadId,
                channel = fis.channel,
                totalSize = sourceFile.length(),
                displayName = displayName,
                mimeType = mimeType,
                folderId = folderId,
                endpoints = endpoints,
                resume = resume,
                onProgress = onProgress,
            )
        }
    }

    /**
     * Uploads an Android `content://` URI with zero-copy `ParcelFileDescriptor`
     * `FileChannel` whenever the provider supports it (standard for Gallery,
     * Files, Downloads), seamlessly falling back to a temp copy for non-seekable
     * cloud providers.
     */
    suspend fun uploadContentUri(
        context: Context,
        uploadId: String,
        uri: Uri,
        displayName: String,
        mimeType: String,
        knownSize: Long,
        folderId: String?,
        endpoints: List<String>,
        resume: Boolean = false,
        onProgress: (TransferProgressEvent) -> Unit,
    ): UploadResult = withContext(Dispatchers.IO) {
        val pfd = runCatching { context.contentResolver.openFileDescriptor(uri, "r") }.getOrNull()
        if (pfd != null) {
            pfd.use { fd ->
                val statSize = fd.statSize
                val resolvedSize = when {
                    statSize > 0L -> statSize
                    knownSize > 0L -> knownSize
                    else -> -1L
                }
                if (resolvedSize >= 0L) {
                    val fis = FileInputStream(fd.fileDescriptor)
                    val seekable = runCatching {
                        if (resolvedSize > 0L) {
                            val probe = ByteBuffer.allocate(1)
                            fis.channel.read(probe, 0L)
                        }
                        true
                    }.getOrDefault(false)
                    if (seekable) {
                        return@withContext fis.use {
                            uploadFromChannel(
                                uploadId = uploadId,
                                channel = it.channel,
                                totalSize = resolvedSize,
                                displayName = displayName,
                                mimeType = mimeType,
                                folderId = folderId,
                                endpoints = endpoints,
                                resume = resume,
                                onProgress = onProgress,
                            )
                        }
                    }
                    fis.close()
                }
            }
        }

        // Non-seekable stream fallback: spool once to cache temp file, then stream in parallel.
        val spoolDir = File(context.cacheDir, "upload-spool").apply { mkdirs() }
        val spool = File(spoolDir, "$uploadId.spool")
        try {
            context.contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(spool).use { out ->
                    input.copyTo(out, 256 * 1024)
                }
            } ?: throw IOException("Could not open selected file")
            uploadFile(
                uploadId = uploadId,
                sourceFile = spool,
                displayName = displayName,
                mimeType = mimeType,
                folderId = folderId,
                endpoints = endpoints,
                resume = resume,
                onProgress = onProgress,
            )
        } finally {
            spool.delete()
        }
    }

    suspend fun uploadBytes(
        uploadId: String,
        bytes: ByteArray,
        displayName: String,
        mimeType: String,
        folderId: String?,
        endpoints: List<String>,
        onProgress: (TransferProgressEvent) -> Unit,
    ): UploadResult = withContext(Dispatchers.IO) {
        val temp = File.createTempFile("wd-txt-", ".tmp")
        try {
            temp.writeBytes(bytes)
            uploadFile(
                uploadId = uploadId,
                sourceFile = temp,
                displayName = displayName,
                mimeType = mimeType,
                folderId = folderId,
                endpoints = endpoints,
                resume = false,
                onProgress = onProgress,
            )
        } finally {
            temp.delete()
        }
    }

    private suspend fun uploadFromChannel(
        uploadId: String,
        channel: FileChannel,
        totalSize: Long,
        displayName: String,
        mimeType: String,
        folderId: String?,
        endpoints: List<String>,
        resume: Boolean,
        onProgress: (TransferProgressEvent) -> Unit,
    ): UploadResult = withContext(Dispatchers.IO) {
        require(endpoints.isNotEmpty()) { "No server endpoints available" }
        val encodedName = URLEncoder.encode(displayName.ifBlank { "unnamed-file" }, "UTF-8").replace("+", "%20")
        val resolvedMime = mimeType.ifBlank { "application/octet-stream" }

        // Single-shot fast upload for small files (< 512 KB).
        if (totalSize < PARALLEL_MIN_BYTES) {
            return@withContext uploadSingleShot(
                uploadId = uploadId,
                channel = channel,
                totalSize = totalSize,
                encodedName = encodedName,
                displayName = displayName,
                mimeType = resolvedMime,
                folderId = folderId,
                endpoints = endpoints,
                onProgress = onProgress,
            )
        }

        // Check server resume status when retrying an interrupted upload.
        var missingRanges = listOf(0L to totalSize)
        var initialCompleted = 0L
        if (resume) {
            val status = runCatching { fetchUploadStatus(endpoints.first(), uploadId) }.getOrNull()
            if (status != null) {
                if (status.optBoolean("deleted", false)) {
                    return@withContext UploadResult(deleted = true)
                }
                if (status.optBoolean("completed", false)) {
                    onProgress(TransferProgressEvent(totalSize, totalSize, 0.0, 0L, 1, false))
                    return@withContext UploadResult()
                }
                if (status.optBoolean("exists", false)) {
                    val rec = status.optJSONArray("received")
                    if (rec != null && rec.length() > 0) {
                        val (gaps, done) = computeMissingRanges(totalSize, rec)
                        missingRanges = gaps
                        initialCompleted = done
                    }
                }
            }
        }

        val enableCompression = probeChannelCompressible(channel, totalSize, displayName, resolvedMime)

        val maxWorkers = when {
            totalSize < 4L * 1024L * 1024L -> 6
            totalSize < 16L * 1024L * 1024L -> 12
            else -> MAX_WORKERS
        }
        val initialWorkers = min(maxWorkers, INITIAL_WORKERS)

        val healthyEndpoints = java.util.concurrent.CopyOnWriteArrayList(endpoints)
        val speedTracker = SpeedTracker()
        val completedBytes = AtomicLong(initialCompleted)
        val inFlight = ConcurrentHashMap<Int, Long>()
        val compressedAny = AtomicBoolean(false)
        val deletedFlag = AtomicBoolean(false)
        val finishedElsewhere = AtomicBoolean(false)
        val activeWorkers = AtomicInteger(initialWorkers)
        val lastEmitAt = AtomicLong(0L)

        val rangeLock = Any()
        var rangeIdx = 0
        var rangeCursor = missingRanges.firstOrNull()?.first ?: totalSize
        var allocatedId = 0
        val initialRemaining = max(1L, missingRanges.sumOf { (s, e) -> max(0L, e - s) })

        fun currentLoaded(): Long {
            var active = 0L
            for (v in inFlight.values) active += v
            return min(totalSize, completedBytes.get() + active)
        }

        fun emit(force: Boolean = false) {
            val now = System.currentTimeMillis()
            if (!force) {
                val prev = lastEmitAt.get()
                if (now - prev < PROGRESS_THROTTLE_MS) return
                if (!lastEmitAt.compareAndSet(prev, now)) return
            } else {
                lastEmitAt.set(now)
            }
            val loaded = currentLoaded()
            val speed = speedTracker.update(loaded, now)
            onProgress(
                TransferProgressEvent(
                    loadedBytes = loaded,
                    totalBytes = totalSize,
                    speedBps = speed,
                    etaSeconds = speedTracker.getEtaSeconds(loaded, totalSize),
                    parallelCount = activeWorkers.get(),
                    compressed = compressedAny.get(),
                )
            )
        }

        data class UploadChunkTask(val id: Int, val start: Long, val length: Long)

        fun nextTask(): UploadChunkTask? = synchronized(rangeLock) {
            if (deletedFlag.get() || finishedElsewhere.get()) return null
            while (rangeIdx < missingRanges.size && rangeCursor >= missingRanges[rangeIdx].second) {
                rangeIdx += 1
                if (rangeIdx < missingRanges.size) rangeCursor = missingRanges[rangeIdx].first
            }
            if (rangeIdx >= missingRanges.size) return null
            val remainingInRange = missingRanges[rangeIdx].second - rangeCursor
            val len = computeAdaptiveChunkSize(
                remaining = remainingInRange,
                totalSize = initialRemaining,
                allocatedCount = allocatedId,
                activeWorkers = activeWorkers.get(),
                speedBps = speedTracker.getSpeed(),
                isParallel = true,
            )
            val task = UploadChunkTask(id = allocatedId++, start = rangeCursor, length = len)
            rangeCursor += len
            task
        }

        fun pickEndpoint(workerId: Int, attempt: Int): String {
            val list = healthyEndpoints
            return if (list.isNotEmpty() && attempt < 2) {
                list[(workerId + attempt) % list.size]
            } else {
                endpoints.last()
            }
        }

        suspend fun sendChunkOnce(task: UploadChunkTask, baseUrl: String) {
            val lenInt = task.length.toInt()
            var compressedPayload: ByteArray? = null
            if (enableCompression && task.length >= COMPRESS_MIN_BYTES) {
                val raw = readExact(channel, task.start, lenInt)
                val gz = gzipFastBytes(raw)
                if (gz.size < (lenInt * 0.95).toInt()) {
                    compressedPayload = gz
                    compressedAny.set(true)
                }
            }

            val mediaType = resolvedMime.toMediaTypeOrNull()
            val body: RequestBody = if (compressedPayload != null) {
                val wireBytes = compressedPayload
                object : RequestBody() {
                    override fun contentType() = mediaType
                    override fun contentLength() = wireBytes.size.toLong()
                    override fun writeTo(sink: BufferedSink) {
                        var offset = 0
                        while (offset < wireBytes.size) {
                            val step = min(32 * 1024, wireBytes.size - offset)
                            sink.write(wireBytes, offset, step)
                            offset += step
                            val rawEquiv = min(
                                task.length,
                                ((offset.toDouble() / max(1, wireBytes.size).toDouble()) * task.length).toLong(),
                            )
                            inFlight[task.id] = rawEquiv
                            emit()
                        }
                    }
                }
            } else {
                // Stream directly from FileChannel without duplicating chunk bytes in RAM!
                object : RequestBody() {
                    override fun contentType() = mediaType
                    override fun contentLength() = task.length
                    override fun writeTo(sink: BufferedSink) {
                        val buf = ByteArray(STREAM_BUFFER_BYTES)
                        var readPos = task.start
                        var sent = 0L
                        while (sent < task.length) {
                            val toRead = min(buf.size.toLong(), task.length - sent).toInt()
                            val bb = ByteBuffer.wrap(buf, 0, toRead)
                            val n = channel.read(bb, readPos)
                            if (n <= 0) throw IOException("Unexpected EOF reading upload chunk")
                            sink.write(buf, 0, n)
                            readPos += n
                            sent += n
                            inFlight[task.id] = sent
                            emit()
                        }
                    }
                }
            }

            val reqBuilder = Request.Builder()
                .url(WaterDropApi.joinUrl(baseUrl, "api/files/raw"))
                .header("X-WaterDrop-File-Name", encodedName)
                .header("X-WaterDrop-Mime-Type", resolvedMime)
                .header("X-WaterDrop-Upload-Id", uploadId)
                .header("X-WaterDrop-Chunk-Offset", task.start.toString())
                .header("X-WaterDrop-Total-Size", totalSize.toString())
                .apply {
                    if (!folderId.isNullOrBlank()) header("X-WaterDrop-Folder-Id", folderId)
                    if (compressedPayload != null) {
                        header("X-WaterDrop-Chunk-Encoding", "gzip")
                        header("X-WaterDrop-Chunk-Length", task.length.toString())
                    }
                }
                .post(body)

            bulkClient.newCall(reqBuilder.build()).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                val json = runCatching { JSONObject(text) }.getOrNull()
                if (json?.optBoolean("deleted", false) == true) {
                    deletedFlag.set(true)
                } else if (json?.optBoolean("duplicate", false) == true) {
                    finishedElsewhere.set(true)
                }
            }
        }

        emit(force = true)
        val extraSpawned = AtomicBoolean(false)

        coroutineScope {
            val workerJobs = mutableListOf<Job>()
            fun spawnWorker(workerId: Int) {
                val job = launch(Dispatchers.IO) {
                    while (isActive) {
                        val task = nextTask() ?: break
                        var lastError: Throwable? = null
                        var ok = false
                        for (attempt in 0..RETRY_DELAYS_MS.size) {
                            if (!isActive) throw CancellationException("Cancelled")
                            val ep = pickEndpoint(workerId, attempt)
                            try {
                                sendChunkOnce(task, ep)
                                inFlight.remove(task.id)
                                completedBytes.addAndGet(task.length)
                                emit()
                                ok = true
                                if (maxWorkers > initialWorkers &&
                                    totalSize >= 4L * 1024L * 1024L &&
                                    extraSpawned.compareAndSet(false, true)
                                ) {
                                    for (extraId in initialWorkers until maxWorkers) {
                                        activeWorkers.incrementAndGet()
                                        spawnWorker(extraId)
                                    }
                                }
                                break
                            } catch (ce: CancellationException) {
                                inFlight.remove(task.id)
                                throw ce
                            } catch (err: Throwable) {
                                inFlight.remove(task.id)
                                emit(force = true)
                                lastError = err
                                if (healthyEndpoints.size > 1) healthyEndpoints.remove(ep)
                                if (attempt < RETRY_DELAYS_MS.size) {
                                    delay(RETRY_DELAYS_MS[attempt])
                                }
                            }
                        }
                        if (!ok) throw lastError ?: IOException("Chunk upload failed")
                    }
                }
                synchronized(workerJobs) { workerJobs.add(job) }
            }

            for (i in 0 until initialWorkers) spawnWorker(i)
            var idx = 0
            while (true) {
                val nextJob = synchronized(workerJobs) {
                    if (idx < workerJobs.size) workerJobs[idx++] else null
                } ?: break
                nextJob.join()
            }
        }

        emit(force = true)
        UploadResult(
            deleted = deletedFlag.get(),
            compressed = compressedAny.get(),
            parallelCount = activeWorkers.get(),
        )
    }

    private fun uploadSingleShot(
        uploadId: String,
        channel: FileChannel,
        totalSize: Long,
        encodedName: String,
        displayName: String,
        mimeType: String,
        folderId: String?,
        endpoints: List<String>,
        onProgress: (TransferProgressEvent) -> Unit,
    ): UploadResult {
        val raw = if (totalSize > 0L) readExact(channel, 0L, totalSize.toInt()) else ByteArray(0)
        var wireBytes = raw
        var compressed = false
        if (raw.size >= COMPRESS_MIN_BYTES && !isLikelyIncompressible(displayName, mimeType)) {
            val gz = gzipFastBytes(raw)
            if (gz.size < (raw.size * 0.92).toInt()) {
                wireBytes = gz
                compressed = true
            }
        }

        val speedTracker = SpeedTracker()
        val mediaType = mimeType.toMediaTypeOrNull()
        var lastError: Throwable? = null

        for (ep in endpoints) {
            try {
                val body = object : RequestBody() {
                    override fun contentType() = mediaType
                    override fun contentLength() = wireBytes.size.toLong()
                    override fun writeTo(sink: BufferedSink) {
                        var offset = 0
                        var lastEmit = 0L
                        while (offset < wireBytes.size) {
                            val step = min(32 * 1024, wireBytes.size - offset)
                            sink.write(wireBytes, offset, step)
                            offset += step
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= PROGRESS_THROTTLE_MS || offset >= wireBytes.size) {
                                lastEmit = now
                                val equiv = min(
                                    totalSize,
                                    ((offset.toDouble() / max(1, wireBytes.size).toDouble()) * totalSize).toLong(),
                                )
                                val speed = speedTracker.update(equiv, now)
                                onProgress(
                                    TransferProgressEvent(
                                        loadedBytes = equiv,
                                        totalBytes = totalSize,
                                        speedBps = speed,
                                        etaSeconds = speedTracker.getEtaSeconds(equiv, totalSize),
                                        parallelCount = 1,
                                        compressed = compressed,
                                    )
                                )
                            }
                        }
                    }
                }
                val req = Request.Builder()
                    .url(WaterDropApi.joinUrl(ep, "api/files/raw"))
                    .header("X-WaterDrop-File-Name", encodedName)
                    .header("X-WaterDrop-Mime-Type", mimeType)
                    .header("X-WaterDrop-Upload-Id", uploadId)
                    .apply {
                        if (!folderId.isNullOrBlank()) header("X-WaterDrop-Folder-Id", folderId)
                        if (compressed) {
                            header("X-WaterDrop-Chunk-Encoding", "gzip")
                            header("X-WaterDrop-Chunk-Length", totalSize.toString())
                        }
                    }
                    .post(body)
                    .build()
                bulkClient.newCall(req).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                    val deleted = runCatching { JSONObject(text).optBoolean("deleted", false) }.getOrDefault(false)
                    return UploadResult(deleted = deleted, compressed = compressed, parallelCount = 1)
                }
            } catch (err: Throwable) {
                lastError = err
            }
        }
        throw lastError ?: IOException("Upload failed")
    }

    private fun probeChannelCompressible(
        channel: FileChannel,
        totalSize: Long,
        displayName: String,
        mimeType: String,
    ): Boolean {
        if (totalSize < COMPRESS_MIN_BYTES) return false
        if (isLikelyIncompressible(displayName, mimeType)) return false
        return runCatching {
            val sampleLen = min(totalSize, COMPRESS_PROBE_BYTES.toLong()).toInt()
            val sample = readExact(channel, 0L, sampleLen)
            val gz = gzipFastBytes(sample)
            gz.size < (sampleLen * 0.90).toInt()
        }.getOrDefault(false)
    }

    private fun readExact(channel: FileChannel, offset: Long, length: Int): ByteArray {
        val out = ByteArray(length)
        val bb = ByteBuffer.wrap(out)
        var pos = offset
        while (bb.hasRemaining()) {
            val n = channel.read(bb, pos)
            if (n <= 0) throw IOException("Unexpected EOF at offset $pos")
            pos += n
        }
        return out
    }

    private fun fetchUploadStatus(baseUrl: String, id: String): JSONObject? {
        val req = Request.Builder()
            .url(WaterDropApi.joinUrl(baseUrl, "api/uploads/$id/status"))
            .header("Cache-Control", "no-store")
            .get()
            .build()
        return bulkClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) null else JSONObject(res.body?.string().orEmpty())
        }
    }

    private fun computeMissingRanges(
        totalSize: Long,
        received: JSONArray,
    ): Pair<List<Pair<Long, Long>>, Long> {
        val intervals = mutableListOf<Pair<Long, Long>>()
        for (i in 0 until received.length()) {
            val pair = received.optJSONArray(i) ?: continue
            val s = pair.optLong(0, -1L)
            val len = pair.optLong(1, 0L)
            if (s >= 0L && len > 0L) {
                intervals.add(s.coerceIn(0L, totalSize) to (s + len).coerceIn(0L, totalSize))
            }
        }
        if (intervals.isEmpty()) return listOf(0L to totalSize) to 0L
        intervals.sortBy { it.first }
        val merged = mutableListOf<Pair<Long, Long>>()
        for ((s, e) in intervals) {
            if (e <= s) continue
            if (merged.isEmpty() || s > merged.last().second) {
                merged.add(s to e)
            } else {
                val last = merged.removeAt(merged.lastIndex)
                merged.add(last.first to max(last.second, e))
            }
        }
        val gaps = mutableListOf<Pair<Long, Long>>()
        var cursor = 0L
        var done = 0L
        for ((s, e) in merged) {
            if (s > cursor) gaps.add(cursor to s)
            done += (e - s)
            cursor = e
        }
        if (cursor < totalSize) gaps.add(cursor to totalSize)
        return gaps to done
    }
}

fun queryUriMeta(context: Context, uri: Uri): Triple<String, Long, String> {
    var name = uri.lastPathSegment?.substringAfterLast('/') ?: "file-${System.currentTimeMillis()}"
    var size = -1L
    val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull() ?: "application/octet-stream"
    runCatching {
        context.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
            null,
            null,
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIdx >= 0) cursor.getString(nameIdx)?.takeIf { it.isNotBlank() }?.let { name = it }
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
            }
        }
    }
    return Triple(name, size, mime)
}
