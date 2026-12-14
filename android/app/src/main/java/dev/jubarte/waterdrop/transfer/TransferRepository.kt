package dev.jubarte.waterdrop.transfer

import android.content.Context
import android.net.Uri
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.PairedServer
import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.model.TransferItem
import dev.jubarte.waterdrop.model.TransferKind
import dev.jubarte.waterdrop.model.TransferStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Application-scoped transfer coordinator so active uploads & downloads survive
 * configuration changes, screen lock, and app switching.
 */
object TransferRepository {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val engine = TurboTransferEngine()
    private val api = WaterDropApi()

    private val _transfers = MutableStateFlow<List<TransferItem>>(emptyList())
    val transfers: StateFlow<List<TransferItem>> = _transfers.asStateFlow()

    private val activeJobs = ConcurrentHashMap<String, Job>()
    private val retryActions = ConcurrentHashMap<String, () -> Unit>()

    fun startDownload(
        context: Context,
        server: PairedServer,
        file: ShelfFile,
        onComplete: () -> Unit = {},
    ) {
        val appContext = context.applicationContext
        val transferId = UUID.randomUUID().toString()
        val displayName = if (file.isFolder && !file.name.endsWith(".zip", true)) "${file.name}.zip" else file.name

        upsert(
            TransferItem(
                id = transferId,
                fileId = file.id,
                kind = TransferKind.DOWNLOAD,
                name = displayName,
                totalBytes = file.size,
                status = TransferStatus.ACTIVE,
            )
        )
        TransferForegroundService.startIfNeeded(appContext)

        retryActions[transferId] = {
            dismiss(transferId)
            startDownload(appContext, server, file, onComplete)
        }

        val job = scope.launch {
            try {
                val result = engine.downloadToPublicDownloads(
                    context = appContext,
                    file = file,
                    endpoints = server.allEndpoints(),
                ) { stats ->
                    updateItem(transferId) { current ->
                        current.copy(
                            loadedBytes = stats.loadedBytes,
                            totalBytes = if (stats.totalBytes > 0) stats.totalBytes else current.totalBytes,
                            speedBps = stats.speedBps,
                            etaSeconds = stats.etaSeconds,
                            parallelCount = stats.parallelCount,
                            compressed = stats.compressed,
                        )
                    }
                }
                retryActions.remove(transferId)
                updateItem(transferId) { current ->
                    current.copy(
                        loadedBytes = current.totalBytes,
                        status = TransferStatus.DONE,
                        savedUri = result.savedUri,
                        compressed = result.compressed,
                        parallelCount = result.parallelCount,
                        speedBps = 0.0,
                        etaSeconds = 0L,
                    )
                }
                onComplete()
                delay(3200)
                removeIfStatus(transferId, TransferStatus.DONE)
            } catch (_: CancellationException) {
                retryActions.remove(transferId)
                remove(transferId)
            } catch (err: Throwable) {
                updateItem(transferId) { current ->
                    current.copy(
                        status = TransferStatus.ERROR,
                        errorMessage = err.message ?: "Download failed",
                        speedBps = 0.0,
                    )
                }
            } finally {
                activeJobs.remove(transferId)
            }
        }
        activeJobs[transferId] = job
    }

    fun startUploadUri(
        context: Context,
        server: PairedServer,
        uri: Uri,
        folderId: String? = null,
        existingUploadId: String? = null,
        resume: Boolean = false,
        onComplete: () -> Unit = {},
    ) {
        val appContext = context.applicationContext
        val uploadId = existingUploadId ?: UUID.randomUUID().toString()
        val (name, size, mime) = queryUriMeta(appContext, uri)

        upsert(
            TransferItem(
                id = uploadId,
                kind = TransferKind.UPLOAD,
                name = name,
                totalBytes = size.coerceAtLeast(0L),
                status = TransferStatus.ACTIVE,
            )
        )
        TransferForegroundService.startIfNeeded(appContext)

        retryActions[uploadId] = {
            startUploadUri(appContext, server, uri, folderId, existingUploadId = uploadId, resume = true, onComplete = onComplete)
        }

        val job = scope.launch {
            try {
                val result = engine.uploadContentUri(
                    context = appContext,
                    uploadId = uploadId,
                    uri = uri,
                    displayName = name,
                    mimeType = mime,
                    knownSize = size,
                    folderId = folderId,
                    endpoints = server.allEndpoints(),
                    resume = resume,
                ) { stats ->
                    updateItem(uploadId) { current ->
                        current.copy(
                            loadedBytes = stats.loadedBytes,
                            totalBytes = if (stats.totalBytes > 0) stats.totalBytes else current.totalBytes,
                            speedBps = stats.speedBps,
                            etaSeconds = stats.etaSeconds,
                            parallelCount = stats.parallelCount,
                            compressed = stats.compressed,
                        )
                    }
                }
                retryActions.remove(uploadId)
                if (result.deleted) {
                    remove(uploadId)
                    onComplete()
                    return@launch
                }
                updateItem(uploadId) { current ->
                    current.copy(
                        loadedBytes = current.totalBytes,
                        status = TransferStatus.DONE,
                        compressed = result.compressed,
                        parallelCount = result.parallelCount,
                        speedBps = 0.0,
                        etaSeconds = 0L,
                    )
                }
                onComplete()
                delay(2400)
                removeIfStatus(uploadId, TransferStatus.DONE)
            } catch (_: CancellationException) {
                retryActions.remove(uploadId)
                remove(uploadId)
                api.cancelUpload(server.activeUrl, uploadId)
            } catch (err: Throwable) {
                updateItem(uploadId) { current ->
                    current.copy(
                        status = TransferStatus.ERROR,
                        errorMessage = err.message ?: "Upload paused",
                        speedBps = 0.0,
                    )
                }
            } finally {
                activeJobs.remove(uploadId)
            }
        }
        activeJobs[uploadId] = job
    }

    fun startUploadText(
        context: Context,
        server: PairedServer,
        text: String,
        onComplete: () -> Unit = {},
    ) {
        val appContext = context.applicationContext
        val uploadId = UUID.randomUUID().toString()
        val firstLine = text.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: "Text"
        val safeBase = firstLine.replace(Regex("""[<>:"/\\|?*\u0000-\u001f]"""), "_").take(42).ifBlank { "Text" }
        val fileName = "$safeBase.txt"
        val bytes = text.toByteArray(Charsets.UTF_8)

        upsert(
            TransferItem(
                id = uploadId,
                kind = TransferKind.UPLOAD,
                name = fileName,
                totalBytes = bytes.size.toLong(),
                status = TransferStatus.ACTIVE,
            )
        )
        TransferForegroundService.startIfNeeded(appContext)

        val job = scope.launch {
            try {
                engine.uploadBytes(
                    uploadId = uploadId,
                    bytes = bytes,
                    displayName = fileName,
                    mimeType = "text/plain; charset=utf-8",
                    folderId = null,
                    endpoints = server.allEndpoints(),
                ) { stats ->
                    updateItem(uploadId) { current ->
                        current.copy(
                            loadedBytes = stats.loadedBytes,
                            totalBytes = stats.totalBytes,
                            speedBps = stats.speedBps,
                            etaSeconds = stats.etaSeconds,
                            compressed = stats.compressed,
                        )
                    }
                }
                updateItem(uploadId) { it.copy(loadedBytes = it.totalBytes, status = TransferStatus.DONE, speedBps = 0.0) }
                onComplete()
                delay(2000)
                removeIfStatus(uploadId, TransferStatus.DONE)
            } catch (_: CancellationException) {
                remove(uploadId)
            } catch (err: Throwable) {
                updateItem(uploadId) {
                    it.copy(status = TransferStatus.ERROR, errorMessage = err.message ?: "Upload failed", speedBps = 0.0)
                }
            } finally {
                activeJobs.remove(uploadId)
            }
        }
        activeJobs[uploadId] = job
    }

    fun cancel(transferId: String) {
        retryActions.remove(transferId)
        val job = activeJobs.remove(transferId)
        if (job != null) {
            job.cancel()
        } else {
            remove(transferId)
        }
    }

    fun retry(transferId: String) {
        retryActions[transferId]?.invoke()
    }

    fun dismiss(transferId: String) {
        retryActions.remove(transferId)
        activeJobs.remove(transferId)?.cancel()
        remove(transferId)
    }

    private fun upsert(item: TransferItem) {
        _transfers.update { current ->
            (current.filterNot { it.id == item.id } + item).sortedBy { it.createdAt }
        }
    }

    private fun updateItem(id: String, transform: (TransferItem) -> TransferItem) {
        _transfers.update { current ->
            current.map { if (it.id == id) transform(it) else it }
        }
    }

    private fun remove(id: String) {
        _transfers.update { current -> current.filterNot { it.id == id } }
    }

    private fun removeIfStatus(id: String, status: TransferStatus) {
        _transfers.update { current -> current.filterNot { it.id == id && it.status == status } }
    }
}
