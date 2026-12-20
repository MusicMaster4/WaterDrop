package dev.jubarte.waterdrop.transfer

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.ShelfFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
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
 * Throughput-guided adaptive concurrency controller (hill-climbing).
 *
 * Starts at a sensible baseline (`initialWorkers`) and probes higher worker
 * counts only when aggregate throughput improves by >= 10% with zero errors.
 * On high-RTT/DERP or congested cellular links it settles early (4-6 streams)
 * to avoid TCP-over-TCP bufferbloat, while on fast direct 5G or gigabit Wi-Fi
 * it ramps quickly up to `maxWorkers`.
 */
internal class AdaptiveConcurrency(
    private val initialWorkers: Int,
    private val maxWorkers: Int,
    private val minEvalMs: Long = 450L,
    private val maxWaitMs: Long = 1500L,
    startTimeMs: Long = System.currentTimeMillis(),
) {
    private enum class Phase { BASELINE, PROBING, SETTLED }

    private var phase: Phase = if (maxWorkers > initialWorkers) Phase.BASELINE else Phase.SETTLED
    private var targetWorkers: Int = initialWorkers
    private var bestWorkers: Int = initialWorkers
    private var bestBps: Double = 0.0
    private var phaseStartMs: Long = startTimeMs
    private var phaseStartBytes: Long = 0L
    private var phaseChunks: Int = 0
    private var phaseErrors: Int = 0

    @Synchronized
    fun targetWorkers(): Int = targetWorkers

    @Synchronized
    fun onChunkError(nowMs: Long = System.currentTimeMillis(), totalBytes: Long = 0L): Int {
        phaseErrors += 1
        if (phase == Phase.PROBING) {
            targetWorkers = bestWorkers
            phase = Phase.SETTLED
            phaseStartMs = nowMs
            phaseStartBytes = totalBytes
        }
        return targetWorkers
    }

    @Synchronized
    fun onChunkComplete(totalBytes: Long, nowMs: Long = System.currentTimeMillis()): Int {
        if (phase == Phase.SETTLED) return targetWorkers
        phaseChunks += 1
        val elapsedMs = nowMs - phaseStartMs
        if (elapsedMs < minEvalMs) return targetWorkers
        if (phaseChunks < 2 && elapsedMs < maxWaitMs) return targetWorkers

        val windowBytes = max(0L, totalBytes - phaseStartBytes)
        val windowBps = (windowBytes.toDouble() / elapsedMs.toDouble()) * 1000.0
        val step = if (windowBps >= 25.0 * 1024.0 * 1024.0) 4 else 2

        when (phase) {
            Phase.BASELINE -> {
                bestBps = windowBps
                bestWorkers = targetWorkers
                if (phaseErrors == 0 && windowBps >= 256 * 1024 && targetWorkers < maxWorkers) {
                    targetWorkers = min(maxWorkers, targetWorkers + step)
                    phase = Phase.PROBING
                } else {
                    phase = Phase.SETTLED
                }
                phaseStartMs = nowMs
                phaseStartBytes = totalBytes
                phaseChunks = 0
                phaseErrors = 0
            }
            Phase.PROBING -> {
                if (phaseErrors == 0 && windowBps >= bestBps * 1.10 && targetWorkers < maxWorkers) {
                    bestBps = windowBps
                    bestWorkers = targetWorkers
                    targetWorkers = min(maxWorkers, targetWorkers + step)
                } else if (phaseErrors == 0 && windowBps >= bestBps * 1.04) {
                    bestBps = windowBps
                    bestWorkers = targetWorkers
                    phase = Phase.SETTLED
                } else {
                    targetWorkers = bestWorkers
                    phase = Phase.SETTLED
                }
                phaseStartMs = nowMs
                phaseStartBytes = totalBytes
                phaseChunks = 0
                phaseErrors = 0
            }
            Phase.SETTLED -> Unit
        }
        return targetWorkers
    }
}

/**
 * Native multi-socket streaming transfer engine.
 *
 * Advantages over mobile browsers:
 *  - Unlimited file size: writes parallel download chunks directly to disk (and
 *    straight into pending MediaStore files on Android Q+) via coalesced 256 KB
 *    positioned `FileChannel.write(buf, pos)` calls.
 *  - Throughput-guided adaptive concurrency (starts at 4 HTTP/1.1 sockets and
 *    scales up only when speed genuinely improves) paired with RTT-aware large
 *    streaming chunks (2-24 MB on large files) to eliminate stop-and-wait RTT
 *    stalls and TCP-over-TCP bufferbloat on 5G/DERP links.
 *  - Parallel reads directly from Android `ContentResolver`
 *    `FileChannel` on uploads, level-1 gzip for compressible
 *    files, per-chunk retries, endpoint failover, and server-assisted resume.
 */
class TurboTransferEngine internal constructor(
    private val bulkClient: OkHttpClient,
    private val createLocalRoute: (OkHttpClient, String, String, String) -> LanTransfer,
) {
    constructor(bulkClient: OkHttpClient = TransferHttpClient.bulkClient) :
        this(bulkClient, { client, base, id, direction -> LanTransfer(client, base, id, direction) })

    companion object {
        const val MIN_CHUNK_BYTES = 256L * 1024L
        const val LARGE_FILE_MIN_CHUNK_BYTES = 2L * 1024L * 1024L
        const val HUGE_FILE_MIN_CHUNK_BYTES = 3L * 1024L * 1024L
        const val INITIAL_SMALL_CHUNK_BYTES = 512L * 1024L
        const val INITIAL_LARGE_CHUNK_BYTES = 2L * 1024L * 1024L
        const val MAX_CHUNK_BYTES = 16L * 1024L * 1024L
        const val MAX_DOWNLOAD_CHUNK_BYTES = 24L * 1024L * 1024L
        const val PARALLEL_MIN_BYTES = 512L * 1024L
        const val COMPRESS_MIN_BYTES = 32L * 1024L
        const val COMPRESS_PROBE_BYTES = 64 * 1024
        const val INITIAL_WORKERS = 4
        const val MAX_SERVE_WORKERS = 8
        const val MAX_WORKERS = 16
        const val STREAM_BUFFER_BYTES = 256 * 1024
        const val WRITE_COALESCE_BYTES = 256 * 1024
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

        private fun isServeRoute(url: String): Boolean {
            val lower = url.lowercase()
            if (!lower.startsWith("https://")) return false
            val hostPort = lower.removePrefix("https://").substringBefore('/')
            return !hostPort.contains(':')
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
            isUpload: Boolean = false,
        ): Long {
            if (!isParallel) return remaining
            // Keep the first flight small enough that socket buffers cannot
            // hide a slow uplink until several MiB are waiting for an ACK.
            if (isUpload && allocatedCount < activeWorkers) return min(remaining, MIN_CHUNK_BYTES)
            val initialChunk = when {
                totalSize <= 12L * 1024L * 1024L -> INITIAL_SMALL_CHUNK_BYTES
                totalSize <= 32L * 1024L * 1024L -> 1024L * 1024L
                else -> INITIAL_LARGE_CHUNK_BYTES
            }
            if (allocatedCount < activeWorkers || speedBps <= 0.0) {
                val evenInitial = max(
                    MIN_CHUNK_BYTES,
                    roundToStep(ceil(totalSize.toDouble() / max(2, activeWorkers * 2)).toLong(), 64L * 1024L),
                )
                return min(remaining, min(initialChunk, evenInitial))
            }
            val minFloor = when {
                totalSize >= 64L * 1024L * 1024L -> HUGE_FILE_MIN_CHUNK_BYTES
                totalSize >= 16L * 1024L * 1024L -> LARGE_FILE_MIN_CHUNK_BYTES
                else -> MIN_CHUNK_BYTES
            }
            val maxCeiling = if (isUpload) MAX_CHUNK_BYTES else MAX_DOWNLOAD_CHUNK_BYTES
            val targetSeconds = if (isUpload) 4.0 else 5.5
            val perWorkerBps = speedBps / max(1, activeWorkers)
            var target = roundToStep((perWorkerBps * targetSeconds).toLong(), MIN_CHUNK_BYTES)
            // Avoid multi-minute requests on narrow links. Bound the retry cost
            // to about ten seconds per stream, retaining the usual floor on Wi-Fi.
            val retryBudget = roundToStep((perWorkerBps * 10).toLong(), MIN_CHUNK_BYTES)
            target = target.coerceIn(min(minFloor, retryBudget), maxCeiling)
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

        RandomAccessFile(targetFile, "rw").use { raf ->
            raf.setLength(size)
            downloadToChannel(file, endpoints, raf.channel, onProgress)
        }
    }

    private suspend fun downloadToChannel(
        file: ShelfFile,
        endpoints: List<String>,
        channel: FileChannel,
        onProgress: (TransferProgressEvent) -> Unit,
    ): Pair<Boolean, Int> = withContext(Dispatchers.IO) {
        val size = file.size
        val routes = EndpointSelector(endpoints)
        val routeCap = if (isServeRoute(routes.pick())) MAX_SERVE_WORKERS else MAX_WORKERS
        val isParallel = size >= PARALLEL_MIN_BYTES
        val maxWorkers = when {
            !isParallel -> 1
            size < 4L * 1024L * 1024L -> min(4, routeCap)
            size < 16L * 1024L * 1024L -> min(8, routeCap)
            else -> routeCap
        }
        val initialWorkers = when {
            !isParallel -> 1
            size < 4L * 1024L * 1024L -> min(2, maxWorkers)
            else -> min(INITIAL_WORKERS, maxWorkers)
        }

        val speedTracker = SpeedTracker()
        val concurrency = AdaptiveConcurrency(initialWorkers, maxWorkers)
        val downloadedBytes = AtomicLong(0L)
        val compressedFlag = AtomicBoolean(false)
        val useChunkEndpoint = AtomicBoolean(true)
        val activeWorkers = AtomicInteger(0)
        val peakWorkers = AtomicInteger(initialWorkers)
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
                    parallelCount = max(1, activeWorkers.get()),
                    compressed = compressedFlag.get(),
                )
            )
        }

        val lan = createLocalRoute(bulkClient, routes.pick(), file.id, "download")
        data class ChunkTask(val seq: Int, val start: Long, val length: Long, var saved: Long = 0)

        fun nextTask(): ChunkTask? = synchronized(cursorLock) {
            if (cursor >= size) return null
            val remaining = size - cursor
            val requested = computeAdaptiveChunkSize(
                remaining = remaining,
                totalSize = size,
                allocatedCount = allocatedSeq,
                activeWorkers = max(1, activeWorkers.get()),
                speedBps = speedTracker.getSpeed(),
                isParallel = isParallel,
                isUpload = false,
            )
            val len = lan.limitChunk(requested)
            val task = ChunkTask(seq = allocatedSeq++, start = cursor, length = len)
            cursor += len
            task
        }

        suspend fun fetchChunkOnce(task: ChunkTask, baseUrl: String, stageBuf: ByteArray) {
            val offset = task.start + task.saved
            val expected = task.length - task.saved
            val builder = Request.Builder().header("Cache-Control", "no-store")
            if (task.seq > 0 || task.saved > 0) builder.header("X-WaterDrop-No-Count", "1")

            fun writeBlocks(res: okhttp3.Response) {
                if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                val announced = res.header("X-WaterDrop-Uncompressed-Length")?.toLongOrNull()
                if (announced != null && announced != expected) throw IOException("Wrong chunk length")
                val input = res.body?.byteStream() ?: throw IOException("Empty response body")
                val buffer = ByteBuffer.wrap(stageBuf)
                // On a narrow link, filling 256 KiB on each socket can take
                // several seconds. Checkpoint more often until the link warms up.
                val speed = speedTracker.getSpeed()
                val blockBytes = when {
                    task.seq == 0 || speed < 512 * 1024 -> 16 * 1024
                    speed < 4 * 1024 * 1024 -> 64 * 1024
                    else -> stageBuf.size
                }
                var staged = 0
                while (true) {
                    if (!coroutineContext.isActive) throw CancellationException("Download cancelled")
                    val read = input.read(stageBuf, staged, blockBytes - staged)
                    if (read < 0) break
                    staged += read
                    if (task.saved + staged > task.length) throw IOException("Oversized chunk")
                    if (staged < blockBytes && task.saved + staged < task.length) continue
                    // Validate framing (including the gzip trailer) before committing
                    // the last block. A retry always has a non-empty suffix.
                    if (task.saved + staged == task.length && input.read() != -1) throw IOException("Oversized chunk")
                    buffer.clear()
                    buffer.limit(staged)
                    while (buffer.hasRemaining()) {
                        val n = channel.write(buffer, task.start + task.saved)
                        if (n <= 0) throw IOException("Short disk write")
                        task.saved += n
                        downloadedBytes.addAndGet(n.toLong())
                    }
                    staged = 0
                    emit()
                    if (task.saved == task.length) break
                }
                if (task.saved != task.length) throw IOException("Truncated chunk")
            }

            fun save(res: okhttp3.Response) {
                val gzip = res.header("X-WaterDrop-Compressed") == "1" ||
                    res.networkResponse?.header("Content-Encoding").equals("gzip", ignoreCase = true)
                if (gzip) compressedFlag.set(true)
                val before = task.saved
                try {
                    writeBlocks(res)
                } catch (error: IOException) {
                    // Gzip validates the whole response at EOF. Keep a previously
                    // saved raw prefix, but never trust part of a failed gzip frame.
                    if (gzip) {
                        downloadedBytes.addAndGet(before - task.saved)
                        task.saved = before
                        emit(force = true)
                    }
                    throw error
                }
            }

            if (useChunkEndpoint.get()) {
                val url = WaterDropApi.joinUrl(baseUrl, "api/files/${file.id}/chunk?offset=$offset&length=$expected")
                var missing = false
                lan.execute(builder.url(url).build(), expected) { response ->
                    if (response.code == 404) missing = true else save(response)
                }
                if (!missing) return
                useChunkEndpoint.set(false)
            }
            // Older shelves may only support HTTP ranges. Never write an ignored
            // Range response over neighboring chunks.
            val range = builder.url(WaterDropApi.joinUrl(baseUrl, "api/files/${file.id}/download"))
                .header("Range", "bytes=$offset-${offset + expected - 1}").build()
            bulkClient.newCall(range).execute().use { res ->
                if (res.code == 206) {
                    if (res.header("Content-Range") != "bytes $offset-${offset + expected - 1}/$size") {
                        throw IOException("Wrong range")
                    }
                } else if (offset != 0L || expected != size) throw IOException("Range ignored")
                save(res)
            }
        }

        emit(force = true)

        coroutineScope {
            val discovery = if (size >= 16L * 1024 * 1024) {
                launch(Dispatchers.IO) { lan.maintain() }
            } else null
            val spawnLock = Any()

            fun spawnWorker() {
                val nowActive = activeWorkers.incrementAndGet()
                peakWorkers.accumulateAndGet(nowActive, ::max)
                launch(Dispatchers.IO) {
                    var retired = false
                    val stageBuf = ByteArray(WRITE_COALESCE_BYTES)
                    try {
                        while (isActive) {
                            // Reserve retirement atomically so a simultaneous drop in
                            // concurrency cannot retire every worker.
                            synchronized(spawnLock) {
                                if (activeWorkers.get() > concurrency.targetWorkers()) {
                                    activeWorkers.decrementAndGet()
                                    retired = true
                                }
                            }
                            if (retired) break
                            val task = nextTask() ?: break
                            var lastError: Throwable? = null
                            var ok = false
                            for (attempt in 0..RETRY_DELAYS_MS.size) {
                                if (!isActive) throw CancellationException("Cancelled")
                                val ep = routes.pick()
                                try {
                                    fetchChunkOnce(task, ep, stageBuf)
                                    routes.reportSuccess(ep)
                                    ok = true
                                    val desired = concurrency.onChunkComplete(downloadedBytes.get())
                                    synchronized(spawnLock) {
                                        while (activeWorkers.get() < desired && synchronized(cursorLock) { cursor < size }) {
                                            spawnWorker()
                                        }
                                    }
                                    break
                                } catch (ce: CancellationException) {
                                    throw ce
                                } catch (err: Throwable) {
                                    lastError = err
                                    if (err is LanTransfer.LanFailure) {
                                        err.awaitProbe()
                                        continue
                                    }
                                    routes.reportFailure(ep)
                                    concurrency.onChunkError(totalBytes = downloadedBytes.get())
                                    if (attempt < RETRY_DELAYS_MS.size) {
                                        delay(RETRY_DELAYS_MS[attempt])
                                    }
                                }
                            }
                            if (!ok) throw lastError ?: IOException("Chunk download failed")
                        }
                    } finally {
                        if (!retired && activeWorkers.decrementAndGet() == 0) discovery?.cancel()
                    }
                }
            }

            synchronized(spawnLock) {
                for (i in 0 until initialWorkers) spawnWorker()
            }
        }

        if (downloadedBytes.get() != size) throw IOException("Incomplete download")
        emit(force = true)
        Pair(compressedFlag.get(), peakWorkers.get())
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
     * Downloads a file straight into a pending `MediaStore.Downloads` entry on
     * Android Q+ (zero temporary file, zero post-download copy of multi-GB files),
     * cleanly falling back to a temporary `.part` file + copy on older Android or
     * non-seekable providers.
     */
    suspend fun downloadToPublicDownloads(
        context: Context,
        file: ShelfFile,
        endpoints: List<String>,
        onProgress: (TransferProgressEvent) -> Unit,
    ): DownloadResult = withContext(Dispatchers.IO) {
        val finalName = if (file.isFolder) {
            if (file.name.endsWith(".zip", true)) file.name else "${file.name}.zip"
        } else {
            file.name.ifBlank { "download" }
        }
        val mimeType = if (file.isFolder) "application/zip" else file.mimeType.ifBlank { "application/octet-stream" }

        if (!file.isFolder && file.size > 0L && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val directResult = tryDownloadDirectToMediaStore(
                context = context,
                file = file,
                endpoints = endpoints,
                displayName = finalName,
                mimeType = mimeType,
                onProgress = onProgress,
            )
            if (directResult != null) return@withContext directResult
        }

        val dlCache = File(context.cacheDir, "downloads").apply { mkdirs() }
        val partFile = File(dlCache, "${file.id}-${System.currentTimeMillis()}.part")
        try {
            val (compressed, parallelCount) = downloadToFile(file, endpoints, partFile, onProgress)
            val savedUri = publishToDownloads(
                context = context,
                sourceFile = partFile,
                displayName = finalName,
                mimeType = mimeType,
            )
            DownloadResult(savedUri = savedUri, compressed = compressed, parallelCount = parallelCount)
        } finally {
            partFile.delete()
        }
    }

    private suspend fun tryDownloadDirectToMediaStore(
        context: Context,
        file: ShelfFile,
        endpoints: List<String>,
        displayName: String,
        mimeType: String,
        onProgress: (TransferProgressEvent) -> Unit,
    ): DownloadResult? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/WaterDrop")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val itemUri = runCatching {
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        }.getOrNull() ?: return null

        val pfd = runCatching { resolver.openFileDescriptor(itemUri, "rw") }.getOrNull()
        if (pfd == null) {
            runCatching { resolver.delete(itemUri, null, null) }
            return null
        }

        val seekable = runCatching {
            Os.lseek(pfd.fileDescriptor, 0L, OsConstants.SEEK_CUR)
            true
        }.getOrDefault(false)
        if (!seekable) {
            runCatching { pfd.close() }
            runCatching { resolver.delete(itemUri, null, null) }
            return null
        }

        return try {
            val (compressed, parallelCount) = pfd.use { fd ->
                runCatching { Os.ftruncate(fd.fileDescriptor, file.size) }
                FileOutputStream(fd.fileDescriptor).use { fos ->
                    downloadToChannel(file, endpoints, fos.channel, onProgress)
                }
            }
            val publish = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(itemUri, publish, null, null)
            DownloadResult(savedUri = itemUri.toString(), compressed = compressed, parallelCount = parallelCount)
        } catch (err: Throwable) {
            runCatching { resolver.delete(itemUri, null, null) }
            throw err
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

        val routes = EndpointSelector(endpoints)
        var missingRanges = listOf(0L to totalSize)
        var initialCompleted = 0L
        if (resume) {
            // Recomputing adaptive chunk boundaries without the acknowledged
            // ranges could overlap data already present on the PC.
            val status = uploadStatus(routes, uploadId)
            if (status.optBoolean("deleted")) return@withContext UploadResult(deleted = true)
            if (status.optBoolean("completed")) {
                onProgress(TransferProgressEvent(totalSize, totalSize, 0.0, 0L, 1, false))
                return@withContext UploadResult()
            }
            if (status.getBoolean("exists")) {
                if (status.optLong("totalSize") != totalSize) throw IOException("Upload size changed")
                val (gaps, done) = computeMissingRanges(totalSize, status.getJSONArray("received"))
                missingRanges = gaps
                initialCompleted = done
            }
        }

        val enableCompression = probeChannelCompressible(channel, totalSize, displayName, resolvedMime)
        val routeCap = if (isServeRoute(routes.pick())) MAX_SERVE_WORKERS else MAX_WORKERS
        val maxWorkers = when {
            totalSize < 4L * 1024L * 1024L -> min(4, routeCap)
            totalSize < 16L * 1024L * 1024L -> min(8, routeCap)
            else -> routeCap
        }
        val initialWorkers = when {
            totalSize < 4L * 1024L * 1024L -> min(2, maxWorkers)
            else -> min(INITIAL_WORKERS, maxWorkers)
        }

        val speedTracker = SpeedTracker()
        val concurrency = AdaptiveConcurrency(initialWorkers, maxWorkers)
        val completedBytes = AtomicLong(initialCompleted)
        val acknowledgedPerStream = AtomicLong(0)
        val inFlight = ConcurrentHashMap<Int, Long>()
        val compressedAny = AtomicBoolean(false)
        val deletedFlag = AtomicBoolean(false)
        val confirmed = AtomicBoolean(false)
        val refreshPlan = AtomicBoolean(false)
        val activeWorkers = AtomicInteger(0)
        val peakWorkers = AtomicInteger(initialWorkers)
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
                    parallelCount = max(1, activeWorkers.get()),
                    compressed = compressedAny.get(),
                )
            )
        }

        val lan = createLocalRoute(bulkClient, routes.pick(), uploadId, "upload")
        data class UploadChunkTask(val id: Int, val start: Long, val length: Long)

        fun hasRemainingRanges(): Boolean = synchronized(rangeLock) {
            while (rangeIdx < missingRanges.size && rangeCursor >= missingRanges[rangeIdx].second) {
                rangeIdx += 1
                if (rangeIdx < missingRanges.size) rangeCursor = missingRanges[rangeIdx].first
            }
            rangeIdx < missingRanges.size
        }

        fun nextTask(): UploadChunkTask? = synchronized(rangeLock) {
            if (deletedFlag.get() || confirmed.get() || refreshPlan.get()) return null
            while (rangeIdx < missingRanges.size && rangeCursor >= missingRanges[rangeIdx].second) {
                rangeIdx += 1
                if (rangeIdx < missingRanges.size) rangeCursor = missingRanges[rangeIdx].first
            }
            if (rangeIdx >= missingRanges.size) return null
            val remainingInRange = missingRanges[rangeIdx].second - rangeCursor
            val requested = computeAdaptiveChunkSize(
                remaining = remainingInRange,
                totalSize = initialRemaining,
                allocatedCount = allocatedId,
                activeWorkers = max(1, activeWorkers.get()),
                // Bytes queued in OkHttp can run far ahead of a narrow link.
                speedBps = acknowledgedPerStream.get().takeIf { it > 0 }?.let {
                    it.toDouble() * max(1, activeWorkers.get())
                } ?: speedTracker.getSpeed(),
                isParallel = true,
                isUpload = true,
            )
            // Gzip needs the input and output in memory, unlike a binary stream.
            val len = lan.limitChunk(if (enableCompression) min(requested, 1024L * 1024) else requested)
            val task = UploadChunkTask(id = allocatedId++, start = rangeCursor, length = len)
            rangeCursor += len
            task
        }

        suspend fun sendChunkOnce(task: UploadChunkTask, baseUrl: String, readBuf: ByteArray) {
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
                            val step = min(64 * 1024, wireBytes.size - offset)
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
                // Stream directly from FileChannel using the worker's reusable 256 KB buffer!
                object : RequestBody() {
                    override fun contentType() = mediaType
                    override fun contentLength() = task.length
                    override fun writeTo(sink: BufferedSink) {
                        var readPos = task.start
                        var sent = 0L
                        val bb = ByteBuffer.wrap(readBuf)
                        while (sent < task.length) {
                            val toRead = min(readBuf.size.toLong(), task.length - sent).toInt()
                            bb.clear()
                            bb.limit(toRead)
                            val n = channel.read(bb, readPos)
                            if (n <= 0) throw IOException("Unexpected EOF reading upload chunk")
                            sink.write(readBuf, 0, n)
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

            lan.execute(reqBuilder.build(), task.length) { res ->
                if (res.code == 409) {
                    refreshPlan.set(true)
                    return@execute
                }
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                val json = runCatching { JSONObject(text) }.getOrNull()
                if (json?.optBoolean("deleted", false) == true) {
                    deletedFlag.set(true)
                } else if (json?.optJSONArray("files")?.optJSONObject(0)?.optString("id") == uploadId) {
                    confirmed.set(true)
                }
            }
        }

        emit(force = true)

        suspend fun sendRanges() = coroutineScope {
            val discovery = if (initialRemaining >= 16L * 1024 * 1024) {
                launch(Dispatchers.IO) { lan.maintain() }
            } else null
            val spawnLock = Any()

            fun spawnWorker() {
                val nowActive = activeWorkers.incrementAndGet()
                peakWorkers.accumulateAndGet(nowActive, ::max)
                launch(Dispatchers.IO) {
                    var retired = false
                    val readBuf = ByteArray(STREAM_BUFFER_BYTES)
                    try {
                        while (isActive) {
                            // Reserve retirement atomically so a simultaneous drop in
                            // concurrency cannot retire every worker.
                            synchronized(spawnLock) {
                                if (activeWorkers.get() > concurrency.targetWorkers()) {
                                    activeWorkers.decrementAndGet()
                                    retired = true
                                }
                            }
                            if (retired) break
                            val task = nextTask() ?: break
                            var lastError: Throwable? = null
                            var ok = false
                            for (attempt in 0..RETRY_DELAYS_MS.size) {
                                if (!isActive) throw CancellationException("Cancelled")
                                val ep = routes.pick()
                                try {
                                    val startedAt = System.nanoTime()
                                    sendChunkOnce(task, ep, readBuf)
                                    if (refreshPlan.get()) {
                                        inFlight.remove(task.id)
                                        return@launch
                                    }
                                    val elapsed = max(1L, System.nanoTime() - startedAt)
                                    val rate = task.length * 1_000_000_000L / elapsed
                                    acknowledgedPerStream.updateAndGet { previous ->
                                        if (previous == 0L || rate < previous) rate else (previous * 3 + rate) / 4
                                    }
                                    routes.reportSuccess(ep)
                                    inFlight.remove(task.id)
                                    completedBytes.addAndGet(task.length)
                                    emit()
                                    ok = true
                                    val desired = concurrency.onChunkComplete(completedBytes.get() - initialCompleted)
                                    synchronized(spawnLock) {
                                        while (activeWorkers.get() < desired && hasRemainingRanges()) {
                                            spawnWorker()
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
                                    if (err is LanTransfer.LanFailure) {
                                        err.awaitProbe()
                                        continue
                                    }
                                    routes.reportFailure(ep)
                                    concurrency.onChunkError(totalBytes = completedBytes.get() - initialCompleted)
                                    if (attempt < RETRY_DELAYS_MS.size) {
                                        delay(RETRY_DELAYS_MS[attempt])
                                    }
                                }
                            }
                            if (!ok) throw lastError ?: IOException("Chunk upload failed")
                        }
                    } finally {
                        if (!retired && activeWorkers.decrementAndGet() == 0) discovery?.cancel()
                    }
                }
            }

            synchronized(spawnLock) {
                for (i in 0 until initialWorkers) spawnWorker()
            }
        }

        var round = 0
        while (true) {
            sendRanges()
            if (!refreshPlan.get() || confirmed.get() || deletedFlag.get()) break
            // Another attempt may have committed a different boundary. Wait
            // for our current writers before obtaining the replacement plan.
            if (round >= RETRY_DELAYS_MS.size) throw IOException("Conflicting upload ranges")
            delay(RETRY_DELAYS_MS[round++])
            val status = uploadStatus(routes, uploadId)
            if (status.optBoolean("deleted")) return@withContext UploadResult(deleted = true)
            if (status.optBoolean("completed")) {
                confirmed.set(true)
                break
            }
            if (!status.getBoolean("exists") || status.optLong("totalSize") != totalSize) {
                throw IOException("Upload session changed")
            }
            val (gaps, done) = computeMissingRanges(totalSize, status.getJSONArray("received"))
            missingRanges = gaps
            initialCompleted = done
            completedBytes.set(done)
            rangeIdx = 0
            rangeCursor = gaps.firstOrNull()?.first ?: totalSize
            refreshPlan.set(false)
        }

        if (!deletedFlag.get() && !confirmed.get()) {
            // A sequence of partial acknowledgments (e.g. after a PC restart)
            // does not mean that the file has been committed.
            val status = uploadStatus(routes, uploadId, requireCommit = true)
            deletedFlag.set(status.optBoolean("deleted"))
        }
        if (!deletedFlag.get()) completedBytes.set(totalSize)
        emit(force = true)
        UploadResult(
            deleted = deletedFlag.get(),
            compressed = compressedAny.get(),
            parallelCount = peakWorkers.get(),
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

    private suspend fun uploadStatus(
        routes: EndpointSelector,
        id: String,
        requireCommit: Boolean = false,
    ): JSONObject {
        var error: Exception? = null
        var attempt = 0
        var retries = RETRY_DELAYS_MS.size
        while (attempt <= retries) {
            if (attempt > 0) delay(RETRY_DELAYS_MS.getOrElse(attempt - 1) { 3000L })
            attempt++
            val endpoint = routes.pick()
            val req = Request.Builder()
                .url(WaterDropApi.joinUrl(endpoint, "api/uploads/$id/status"))
                .header("Cache-Control", "no-store").build()
            val status = try {
                bulkClient.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) throw IOException("Upload status HTTP ${res.code}")
                    JSONObject(res.body?.string().orEmpty())
                }
            } catch (e: IOException) {
                error = e
                routes.reportFailure(endpoint)
                continue
            }
            routes.reportSuccess(endpoint)
            if (status.optBoolean("completed") || status.optBoolean("deleted")) return status
            if (status.optBoolean("finalizing")) {
                retries = RETRY_DELAYS_MS.size + 10
            } else if (!requireCommit && status.has("exists")) return status
        }
        throw IOException("Could not confirm upload status. Retry to resume.", error)
    }

    private fun computeMissingRanges(
        totalSize: Long,
        received: JSONArray,
    ): Pair<List<Pair<Long, Long>>, Long> {
        val intervals = mutableListOf<Pair<Long, Long>>()
        for (i in 0 until received.length()) {
            val pair = received.getJSONArray(i)
            val s = pair.getLong(0)
            val len = pair.getLong(1)
            if (s < 0 || len <= 0 || len > totalSize - s) throw IOException("Invalid upload range")
            intervals.add(s to (s + len))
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
