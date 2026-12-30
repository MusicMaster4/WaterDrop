package dev.jubarte.waterdrop.data

import dev.jubarte.waterdrop.model.FolderChild
import dev.jubarte.waterdrop.model.PairedServer
import dev.jubarte.waterdrop.model.PendingUpload
import dev.jubarte.waterdrop.model.ProbeResult
import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.transfer.TransferHttpClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resumeWithException

data class ShelfSnapshot(
    val files: List<ShelfFile>,
    val pending: List<PendingUpload>,
    val shareLimit: Int = 1,
)

private fun JSONObject.safeLink(): String? {
    val raw = optString("linkUrl")
    if (!raw.startsWith("https://") && !raw.startsWith("http://")) return null
    val url = raw.toHttpUrlOrNull() ?: return null
    return url.toString().takeIf { url.username.isEmpty() && url.password.isEmpty() }
}

sealed interface ShelfResult {
    data class Loaded(val server: PairedServer, val snapshot: ShelfSnapshot) : ShelfResult
    data object ListUnavailable : ShelfResult
    data object Unreachable : ShelfResult
}

sealed class SseEvent {
    data object FilesChanged : SseEvent()
    data class UploadProgress(val id: String, val receivedBytes: Long, val totalSize: Long) : SseEvent()
    data object NetworkChanged : SseEvent()
}

class WaterDropApi(
    private val client: OkHttpClient = TransferHttpClient.apiClient,
    private val sseClient: OkHttpClient = TransferHttpClient.sseClient,
) {

    private val lastDirectUpgradeCheckMs = AtomicLong(0L)

    private val probeClient: OkHttpClient by lazy {
        client.newBuilder()
            .callTimeout(5, TimeUnit.SECONDS)
            .connectTimeout(3500, TimeUnit.MILLISECONDS)
            .readTimeout(3500, TimeUnit.MILLISECONDS)
            .build()
    }

    /**
     * Probes every advertised endpoint concurrently and selects the fastest path
     * (preferring Direct Tailnet HTTP over WireGuard for zero-proxy max speed).
     */
    suspend fun resolveBestServer(parsed: ParsedPairing): PairedServer? = coroutineScope {
        val candidates = parsed.candidateEndpoints()
        if (candidates.isEmpty()) return@coroutineScope null

        val probes = candidates.map { (url, label) ->
            async(Dispatchers.IO) { probeEndpoint(url, label) }
        }.awaitAll().filterNotNull()

        if (probes.isEmpty()) return@coroutineScope null

        // Prefer Direct HTTP over WireGuard (no Go reverse proxy, no TLS overhead),
        // then Direct HTTPS, then Serve fallback, breaking ties by latency.
        val priority = mapOf("Direct" to 0, "HTTPS" to 1, "Serve" to 2)
        val best = probes.minWith(
            compareBy<ProbeResult> { priority[it.transportLabel] ?: 9 }.thenBy { it.latencyMs }
        )

        // Discover any additional direct URLs from /api/info if reachable.
        val info = withContext(Dispatchers.IO) {
            runCatching { fetchNetworkDiscovery(best.baseUrl) }.getOrNull()
        }
        val directUrl = info?.first ?: parsed.directUrl
        val httpsUrls = (info?.second.orEmpty() + parsed.httpsUrls).distinct()
        val serveUrl = info?.third ?: parsed.serveUrl

        PairedServer(
            name = best.hostName.ifBlank { parsed.name },
            directUrl = directUrl,
            httpsUrls = httpsUrls,
            serveUrl = serveUrl,
            activeUrl = best.baseUrl,
            transportLabel = best.transportLabel,
        )
    }

    suspend fun probeEndpoint(baseUrl: String, label: String): ProbeResult? = withContext(Dispatchers.IO) {
        val startMs = System.currentTimeMillis()
        runCatching {
            val request = Request.Builder().url(joinUrl(baseUrl, "api/ping")).build()
            probeClient.newCall(request).execute().use { res ->
                if (!res.isSuccessful) return@use null
                val body = res.body?.string().orEmpty()
                val json = runCatching { JSONObject(body) }.getOrNull()
                if (json?.optBoolean("ok", false) != true) return@use null
                ProbeResult(
                    baseUrl = baseUrl,
                    transportLabel = label,
                    hostName = json.optString("host", ""),
                    serverVersion = json.optString("version", ""),
                    latencyMs = (System.currentTimeMillis() - startMs).coerceAtLeast(1L),
                )
            }
        }.getOrNull()
    }

    private fun fetchNetworkDiscovery(baseUrl: String): Triple<String?, List<String>, String?>? {
        val request = Request.Builder().url(joinUrl(baseUrl, "api/info")).get().build()
        return probeClient.newCall(request).execute().use { res ->
            if (!res.isSuccessful) return@use null
            val json = JSONObject(res.body?.string().orEmpty())
            val net = json.optJSONObject("network") ?: return@use null
            val direct = net.optString("directUrl").takeUnless { net.isNull("directUrl") || it.isBlank() }
            val httpsList = buildList {
                val arr = net.optJSONArray("httpsDirectUrls") ?: JSONArray()
                for (i in 0 until arr.length()) {
                    val u = arr.optString(i, "")
                    if (u.isNotBlank()) add(u)
                }
            }
            val serve = if (net.optBoolean("servePathConfigured", false)) {
                net.optString("serveUrl").takeUnless { net.isNull("serveUrl") || it.isBlank() }
            } else {
                null
            }
            Triple(direct, httpsList, serve)
        }
    }

    // A failed list request alone says nothing about PC reachability. Check
    // the paired routes and only switch once the new route serves a valid list.
    // When running on a slower fallback (Serve/HTTPS), opportunistically check
    // whether Direct HTTP over WireGuard (including Tailscale TCP Serve) has
    // become reachable and upgrade transparently.
    suspend fun refreshShelf(server: PairedServer): ShelfResult = coroutineScope {
        suspend fun load(candidate: PairedServer): ShelfResult.Loaded? = try {
            ShelfResult.Loaded(candidate, fetchFiles(candidate.activeUrl))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }

        load(server)?.let { loaded ->
            if (server.transportLabel != "Direct") {
                val now = System.currentTimeMillis()
                val prev = lastDirectUpgradeCheckMs.get()
                if ((prev == 0L || now - prev >= DIRECT_UPGRADE_COOLDOWN_MS) &&
                    lastDirectUpgradeCheckMs.compareAndSet(prev, now)
                ) {
                    val discovered = if (server.directUrl.isNullOrBlank()) {
                        withContext(Dispatchers.IO) { runCatching { fetchNetworkDiscovery(server.activeUrl) }.getOrNull() }
                    } else {
                        null
                    }
                    val directUrl = server.directUrl?.takeIf { it.isNotBlank() } ?: discovered?.first
                    if (!directUrl.isNullOrBlank() && directUrl != server.activeUrl) {
                        if (probeEndpoint(directUrl, "Direct") != null) {
                            val upgraded = server.copy(
                                directUrl = directUrl,
                                httpsUrls = (server.httpsUrls + discovered?.second.orEmpty()).distinct(),
                                serveUrl = server.serveUrl ?: discovered?.third,
                                activeUrl = directUrl,
                                transportLabel = "Direct",
                            )
                            load(upgraded)?.let { return@coroutineScope it }
                        }
                    }
                }
            }
            return@coroutineScope loaded
        }
        val routes = ParsedPairing(server.name, server.directUrl, server.httpsUrls, server.serveUrl)
            .candidateEndpoints() + (server.activeUrl to server.transportLabel)
        val reachable = routes.distinctBy { it.first }.map { (url, label) ->
            async { probeEndpoint(url, label) }
        }.awaitAll().filterNotNull()
        if (reachable.isEmpty()) return@coroutineScope ShelfResult.Unreachable

        // Retry the current route last in case a proxy can ping but cannot list.
        val priority = mapOf("Direct" to 0, "HTTPS" to 1, "Serve" to 2)
        val ordered = reachable.sortedWith(
            compareBy<ProbeResult> { it.baseUrl == server.activeUrl }
                .thenBy { priority[it.transportLabel] ?: 9 }
                .thenBy { it.latencyMs }
        )
        for (route in ordered) {
            val candidate = server.copy(activeUrl = route.baseUrl, transportLabel = route.transportLabel)
            load(candidate)?.let {
                if (route.transportLabel != "Direct") {
                    lastDirectUpgradeCheckMs.set(System.currentTimeMillis())
                }
                return@coroutineScope it
            }
        }
        ShelfResult.ListUnavailable
    }

    suspend fun fetchFiles(baseUrl: String): ShelfSnapshot = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(joinUrl(baseUrl, "api/files"))
            .header("Cache-Control", "no-store")
            .get()
            .build()
        val call = client.newCall(req)
        call.timeout().timeout(12, TimeUnit.SECONDS)
        call.execute().use { res ->
            if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
            val json = JSONObject(res.body?.string().orEmpty())
            val filesJson = json.getJSONArray("files")
            val pendingJson = json.optJSONArray("pending") ?: JSONArray()

            val files = buildList {
                for (i in 0 until filesJson.length()) {
                    val f = filesJson.getJSONObject(i)
                    val childrenJson = f.optJSONArray("files") ?: JSONArray()
                    val children = buildList {
                        for (j in 0 until childrenJson.length()) {
                            val c = childrenJson.getJSONObject(j)
                            add(
                                FolderChild(
                                    id = c.getString("id"),
                                    linkUrl = c.safeLink(),
                                    name = c.optString("name", "unnamed"),
                                    mimeType = c.optString("mimeType", "application/octet-stream"),
                                    size = c.optLong("size", 0L),
                                    sha256 = c.optString("sha256", ""),
                                )
                            )
                        }
                    }
                    add(
                        ShelfFile(
                            id = f.getString("id"),
                            kind = f.optString("kind", "file"),
                            name = f.optString("name", "unnamed"),
                            mimeType = f.optString("mimeType", "application/octet-stream"),
                            size = f.optLong("size", 0L),
                            sha256 = f.optString("sha256", ""),
                            createdAt = f.optLong("createdAt", 0L),
                            expiresAt = f.optLong("expiresAt", 0L),
                            downloads = f.optInt("downloads", 0),
                            itemCount = f.optInt("itemCount", children.size),
                            children = children,
                            linkUrl = f.safeLink(),
                        )
                    )
                }
            }

            val pending = buildList {
                for (i in 0 until pendingJson.length()) {
                    val p = pendingJson.getJSONObject(i)
                    add(
                        PendingUpload(
                            id = p.getString("id"),
                            name = p.optString("name", "Incoming file"),
                            size = p.optLong("size", 0L),
                            receivedBytes = p.optLong("receivedBytes", 0L),
                            createdAt = p.optLong("createdAt", 0L),
                        )
                    )
                }
            }

            ShelfSnapshot(files, pending, json.optJSONObject("settings")?.optInt("shareLimit", 1) ?: 1)
        }
    }

    private val shareClient by lazy {
        client.newBuilder().readTimeout(120, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false).followRedirects(false).build()
    }

    private suspend fun shareRequest(baseUrl: String, id: String, method: String, body: String = "{}") =
        withContext(Dispatchers.IO) {
            val req = Request.Builder().url(joinUrl(baseUrl, "api/shares/$id"))
                .header("X-WaterDrop-Share", "1")
                .method(method, body.toRequestBody(JSON_MEDIA_TYPE)).build()
            shareClient.newCall(req).await().use { res ->
                val json = runCatching { JSONObject(res.body?.string().orEmpty()) }.getOrNull()
                if (json?.optBoolean("pending") == true) throw SharePendingException()
                if (!res.isSuccessful || json == null) {
                    throw IOException("Check the PC connection and update WaterDrop on the PC.")
                }
                json
            }
        }

    // Closing the dialog must also drop the request, or the PC would create a
    // link that nobody receives.
    private suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                cont.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                cont.resume(response) { _, value, _ -> value.close() }
            }
        })
    }

    private class SharePendingException : IOException("The external address is still being published")

    // The PC keeps the same tunnel between requests, so asking again resumes the wait.
    suspend fun createLink(baseUrl: String, id: String, onSlow: () -> Unit = {}): String {
        var response: JSONObject? = null
        while (response == null) {
            try {
                response = shareRequest(baseUrl, id, "POST")
            } catch (_: SharePendingException) {
                onSlow()
                delay(1000)
            }
        }
        val raw = response.getString("url")
        val url = raw.toHttpUrlOrNull()
        if (url == null || !url.isHttps || !url.host.endsWith(".trycloudflare.com") || url.fragment.isNullOrBlank()) {
            throw IOException("Invalid external link")
        }
        return raw
    }

    suspend fun revokeLinks(baseUrl: String, id: String) {
        shareRequest(baseUrl, id, "DELETE")
    }

    suspend fun saveShareLimit(baseUrl: String, limit: Int) {
        shareRequest(baseUrl, "limit", "PATCH", JSONObject().put("limit", limit).toString())
    }

    suspend fun createFolder(baseUrl: String, name: String? = null): String = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            if (!name.isNullOrBlank()) put("name", name)
        }.toString().toRequestBody(JSON_MEDIA_TYPE)
        val req = Request.Builder()
            .url(joinUrl(baseUrl, "api/folders"))
            .post(payload)
            .build()
        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
            val json = JSONObject(res.body?.string().orEmpty())
            json.getJSONObject("folder").getString("id")
        }
    }

    suspend fun renameEntry(baseUrl: String, file: ShelfFile, newName: String) = withContext(Dispatchers.IO) {
        val path = if (file.isFolder) "api/folders/${file.id}" else "api/files/${file.id}"
        val payload = JSONObject().put("name", newName).toString().toRequestBody(JSON_MEDIA_TYPE)
        val req = Request.Builder().url(joinUrl(baseUrl, path)).patch(payload).build()
        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
        }
    }

    suspend fun deleteFile(baseUrl: String, id: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(joinUrl(baseUrl, "api/files/$id")).delete().build()
        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
        }
    }

    suspend fun clearAll(baseUrl: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(joinUrl(baseUrl, "api/files")).delete().build()
        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
        }
    }

    suspend fun cancelUpload(baseUrl: String, id: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(joinUrl(baseUrl, "api/uploads/$id")).delete().build()
        runCatching { client.newCall(req).execute().close() }
    }

    suspend fun fetchTextPreview(baseUrl: String, id: String): String = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(joinUrl(baseUrl, "api/files/$id/preview"))
            .header("Cache-Control", "no-store")
            .get()
            .build()
        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
            res.body?.string().orEmpty()
        }
    }

    /**
     * Connects to the server's SSE stream (`api/events`) and emits live file &
     * upload-progress updates, reconnecting automatically on hiccups.
     */
    suspend fun observeEvents(baseUrl: String, onEvent: (SseEvent) -> Unit) = withContext(Dispatchers.IO) {
        while (currentCoroutineContext().isActive) {
            try {
                val req = Request.Builder()
                    .url(joinUrl(baseUrl, "api/events"))
                    .header("Accept", "text/event-stream")
                    .get()
                    .build()
                val call = sseClient.newCall(req)
                // Closing the socket unblocks readUtf8Line when the screen stops or switches routes.
                val closer = launch(start = CoroutineStart.UNDISPATCHED) {
                    try {
                        awaitCancellation()
                    } finally {
                        call.cancel()
                    }
                }
                try {
                    call.execute().use { res ->
                        if (!res.isSuccessful) throw IOException("SSE HTTP ${res.code}")
                        val source = res.body?.source() ?: throw IOException("Empty SSE body")
                        var currentEvent = ""
                        val dataBuilder = StringBuilder()

                        while (currentCoroutineContext().isActive) {
                            val line = source.readUtf8Line() ?: break
                            when {
                                line.isEmpty() -> {
                                    if (currentEvent.isNotEmpty() && dataBuilder.isNotEmpty()) {
                                        dispatchSse(currentEvent, dataBuilder.toString(), onEvent)
                                    }
                                    currentEvent = ""
                                    dataBuilder.setLength(0)
                                }
                                line.startsWith("event:") -> currentEvent = line.substring(6).trim()
                                line.startsWith("data:") -> {
                                    if (dataBuilder.isNotEmpty()) dataBuilder.append('\n')
                                    dataBuilder.append(line.substring(5).trim())
                                }
                            }
                        }
                    }
                } finally {
                    closer.cancel()
                }
            } catch (_: Exception) {
                // Reconnect softly on temporary drop.
            }
            delay(2500)
        }
    }

    private fun dispatchSse(event: String, data: String, onEvent: (SseEvent) -> Unit) {
        when (event) {
            "files" -> onEvent(SseEvent.FilesChanged)
            "network" -> onEvent(SseEvent.NetworkChanged)
            "upload-progress" -> {
                runCatching {
                    val obj = JSONObject(data)
                    val id = obj.optString("id", "")
                    if (id.isNotBlank()) {
                        onEvent(
                            SseEvent.UploadProgress(
                                id = id,
                                receivedBytes = obj.optLong("receivedBytes", 0L),
                                totalSize = obj.optLong("totalSize", 0L),
                            )
                        )
                    }
                }
            }
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private const val DIRECT_UPGRADE_COOLDOWN_MS = 60_000L

        fun joinUrl(baseUrl: String, relative: String): String {
            val root = if (baseUrl.endsWith("/")) baseUrl else "$baseUrl/"
            return root + relative.trimStart('/')
        }
    }
}
