package dev.jubarte.waterdrop.transfer

import dev.jubarte.waterdrop.data.WaterDropApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.Proxy
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume

/**
 * Compare completed payload over elapsed wall time, including parallel
 * requests only once in the time denominator. A HEAD response alone can be
 * fast even when local client-to-client traffic is heavily rate limited.
 */
internal class RouteSample {
    private class Window {
        var first = Long.MAX_VALUE
        var last = Long.MIN_VALUE
        var bytes = 0L
        fun rate() = bytes.toDouble() / (last - first).coerceAtLeast(1)
    }

    private val paired = Window()
    private val local = Window()
    @Volatile var preferPaired = false
        private set
    @Volatile var sampled = false
        private set

    @Synchronized
    fun record(isLocal: Boolean, bytes: Long, start: Long, end: Long) {
        if (sampled || bytes <= 0L) return
        val window = if (isLocal) local else paired
        window.first = minOf(window.first, start)
        window.last = maxOf(window.last, end)
        window.bytes += bytes
        if (local.bytes >= 2L * 1024 * 1024) {
            // Require a substantial difference so TLS warmup or an uneven
            // first wave cannot eject a healthy route over small variations.
            preferPaired = paired.bytes >= 512 * 1024 && local.rate() < paired.rate() * 0.60
            sampled = true
        }
    }
}

/**
 * One transfer, one capability. Discovery runs alongside the first normal chunks.
 * Override only DNS: OkHttp still verifies the certificate chain, hostname and a
 * public-key pin received via the paired Tailscale connection.
 */
internal class LanTransfer(
    private val client: OkHttpClient,
    private val base: String,
    private val id: String,
    private val direction: String,
    private val resolveLocal: (List<String>) -> List<InetAddress> = ::localAddresses,
) {
    private data class Route(
        val origin: HttpUrl,
        val client: OkHttpClient,
        val token: String,
        val renewedAt: Long,
        val recovery: CompletableDeferred<Unit> = CompletableDeferred(),
    )

    // Keep the successful address for all chunks in this grant. OkHttp keys
    // its pool on Dns equality. Use a new identity for each probe, so recovery
    // cannot pick a stale socket from the same group that just disconnected.
    private class PeerDns(val host: String, val ip: InetAddress) : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            if (hostname != host) throw UnknownHostException(hostname)
            return listOf(ip)
        }
    }

    private val sample = RouteSample()
    private val route = AtomicReference<Route?>()

    fun limitChunk(bytes: Long): Long =
        if (route.get() != null && !sample.sampled) minOf(bytes, 512L * 1024) else bytes

    private val lostRoute = Channel<Route>(Channel.CONFLATED)

    /** Refresh tickets off the data path. Each outage gets a single shared
     * probe, so a group of reset sockets does not trigger a burst of handshakes. */
    suspend fun maintain() {
        if (!discover()) return
        var retries = 0
        while (true) {
            // Grants last two minutes. Renew early on the private control route.
            val lost = withTimeoutOrNull(90_000L) { lostRoute.receive() }
            if (sample.preferPaired || (lost != null && retries++ >= 2)) {
                lost?.recovery?.complete(Unit)
                return
            }
            try {
                if (lost != null) delay(if (retries == 1) 100L else 300L)
                if (!discover()) {
                    if (lost == null || retries >= 2) return
                    delay(200L)
                    if (!discover()) return
                }
            } finally {
                lost?.recovery?.complete(Unit)
            }
        }
    }

    suspend fun discover(): Boolean {
        val url = base.toHttpUrlOrNull() ?: return false
        if (!isTailnetHost(url)) return false
        return withContext(Dispatchers.IO) {
            // Cancelling a coroutine alone doesn't wake a blocking OkHttp read.
            // Register before execute(), including the gap between two probes.
            suspendCancellableCoroutine<Boolean> { continuation ->
                val pending = AtomicReference<Call?>()
                continuation.invokeOnCancellation { pending.get()?.cancel() }
                val found = try {
                    negotiate { call ->
                        pending.set(call)
                        continuation.context.ensureActive()
                    }
                } catch (_: Exception) {
                    null
                }
                if (continuation.isActive) route.set(found)
                continuation.resume(found != null)
            }
        }
    }

    private fun negotiate(track: (Call) -> Unit = {}): Route? {
        val started = System.nanoTime()
        val control = client.newBuilder()
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .callTimeout(1200, TimeUnit.MILLISECONDS)
            .build()
        val request = Request.Builder()
            .url(WaterDropApi.joinUrl(base, "api/lan-transfer"))
            .header("X-WaterDrop-Transfer-Id", id)
            .header("X-WaterDrop-Direction", direction)
            .post(ByteArray(0).toRequestBody())
            .build()
        val ticket = control.newCall(request).also(track).execute().use {
            if (!it.isSuccessful) return null
            JSONObject(it.body?.string() ?: return null)
        }
        val host = ticket.getString("host").lowercase()
        if (!tailnetDns.matches(host)) return null
        if (tailnetDns.matches(request.url.host) && host != request.url.host) return null
        val origin = HttpUrl.Builder().scheme("https").host(host).port(ticket.getInt("port"))
            .encodedPath("/drop/").build()
        val token = ticket.getString("token")
        val candidates = ticket.getJSONArray("addresses")
        val ips = resolveLocal(List(candidates.length()) { candidates.getString(it) })
        if (ips.isEmpty()) return null

        val local = client.newBuilder()
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .retryOnConnectionFailure(false)
            .certificatePinner(CertificatePinner.Builder().add(host, ticket.getString("pin")).build())
            .connectTimeout(800, TimeUnit.MILLISECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .writeTimeout(5, TimeUnit.SECONDS)
        val probe = Request.Builder().url(origin.resolve("api/ping")!!).head()
            .header("X-WaterDrop-Ticket", token).build()

        // A PC may advertise Ethernet, Wi-Fi and stale virtual adapters.
        // Divide one time budget among all matching candidates.
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(1500)
        for ((index, ip) in ips.withIndex()) {
            val budget = (deadline - System.nanoTime()) / (ips.size - index)
            if (budget <= 0) break
            val peer = local.dns(PeerDns(host, ip)).build()
            val call = peer.newCall(probe).also(track)
            call.timeout().timeout(budget, TimeUnit.NANOSECONDS)
            try {
                call.execute().use {
                    if (it.isSuccessful) return Route(origin, peer, token, started)
                }
            } catch (_: IOException) {
                // The next address must pass a fresh TLS and ticket check.
            }
        }
        return null
    }

    fun execute(request: Request, bytes: Long = 0, consume: (Response) -> Unit) {
        val started = System.nanoTime()
        val active = route.get()?.takeIf {
            !sample.preferPaired && started - it.renewedAt < TimeUnit.SECONDS.toNanos(115)
        }
        if (active != null) {
            val url = active.origin.newBuilder()
                .encodedPath("/drop/api/" + request.url.encodedPath.substringAfterLast("/api/"))
                .encodedQuery(request.url.encodedQuery).build()
            val localRequest = request.newBuilder().url(url)
                .header("X-WaterDrop-Ticket", active.token).build()
            try {
                active.client.newCall(localRequest).execute().use {
                    if (!it.isSuccessful) throw IOException("LAN HTTP ${it.code}")
                    consume(it)
                }
                sample.record(true, bytes, started, System.nanoTime())
                return
            } catch (e: IOException) {
                if (route.compareAndSet(active, null)) lostRoute.trySend(active)
                throw LanFailure(e, active.recovery)
            }
        }
        client.newCall(request).execute().use(consume)
        if (!sample.sampled) sample.record(false, bytes, started, System.nanoTime())
    }

    class LanFailure(cause: IOException, private val recovery: CompletableDeferred<Unit>) : IOException(cause) {
        // Let a fast reconnect win before moving several large requests to a
        // narrow link. The fallback stays available if the peer has left Wi-Fi.
        suspend fun awaitProbe() {
            withTimeoutOrNull(1_000L) { recovery.await() }
        }
    }

    companion object {
        private val tailnetDns = Regex("""[a-z0-9-]+\.[a-z0-9-]+\.ts\.net""")

        internal fun isTailnetHost(url: HttpUrl): Boolean {
            if (url.isHttps && tailnetDns.matches(url.host)) return true
            val bytes = ipv4(url.host)?.address ?: return false
            return bytes[0].toInt() == 100 && bytes[1].toInt() in 64..127
        }

        private fun localAddresses(candidates: List<String>): List<InetAddress> {
            val interfaces = NetworkInterface.getNetworkInterfaces().toList()
                .flatMap { nic ->
                    // An interface can disappear while Android changes networks.
                    try {
                        if (nic.isUp && !nic.isLoopback && !nic.isPointToPoint) nic.interfaceAddresses else emptyList()
                    } catch (_: java.net.SocketException) {
                        emptyList()
                    }
                }
            return candidates.mapNotNull { address ->
                val ip = ipv4(address) ?: return@mapNotNull null
                if (!ip.isSiteLocalAddress) return@mapNotNull null
                ip.takeIf {
                    interfaces.any { nic -> sameSubnet(ip, nic.address, nic.networkPrefixLength.toInt()) }
                }
            }.distinct()
        }

        private fun ipv4(raw: String): InetAddress? {
            val parts = raw.split('.')
            if (parts.size != 4) return null
            val bytes = ByteArray(4) { i ->
                val n = parts[i].toIntOrNull() ?: return null
                if (n !in 0..255 || n.toString() != parts[i]) return null
                n.toByte()
            }
            return InetAddress.getByAddress(bytes)
        }

        internal fun sameSubnet(peer: InetAddress, local: InetAddress, prefix: Int): Boolean {
            if (local !is Inet4Address || peer !is Inet4Address || prefix !in 1..32 || peer == local) return false
            val a = peer.address
            val b = local.address
            return (0 until prefix).all { bit ->
                val mask = 128 shr (bit % 8)
                (a[bit / 8].toInt() xor b[bit / 8].toInt()) and mask == 0
            }
        }
    }
}
