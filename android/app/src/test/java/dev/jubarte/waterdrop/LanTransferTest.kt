package dev.jubarte.waterdrop

import dev.jubarte.waterdrop.transfer.LanTransfer
import dev.jubarte.waterdrop.transfer.RouteSample
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.EventListener
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.UUID
import java.util.concurrent.TimeUnit

class LanTransferTest {
    @Test
    fun slowLocalPathLosesOnlyAfterEnoughPayloadHasArrived() {
        val sample = RouteSample()
        repeat(4) { sample.record(false, 256 * 1024L, 0, 100) }
        repeat(3) { sample.record(true, 512 * 1024L, 100, 800) }
        assertFalse(sample.sampled)
        sample.record(true, 512 * 1024L, 100, 900)
        assertTrue(sample.preferPaired)

        val fast = RouteSample()
        fast.record(false, 1024 * 1024L, 0, 100)
        fast.record(true, 2 * 1024 * 1024L, 100, 180)
        assertTrue(fast.sampled)
        assertFalse(fast.preferPaired)
    }

    @Test
    fun discoveryIsRestrictedToTheTailnetAndMatchingPrefixes() {
        assertTrue(LanTransfer.isTailnetHost("https://pc.test.ts.net/drop/".toHttpUrl()))
        assertTrue(LanTransfer.isTailnetHost("http://100.64.0.1:41737/drop/".toHttpUrl()))
        assertFalse(LanTransfer.isTailnetHost("http://pc.test.ts.net/".toHttpUrl()))
        assertFalse(LanTransfer.isTailnetHost("https://pc.test.ts.net.example.org/".toHttpUrl()))
        assertFalse(LanTransfer.isTailnetHost("http://100.128.0.1/".toHttpUrl()))
        val peer = InetAddress.getByName("192.168.1.12")
        val local = InetAddress.getByName("192.168.1.222")
        assertTrue(LanTransfer.sameSubnet(peer, local, 24))
        assertFalse(LanTransfer.sameSubnet(peer, local, 25))
        assertFalse(LanTransfer.sameSubnet(peer, peer, 24))
    }

    @Test
    fun cancellingDiscoveryClosesThePendingDirectControlRequest() = runBlocking {
        val control = MockWebServer()
        control.start()
        try {
            control.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
            // A configured HTTP proxy must not see the ticket response.
            val client = OkHttpClient.Builder()
                .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", control.port)))
                .addInterceptor { chain ->
                    val req = chain.request()
                    chain.proceed(req.newBuilder().url(control.url(req.url.encodedPath)).build())
                }
                .addNetworkInterceptor { chain ->
                    assertEquals(Proxy.NO_PROXY, chain.connection()!!.route().proxy)
                    chain.proceed(chain.request())
                }.build()
            val lan = LanTransfer(client, "http://100.64.0.1/drop/", UUID.randomUUID().toString(), "upload")
            val discovery = launch(Dispatchers.IO) { lan.discover() }
            assertNotNull(control.takeRequest(3, TimeUnit.SECONDS))
            withTimeout(800) { discovery.cancelAndJoin() }
            assertTrue(discovery.isCancelled)
        } finally {
            control.shutdown()
        }
    }

    @Test
    fun pinnedLocalTransferFallsBackWithoutSendingTicketOrFollowingRedirect() {
        val host = "desktop.test.ts.net"
        val leaf = HeldCertificate.Builder().addSubjectAlternativeName(host).build()
        val tls = HandshakeCertificates.Builder().heldCertificate(leaf).build()
        val trusted = HandshakeCertificates.Builder().addTrustedCertificate(leaf.certificate).build()
        val local = MockWebServer()
        local.useHttps(tls.sslSocketFactory(), false)
        val reachable = InetAddress.getByName("127.0.0.1")
        local.start(reachable, 0)
        val control = MockWebServer()
        control.start()
        try {
            val id = UUID.randomUUID().toString()
            val base = "http://100.64.0.1/drop/"
            var probes = 0
            val resolved = mutableListOf<List<InetAddress>>()
            val client = OkHttpClient.Builder()
                .sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager)
                .eventListener(object : EventListener() {
                    override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
                        if (domainName == host) resolved.add(inetAddressList)
                    }
                })
                .addInterceptor { chain ->
                    val req = chain.request()
                    if (req.method == "HEAD" && ++probes == 1) throw IOException("Offline adapter")
                    val target = if (req.url.host == "100.64.0.1") {
                        req.newBuilder().url(control.url(req.url.encodedPath)).build()
                    } else req
                    chain.proceed(target)
                }.build()
            val ticket = """{"host":"$host","port":${local.port},"pin":"${CertificatePinner.pin(leaf.certificate)}",
                "addresses":["192.168.1.2","192.168.1.1"],"token":"private-token"}"""
            control.enqueue(MockResponse().setBody(ticket))
            local.enqueue(MockResponse())
            local.enqueue(MockResponse().setBody("data"))
            local.enqueue(MockResponse().setResponseCode(302).setHeader("Location", control.url("/unexpected")))
            control.enqueue(MockResponse().setBody("fallback"))
            var addresses = listOf(InetAddress.getByName("127.0.0.2"), reachable)
            val lan = LanTransfer(client, base, id, "download") { addresses }
            runBlocking { lan.discover() }
            assertEquals(2, probes)
            assertEquals(listOf(listOf(reachable)), resolved)
            val path = "api/files/$id/chunk?offset=7&length=4"
            val request = Request.Builder().url(base + path).build()
            lan.execute(request) { assertEquals("data", it.body!!.string()) }
            assertEquals("HEAD", local.takeRequest().method)
            val chunk = local.takeRequest()
            assertEquals("/drop/$path", chunk.path)
            assertEquals("private-token", chunk.getHeader("X-WaterDrop-Ticket"))
            assertThrows(LanTransfer.LanFailure::class.java) { lan.execute(request) {} }
            lan.execute(request) { assertEquals("fallback", it.body!!.string()) }
            assertEquals(2, control.requestCount)
            assertEquals(id, control.takeRequest().getHeader("X-WaterDrop-Transfer-Id"))
            assertNull(control.takeRequest().getHeader("X-WaterDrop-Ticket"))

            // Even when the previous connection is still in the idle pool, a
            // recovery probe must open a fresh connection to the same address.
            assertEquals("GET", local.takeRequest().method)
            addresses = listOf(reachable)
            control.enqueue(MockResponse().setBody(ticket.replace("private-token", "fresh-token")))
            local.enqueue(MockResponse())
            assertTrue(runBlocking { lan.discover() })
            val probe = local.takeRequest()
            assertEquals("HEAD", probe.method)
            assertEquals(0, probe.sequenceNumber)
            assertEquals("fresh-token", probe.getHeader("X-WaterDrop-Ticket"))
        } finally {
            local.shutdown()
            control.shutdown()
        }
    }
}
