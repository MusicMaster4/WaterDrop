package dev.jubarte.waterdrop.data

import java.net.URI
import java.net.URLDecoder

data class ParsedPairing(
    val name: String,
    val directUrl: String?,
    val httpsUrls: List<String>,
    val serveUrl: String?,
) {
    fun candidateEndpoints(): List<Pair<String, String>> = buildList {
        if (!directUrl.isNullOrBlank()) add(directUrl to "Direct")
        httpsUrls.filter { it.isNotBlank() }.forEach { add(it to "HTTPS") }
        if (!serveUrl.isNullOrBlank()) add(serveUrl to "Serve")
    }.distinctBy { it.first }
}

object PairingParser {

    /**
     * Accepts:
     *  - `waterdrop://pair?v=1&name=MyPC&direct=http://100.x.y.z:41737/drop/&https=...&serve=...`
     *  - Direct IP / host URLs: `http://100.64.0.10:41737/drop/`, `100.64.0.10:41737`, `100.64.0.10`
     *  - Tailscale Serve HTTPS URLs: `https://my-pc.tail1234.ts.net/drop/`
     */
    fun parse(rawInput: String): ParsedPairing? {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) return null

        if (trimmed.startsWith("waterdrop://", ignoreCase = true)) {
            return parsePairUri(trimmed)
        }

        val normalized = normalizeHttpUrl(trimmed) ?: return null
        val uri = runCatching { URI(normalized) }.getOrNull() ?: return null
        val host = uri.host?.takeIf { it.isNotBlank() } ?: return null
        val isHttps = uri.scheme.equals("https", ignoreCase = true)
        val hasCustomPort = uri.port > 0 && uri.port != 443 && uri.port != 80

        return if (!isHttps) {
            ParsedPairing(
                name = host.substringBefore('.'),
                directUrl = normalized,
                httpsUrls = emptyList(),
                serveUrl = null,
            )
        } else if (hasCustomPort) {
            ParsedPairing(
                name = host.substringBefore('.'),
                directUrl = null,
                httpsUrls = listOf(normalized),
                serveUrl = null,
            )
        } else {
            ParsedPairing(
                name = host.substringBefore('.'),
                directUrl = null,
                httpsUrls = emptyList(),
                serveUrl = normalized,
            )
        }
    }

    private fun parsePairUri(raw: String): ParsedPairing? {
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        val query = uri.rawQuery ?: return null
        val params = parseQuery(query)
        val direct = params["direct"]?.let { normalizeHttpUrl(it) }
        val httpsList = params["https"]
            ?.split(",")
            ?.mapNotNull { normalizeHttpUrl(it) }
            ?.distinct()
            ?: emptyList()
        val serve = params["serve"]?.let { normalizeHttpUrl(it) }
        if (direct == null && httpsList.isEmpty() && serve == null) return null

        val fallbackHost = listOfNotNull(direct, httpsList.firstOrNull(), serve)
            .firstNotNullOfOrNull { runCatching { URI(it).host }.getOrNull() }
            ?.substringBefore('.')
            ?: "WaterDrop PC"
        val name = params["name"]?.trim()?.takeIf { it.isNotEmpty() } ?: fallbackHost

        return ParsedPairing(
            name = name,
            directUrl = direct,
            httpsUrls = httpsList,
            serveUrl = serve,
        )
    }

    fun normalizeHttpUrl(raw: String): String? {
        var value = raw.trim()
        if (value.isEmpty()) return null
        if (!value.startsWith("http://", ignoreCase = true) &&
            !value.startsWith("https://", ignoreCase = true)
        ) {
            val isIpOnly = Regex("""^\d{1,3}(\.\d{1,3}){3}(:\d+)?(/.*)?$""").matches(value)
            value = if (isIpOnly) {
                if (value.contains(":")) "http://$value" else "http://$value:41737/drop/"
            } else if (value.contains(":")) {
                "http://$value"
            } else {
                "https://$value/drop/"
            }
        }

        val uri = runCatching { URI(value) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.takeIf { it.isNotBlank() } ?: return null
        val portSegment = if (uri.port > 0) ":${uri.port}" else ""
        val rawPath = uri.path?.takeIf { it.isNotBlank() } ?: "/drop/"
        val normalizedPath = when {
            rawPath == "/" -> "/drop/"
            rawPath.endsWith("/") -> rawPath
            else -> "$rawPath/"
        }
        return "$scheme://$host$portSegment$normalizedPath"
    }

    private fun parseQuery(rawQuery: String): Map<String, String> {
        val result = LinkedHashMap<String, String>()
        for (pair in rawQuery.split("&")) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val rawKey = if (idx >= 0) pair.substring(0, idx) else pair
            val rawVal = if (idx >= 0) pair.substring(idx + 1) else ""
            val key = runCatching { URLDecoder.decode(rawKey, "UTF-8") }.getOrDefault(rawKey)
            val value = runCatching { URLDecoder.decode(rawVal, "UTF-8") }.getOrDefault(rawVal)
            if (key.isNotEmpty()) result[key] = value
        }
        return result
    }
}
