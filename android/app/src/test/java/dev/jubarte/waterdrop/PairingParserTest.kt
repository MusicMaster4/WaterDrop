package dev.jubarte.waterdrop

import dev.jubarte.waterdrop.data.PairingParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class PairingParserTest {

    @Test
    fun parsesWaterDropPairUriWithDirectAndFallbacks() {
        val raw =
            "waterdrop://pair?v=1&name=Desktop-PC&direct=http%3A%2F%2F100.64.10.20%3A41737%2Fdrop%2F&https=https%3A%2F%2Fpc.tail.ts.net%3A41843%2Fdrop%2F%2Chttps%3A%2F%2Fpc.tail.ts.net%3A41844%2Fdrop%2F&serve=https%3A%2F%2Fpc.tail.ts.net%2Fdrop%2F"
        val parsed = PairingParser.parse(raw)
        assertNotNull(parsed)
        assertEquals("Desktop-PC", parsed!!.name)
        assertEquals("http://100.64.10.20:41737/drop/", parsed.directUrl)
        assertEquals(
            listOf(
                "https://pc.tail.ts.net:41843/drop/",
                "https://pc.tail.ts.net:41844/drop/",
            ),
            parsed.httpsUrls,
        )
        assertEquals("https://pc.tail.ts.net/drop/", parsed.serveUrl)
        assertEquals("Direct", parsed.candidateEndpoints().first().second)
    }

    @Test
    fun parsesBareTailnetIpToDefaultDirectPort() {
        val parsed = PairingParser.parse("100.77.5.12")
        assertNotNull(parsed)
        assertEquals("http://100.77.5.12:41737/drop/", parsed!!.directUrl)
    }

    @Test
    fun rejectsEmptyInput() {
        assertNull(PairingParser.parse("   "))
    }
}
