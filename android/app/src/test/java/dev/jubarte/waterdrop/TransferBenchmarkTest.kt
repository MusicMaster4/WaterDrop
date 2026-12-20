package dev.jubarte.waterdrop

import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.transfer.TurboTransferEngine
import dev.jubarte.waterdrop.transfer.LanTransfer
import dev.jubarte.waterdrop.transfer.TransferHttpClient
import okhttp3.tls.HandshakeCertificates
import java.net.InetAddress
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.util.Random
import java.util.UUID
import kotlin.system.measureNanoTime

/** Opt-in. Run with node scripts/benchmark-transfer.js from the project root. */
class TransferBenchmarkTest {
    // The benchmark uses loopback for both endpoints. The fixture certificate
    // is trusted only by this test client. Normal hostname and pin checks apply.
    private fun localEngine(cert: File): TurboTransferEngine {
        val leaf = cert.inputStream().use {
            CertificateFactory.getInstance("X.509").generateCertificate(it) as X509Certificate
        }
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(leaf).build()
        val client = TransferHttpClient.bulkClient.newBuilder()
            .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
            .addInterceptor { chain ->
                val request = chain.request()
                val target = if (request.url.host == "100.64.0.1") {
                    request.newBuilder().url(request.url.newBuilder().host("127.0.0.1").build()).build()
                } else request
                chain.proceed(target)
            }.build()
        return TurboTransferEngine(client) { http, base, id, direction ->
            LanTransfer(http, base, id, direction) { listOf(InetAddress.getByName("127.0.0.1")) }
        }
    }

    @Test
    fun roundTrip() {
        val plan = System.getenv("WATERDROP_BENCH_PLAN")
        assumeTrue(!plan.isNullOrBlank())
        val log = File(requireNotNull(System.getenv("WATERDROP_BENCH_RESULTS")))
        val source = File.createTempFile("waterdrop-source", ".mp4")
        val target = File.createTempFile("waterdrop-target", ".mp4")
        try {
            runBlocking {
                for (profile in requireNotNull(plan).split(",")) {
                    val (port, mib, label) = profile.split(":")
                    val base = "http://127.0.0.1:$port/drop/"
                    val id = UUID.randomUUID().toString()
                    val cert = System.getenv("WATERDROP_BENCH_CERT")?.takeIf { it.isNotEmpty() }
                    val engine = if (cert == null) TurboTransferEngine() else localEngine(File(cert))
                    val route = if (cert == null) base else base.replace("127.0.0.1", "100.64.0.1")
                    val hash = MessageDigest.getInstance("SHA-256")
                    val random = Random(42)
                    val buffer = ByteArray(1024 * 1024)
                    source.outputStream().use { output ->
                        repeat(mib.toInt()) {
                            random.nextBytes(buffer)
                            hash.update(buffer)
                            output.write(buffer)
                        }
                    }
                    val expected = hash.digest().joinToString("") { "%02x".format(it) }
                    val file = ShelfFile(id, "file", "test.mp4", "video/mp4", source.length(), expected, 0L, Long.MAX_VALUE, 0)
                    var peak = 0
                    fun report(direction: String, ns: Long) {
                        val seconds = ns / 1e9
                        log.appendText("$label,$mib,$direction,$seconds,${source.length() / seconds / 1e6},$peak\n")
                    }
                    val up = measureNanoTime {
                        peak = engine.uploadFile(id, source, file.name, file.mimeType, null, listOf(route)) {}.parallelCount
                    }
                    val stored = JSONObject(URL(base + "api/files").readText()).getJSONArray("files")
                    val entry = (0 until stored.length()).map { stored.getJSONObject(it) }.single { it.getString("id") == id }
                    assertEquals(expected, entry.getString("sha256"))
                    report("upload", up)
                    val down = measureNanoTime {
                        peak = engine.downloadToFile(file, listOf(route), target) {}.second
                    }
                    target.inputStream().use { input ->
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            hash.update(buffer, 0, count)
                        }
                    }
                    assertEquals(expected, hash.digest().joinToString("") { "%02x".format(it) })
                    report("download", down)
                    val delete = URL(base + "api/files/$id").openConnection() as java.net.HttpURLConnection
                    delete.requestMethod = "DELETE"
                    delete.inputStream.use { it.readBytes() }
                }
            }
        } finally {
            source.delete()
            target.delete()
        }
    }
}
