package dev.jubarte.waterdrop.model

data class PairedServer(
    val name: String,
    val directUrl: String?,
    val httpsUrls: List<String>,
    val serveUrl: String?,
    val activeUrl: String,
    val transportLabel: String, // "Direct", "HTTPS", "Serve"
) {
    fun allEndpoints(): List<String> =
        buildList {
            if (activeUrl.isNotBlank()) add(activeUrl)
            if (!directUrl.isNullOrBlank()) add(directUrl)
            addAll(httpsUrls.filter { it.isNotBlank() })
            if (!serveUrl.isNullOrBlank()) add(serveUrl)
        }.distinct()
}

data class FolderChild(
    val id: String,
    val name: String,
    val mimeType: String,
    val size: Long,
    val sha256: String,
    val linkUrl: String? = null,
)

data class ShelfFile(
    val id: String,
    val kind: String, // "file" or "folder"
    val name: String,
    val mimeType: String,
    val size: Long,
    val sha256: String,
    val createdAt: Long,
    val expiresAt: Long,
    val downloads: Int,
    val itemCount: Int = 0,
    val children: List<FolderChild> = emptyList(),
    val linkUrl: String? = null,
) {
    val isFolder: Boolean get() = kind == "folder"
    val isImage: Boolean get() = !isFolder && mimeType.startsWith("image/", ignoreCase = true)
    val isVideo: Boolean get() = !isFolder && mimeType.startsWith("video/", ignoreCase = true)
    val isAudio: Boolean get() = !isFolder && mimeType.startsWith("audio/", ignoreCase = true)
    val isPdf: Boolean get() = !isFolder && (mimeType.equals("application/pdf", true) || name.endsWith(".pdf", true))
    val isText: Boolean
        get() {
            if (isFolder) return false
            val lower = name.lowercase()
            return mimeType.startsWith("text/", true) ||
                mimeType.equals("application/json", true) ||
                mimeType.equals("application/xml", true) ||
                lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".json") ||
                lower.endsWith(".csv") || lower.endsWith(".log") || lower.endsWith(".xml") ||
                lower.endsWith(".js") || lower.endsWith(".ts") || lower.endsWith(".py") ||
                lower.endsWith(".kt") || lower.endsWith(".java") || lower.endsWith(".yml") ||
                lower.endsWith(".yaml")
        }
}

data class PendingUpload(
    val id: String,
    val name: String,
    val size: Long,
    val receivedBytes: Long,
    val createdAt: Long,
)

enum class TransferKind { DOWNLOAD, UPLOAD }

enum class TransferStatus { ACTIVE, DONE, ERROR, CANCELLED }

data class TransferItem(
    val id: String,
    val fileId: String? = null,
    val kind: TransferKind,
    val name: String,
    val totalBytes: Long,
    val loadedBytes: Long = 0L,
    val speedBps: Double = 0.0,
    val etaSeconds: Long = 0L,
    val parallelCount: Int = 1,
    val compressed: Boolean = false,
    val status: TransferStatus = TransferStatus.ACTIVE,
    val errorMessage: String? = null,
    val savedUri: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
) {
    val progressFraction: Float
        get() = when {
            status == TransferStatus.DONE -> 1f
            totalBytes <= 0L -> 0f
            else -> (loadedBytes.toDouble() / totalBytes.toDouble()).toFloat().coerceIn(0f, 0.996f)
        }

    val progressPercent: Double
        get() = (progressFraction * 100.0)
}

sealed class UpdateState {
    data object Idle : UpdateState()
    data object Checking : UpdateState()
    data class UpToDate(val currentVersion: String) : UpdateState()
    data class Available(
        val currentVersion: String,
        val latestVersion: String,
        val apkUrl: String,
        val apkSize: Long,
        val releaseNotes: String,
    ) : UpdateState()

    data class Downloading(
        val latestVersion: String,
        val loadedBytes: Long,
        val totalBytes: Long,
    ) : UpdateState()

    data class ReadyToInstall(
        val latestVersion: String,
        val apkFilePath: String,
    ) : UpdateState()

    data class Error(val message: String) : UpdateState()
}

data class ProbeResult(
    val baseUrl: String,
    val transportLabel: String,
    val hostName: String,
    val serverVersion: String,
    val latencyMs: Long,
)
