package dev.jubarte.waterdrop

import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.transfer.EndpointSelector
import dev.jubarte.waterdrop.transfer.TurboTransferEngine
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.Random
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

class TurboTransferEngineTest {

    @Test
    fun parallelDiskStreamingDownloadMatchesBytesExactlyWithGzip() = runTest {
        val text = buildString {
            repeat(60_000) { i -> append("row=$i,waterdrop=native-android-turbo-stream\n") }
        }.toByteArray(Charsets.UTF_8)

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(400)
                val offset = url.queryParameter("offset")?.toInt() ?: return MockResponse().setResponseCode(400)
                val length = url.queryParameter("length")?.toInt() ?: return MockResponse().setResponseCode(400)
                val slice = text.copyOfRange(offset, offset + length)
                val gz = ByteArrayOutputStream().apply {
                    GZIPOutputStream(this).use { it.write(slice) }
                }.toByteArray()
                return MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Encoding", "gzip")
                    .addHeader("X-WaterDrop-Compressed", "1")
                    .setBody(Buffer().write(gz))
            }
        }
        server.start()
        val target = File.createTempFile("wd-dl-test-", ".txt")
        try {
            val engine = TurboTransferEngine()
            val file = ShelfFile(
                id = "11111111-1111-4111-8111-111111111111",
                kind = "file",
                name = "report.txt",
                mimeType = "text/plain",
                size = text.size.toLong(),
                sha256 = sha256(text),
                createdAt = 0L,
                expiresAt = Long.MAX_VALUE,
                downloads = 0,
            )
            var lastLoaded = 0L
            val (compressed, workers) = engine.downloadToFile(
                file = file,
                endpoints = listOf(server.url("/drop/").toString()),
                targetFile = target,
            ) { ev ->
                lastLoaded = ev.loadedBytes
            }
            assertTrue(compressed)
            assertTrue(workers >= 2)
            assertEquals(text.size.toLong(), lastLoaded)
            assertArrayEquals(text, target.readBytes())
        } finally {
            target.delete()
            server.shutdown()
        }
    }

    @Test
    fun parallelChunkUploadReassemblesExactBinaryAndCompressedData() = runTest {
        val raw = ByteArray(1_600_000)
        Random(42L).nextBytes(raw)
        val receivedChunks = ConcurrentHashMap<Int, ByteArray>()

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val offset = request.getHeader("X-WaterDrop-Chunk-Offset")?.toInt() ?: 0
                val encoding = request.getHeader("X-WaterDrop-Chunk-Encoding")
                val bodyBytes = request.body.readByteArray()
                val decoded = if (encoding == "gzip") {
                    GZIPInputStream(bodyBytes.inputStream()).use { it.readBytes() }
                } else {
                    bodyBytes
                }
                receivedChunks[offset] = decoded
                return MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"ok":true}""")
            }
        }
        server.start()
        val srcFile = File.createTempFile("wd-up-test-", ".mp4")
        try {
            srcFile.writeBytes(raw)
            val engine = TurboTransferEngine()
            val result = engine.uploadFile(
                uploadId = "22222222-2222-4222-8222-222222222222",
                sourceFile = srcFile,
                displayName = "clip.mp4",
                mimeType = "video/mp4",
                folderId = null,
                endpoints = listOf(server.url("/drop/").toString()),
            ) {}
            assertTrue(result.parallelCount >= 2)
            val assembled = ByteArray(raw.size)
            for ((offset, bytes) in receivedChunks) {
                System.arraycopy(bytes, 0, assembled, offset, bytes.size)
            }
            assertArrayEquals(raw, assembled)
        } finally {
            srcFile.delete()
            server.shutdown()
        }
    }

    @Test
    fun endpointSelectorStartsOnPrimaryAndFailsOverOnlyAfterErrors() {
        val routes = EndpointSelector(listOf("serve", "direct", "https", "serve"))
        assertEquals("serve", routes.pick())
        assertEquals("serve", routes.pick())
        routes.reportFailure("serve")
        assertEquals("direct", routes.pick())
        routes.reportFailure("direct")
        assertEquals("https", routes.pick())
        routes.reportFailure("https")
        // Every route failed once: go back to the verified primary, never a fixed "last" route.
        assertEquals("serve", routes.pick())
        routes.reportSuccess("serve")
        assertEquals("serve", routes.pick())
    }

    @Test
    fun parallelUploadKeepsEveryChunkOnTheWorkingRoute() = runTest {
        // Mirrors a phone connected over Serve while the advertised Direct route
        // is unreachable: no chunk may be parked on the dead route.
        val raw = ByteArray(612_000)
        Random(7L).nextBytes(raw)
        val receivedChunks = ConcurrentHashMap<Int, ByteArray>()

        val good = MockWebServer()
        good.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val offset = request.getHeader("X-WaterDrop-Chunk-Offset")?.toInt() ?: 0
                receivedChunks[offset] = request.body.readByteArray()
                return MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
            }
        }
        val dead = MockWebServer()
        dead.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                MockResponse().setResponseCode(503)
        }
        good.start()
        dead.start()
        val srcFile = File.createTempFile("wd-up-route-", ".jpg")
        try {
            srcFile.writeBytes(raw)
            TurboTransferEngine().uploadFile(
                uploadId = "33333333-3333-4333-8333-333333333333",
                sourceFile = srcFile,
                displayName = "Screenshot.jpg",
                mimeType = "image/jpeg",
                folderId = null,
                endpoints = listOf(
                    good.url("/drop/").toString(),
                    dead.url("/drop/").toString(),
                ),
            ) {}
            assertTrue("expected a multi-chunk upload", receivedChunks.size >= 2)
            assertEquals(0, dead.requestCount)
            val assembled = ByteArray(raw.size)
            for ((offset, bytes) in receivedChunks) {
                System.arraycopy(bytes, 0, assembled, offset, bytes.size)
            }
            assertArrayEquals(raw, assembled)
        } finally {
            srcFile.delete()
            good.shutdown()
            dead.shutdown()
        }
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
