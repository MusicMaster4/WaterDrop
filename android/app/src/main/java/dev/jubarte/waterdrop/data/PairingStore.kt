package dev.jubarte.waterdrop.data

import android.content.Context
import dev.jubarte.waterdrop.model.PairedServer
import org.json.JSONArray
import org.json.JSONObject

class PairingStore(context: Context) {

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): PairedServer? {
        val raw = prefs.getString(KEY_SERVER, null) ?: return null
        return runCatching {
            val obj = JSONObject(raw)
            val httpsArray = obj.optJSONArray("httpsUrls") ?: JSONArray()
            val httpsUrls = buildList {
                for (i in 0 until httpsArray.length()) {
                    val v = httpsArray.optString(i, "")
                    if (v.isNotBlank()) add(v)
                }
            }
            val active = obj.optString("activeUrl", "")
            if (active.isBlank()) return null
            PairedServer(
                name = obj.optString("name", "WaterDrop PC"),
                directUrl = obj.optString("directUrl", "").takeIf { it.isNotBlank() },
                httpsUrls = httpsUrls,
                serveUrl = obj.optString("serveUrl", "").takeIf { it.isNotBlank() },
                activeUrl = active,
                transportLabel = obj.optString("transportLabel", "Direct"),
            )
        }.getOrNull()
    }

    fun save(server: PairedServer) {
        val obj = JSONObject().apply {
            put("name", server.name)
            put("directUrl", server.directUrl ?: "")
            put("httpsUrls", JSONArray(server.httpsUrls))
            put("serveUrl", server.serveUrl ?: "")
            put("activeUrl", server.activeUrl)
            put("transportLabel", server.transportLabel)
        }
        prefs.edit().putString(KEY_SERVER, obj.toString()).apply()
    }

    fun clear() {
        prefs.edit().remove(KEY_SERVER).apply()
    }

    companion object {
        private const val PREFS_NAME = "waterdrop_pairing"
        private const val KEY_SERVER = "paired_server_v1"
    }
}
