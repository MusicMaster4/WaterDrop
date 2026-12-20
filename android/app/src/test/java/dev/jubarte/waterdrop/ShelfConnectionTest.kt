package dev.jubarte.waterdrop

import dev.jubarte.waterdrop.data.PairingParser
import dev.jubarte.waterdrop.data.ShelfResult
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.PairedServer
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ShelfConnectionTest {
    private val api = WaterDropApi()

    private fun MockWebServer.paired(serve: String? = null): PairedServer {
        val direct = url("/drop/").toString()
        return PairedServer("PC", direct, emptyList(), serve, direct, "Direct")
    }

    private fun ping() = MockResponse().setBody("""{"ok":true,"host":"PC"}""")
    private fun files() = MockResponse().setBody("""{"files":[{"id":"1","name":"note.txt"}]}""")
    private fun unavailable() = MockResponse().setResponseCode(503)

    @Test
    fun linksUseWebDestinationsAndShareSettingsComeFromPc() = runBlocking {
        MockWebServer().use { pc ->
            pc.enqueue(MockResponse().setBody("""{
                "settings":{"shareLimit":4},
                "files":[
                    {"id":"a","linkUrl":"https://example.com/test?x=1#id"},
                    {"id":"b","linkUrl":"file:///tmp/not-a-link"},
                    {"id":"c","linkUrl":"https://user@example.com/"}
                ]
            }"""))
            val result = api.refreshShelf(pc.paired()) as ShelfResult.Loaded
            assertEquals(4, result.snapshot.shareLimit)
            assertEquals("https://example.com/test?x=1#id", result.snapshot.files[0].linkUrl)
            assertEquals(null, result.snapshot.files[1].linkUrl)
            assertEquals(null, result.snapshot.files[2].linkUrl)
        }
    }

    @Test
    fun shareAndRevokeAreExplicitPrivateActions() = runBlocking {
        MockWebServer().use { pc ->
            val base = pc.paired().activeUrl
            val url = "https://test.trycloudflare.com/#sample"
            pc.enqueue(MockResponse().setBody("""{"limit":2}"""))
            pc.enqueue(MockResponse().setResponseCode(201).setBody("""{"url":"$url"}"""))
            pc.enqueue(MockResponse().setBody("""{"ok":true}"""))
            api.saveShareLimit(base, 2)
            assertEquals(url, api.createLink(base, "a"))
            api.revokeLinks(base, "a")
            assertEquals("PATCH", pc.takeRequest().method)
            val create = pc.takeRequest()
            assertEquals("POST", create.method)
            assertEquals("/drop/api/shares/a", create.path)
            assertEquals("1", create.getHeader("X-WaterDrop-Share"))
            assertEquals("DELETE", pc.takeRequest().method)
        }
    }

    @Test
    fun workingRouteOnlyNeedsOneRequest() = runBlocking {
        MockWebServer().use { pc ->
            pc.enqueue(files())
            val result = api.refreshShelf(pc.paired()) as ShelfResult.Loaded
            assertEquals("note.txt", result.snapshot.files.single().name)
            assertEquals(1, pc.requestCount)
        }
    }

    @Test
    fun transientFailureRecoversWithoutChangingRoute() = runBlocking {
        MockWebServer().use { pc ->
            pc.enqueue(unavailable())
            pc.enqueue(ping())
            pc.enqueue(files())
            val server = pc.paired()
            val result = api.refreshShelf(server) as ShelfResult.Loaded
            assertEquals(server, result.server)
            assertEquals("/drop/api/files", pc.takeRequest().path)
            assertEquals("/drop/api/ping", pc.takeRequest().path)
            assertEquals("/drop/api/files", pc.takeRequest().path)
        }
    }

    @Test
    fun invalidListDoesNotMeanPcIsOfflineOrShelfIsEmpty() = runBlocking {
        MockWebServer().use { pc ->
            pc.enqueue(MockResponse().setBody("{}"))
            pc.enqueue(ping())
            pc.enqueue(MockResponse().setBody("not JSON"))
            assertEquals(ShelfResult.ListUnavailable, api.refreshShelf(pc.paired()))
        }
    }

    @Test
    fun failingDirectListCanSwitchToWorkingServeEvenWhenBothPing() = runBlocking {
        MockWebServer().use { pc ->
            MockWebServer().use { proxy ->
                pc.enqueue(unavailable())
                pc.enqueue(ping())
                proxy.enqueue(ping())
                proxy.enqueue(files())
                val alternate = proxy.url("/drop/").toString()
                val result = api.refreshShelf(pc.paired(alternate)) as ShelfResult.Loaded
                assertEquals("Serve", result.server.transportLabel)
                assertEquals(alternate, result.server.activeUrl)
                assertEquals(alternate, result.server.allEndpoints().first())
                assertEquals("note.txt", result.snapshot.files.single().name)
            }
        }
    }

    @Test
    fun reportsUnreachableWhenNoRouteRespondsAndRecoversOnNextRefresh() = runBlocking {
        MockWebServer().use { pc ->
            pc.enqueue(unavailable())
            pc.enqueue(unavailable())
            pc.enqueue(files())
            val server = pc.paired()
            assertEquals(ShelfResult.Unreachable, api.refreshShelf(server))
            assertTrue(api.refreshShelf(server) is ShelfResult.Loaded)
        }
    }

    @Test
    fun discoveryKeepsFallbackAndIgnoresNullNetworkFields() = runBlocking {
        MockWebServer().use { pc ->
            pc.enqueue(ping())
            pc.enqueue(MockResponse().setBody(
                """{"network":{"directUrl":null,"httpsDirectUrls":["https://pc:4433/drop/"],"servePathConfigured":true,"serveUrl":null}}"""
            ))
            val url = pc.url("/drop/").toString()
            val server = api.resolveBestServer(PairingParser.parse(url)!!)!!
            assertEquals(listOf(url, "https://pc:4433/drop/"), server.allEndpoints())
        }
    }

    @Test
    fun serveConnectionOpportunisticallyUpgradesWhenDirectBecomesReachable() = runBlocking {
        MockWebServer().use { direct ->
            MockWebServer().use { serve ->
                serve.enqueue(files())
                direct.enqueue(ping())
                direct.enqueue(files())
                val directUrl = direct.url("/drop/").toString()
                val serveUrl = serve.url("/drop/").toString()
                val pairedOnServe = PairedServer(
                    name = "PC",
                    directUrl = directUrl,
                    httpsUrls = emptyList(),
                    serveUrl = serveUrl,
                    activeUrl = serveUrl,
                    transportLabel = "Serve",
                )
                val result = WaterDropApi().refreshShelf(pairedOnServe) as ShelfResult.Loaded
                assertEquals("Direct", result.server.transportLabel)
                assertEquals(directUrl, result.server.activeUrl)
                assertEquals("note.txt", result.snapshot.files.single().name)
            }
        }
    }
}
