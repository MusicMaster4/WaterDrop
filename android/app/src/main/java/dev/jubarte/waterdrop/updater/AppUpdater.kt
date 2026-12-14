package dev.jubarte.waterdrop.updater

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import dev.jubarte.waterdrop.BuildConfig
import dev.jubarte.waterdrop.model.UpdateState
import dev.jubarte.waterdrop.transfer.TransferHttpClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/**
 * Isolated dual-channel self-updater mirroring `src/main/updater.js` on Desktop:
 *  - `testing` channel (built from branch `testing`, versions `X.Y.Z-testing.N`):
 *      ONLY checks GitHub prereleases tagged `vX.Y.Z-testing.N` containing an `.apk`.
 *      Never crosses into stable releases.
 *  - `latest` channel (built from branch `main`, versions `X.Y.Z`):
 *      ONLY checks non-prerelease GitHub releases tagged `vX.Y.Z` containing an `.apk`.
 *      Never crosses into testing prereleases.
 */
object AppUpdater {

    data class ParsedVersion(
        val major: Int,
        val minor: Int,
        val patch: Int,
        val testingNumber: Int?, // null for stable, >= 1 for testing beta
    ) : Comparable<ParsedVersion> {
        val channel: String get() = if (testingNumber != null) "testing" else "latest"

        override fun compareTo(other: ParsedVersion): Int {
            if (major != other.major) return major.compareTo(other.major)
            if (minor != other.minor) return minor.compareTo(other.minor)
            if (patch != other.patch) return patch.compareTo(other.patch)
            val a = testingNumber ?: Int.MAX_VALUE
            val b = other.testingNumber ?: Int.MAX_VALUE
            return a.compareTo(b)
        }
    }

    private val STABLE_RE = Regex("""^v?(\d+)\.(\d+)\.(\d+)$""")
    private val TESTING_RE = Regex("""^v?(\d+)\.(\d+)\.(\d+)-testing\.(\d+)$""")

    fun parseVersion(raw: String): ParsedVersion? {
        val trimmed = raw.trim()
        STABLE_RE.matchEntire(trimmed)?.let { m ->
            return ParsedVersion(
                major = m.groupValues[1].toInt(),
                minor = m.groupValues[2].toInt(),
                patch = m.groupValues[3].toInt(),
                testingNumber = null,
            )
        }
        TESTING_RE.matchEntire(trimmed)?.let { m ->
            return ParsedVersion(
                major = m.groupValues[1].toInt(),
                minor = m.groupValues[2].toInt(),
                patch = m.groupValues[3].toInt(),
                testingNumber = m.groupValues[4].toInt(),
            )
        }
        return null
    }

    fun formatDisplayVersion(raw: String): String {
        val v = parseVersion(raw) ?: return raw
        val base = "${v.major}.${v.minor}.${v.patch.toString().padStart(2, '0')}"
        return if (v.testingNumber != null) "$base-beta.${v.testingNumber}" else base
    }

    fun isNewerInChannel(currentRaw: String, candidateRaw: String, channel: String): Boolean {
        val current = parseVersion(currentRaw) ?: return false
        val candidate = parseVersion(candidateRaw) ?: return false
        if (candidate.channel != channel) return false
        return candidate > current
    }

    suspend fun checkForUpdate(
        currentVersion: String = BuildConfig.VERSION_NAME,
        channel: String = BuildConfig.UPDATE_CHANNEL,
        owner: String = BuildConfig.GITHUB_OWNER,
        repo: String = BuildConfig.GITHUB_REPO,
        client: OkHttpClient = TransferHttpClient.apiClient,
    ): UpdateState = withContext(Dispatchers.IO) {
        try {
            val apiUrl = if (channel == "testing") {
                "https://api.github.com/repos/$owner/$repo/releases?per_page=25"
            } else {
                "https://api.github.com/repos/$owner/$repo/releases/latest"
            }

            val req = Request.Builder()
                .url(apiUrl)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "WaterDrop-Android/$currentVersion")
                .get()
                .build()

            client.newCall(req).execute().use { res ->
                if (res.code == 404) return@withContext UpdateState.UpToDate(currentVersion)
                if (!res.isSuccessful) return@withContext UpdateState.Error("Update check failed (HTTP ${res.code})")
                val body = res.body?.string().orEmpty()
                val releases: List<JSONObject> = if (channel == "testing") {
                    val arr = JSONArray(body)
                    (0 until arr.length()).map { arr.getJSONObject(it) }
                } else {
                    listOf(JSONObject(body))
                }

                data class Candidate(
                    val version: ParsedVersion,
                    val tagClean: String,
                    val apkUrl: String,
                    val apkSize: Long,
                    val notes: String,
                )

                val candidates = releases.mapNotNull { rel ->
                    if (rel.optBoolean("draft", false)) return@mapNotNull null
                    val isPre = rel.optBoolean("prerelease", false)
                    if (channel == "testing" && !isPre) return@mapNotNull null
                    if (channel != "testing" && isPre) return@mapNotNull null

                    val tag = rel.optString("tag_name", "").removePrefix("v")
                    val parsed = parseVersion(tag) ?: return@mapNotNull null
                    if (parsed.channel != channel) return@mapNotNull null

                    val assets = rel.optJSONArray("assets") ?: return@mapNotNull null
                    var apkUrl = ""
                    var apkSize = 0L
                    for (i in 0 until assets.length()) {
                        val a = assets.getJSONObject(i)
                        val name = a.optString("name", "")
                        if (name.endsWith(".apk", ignoreCase = true)) {
                            apkUrl = a.optString("browser_download_url", "")
                            apkSize = a.optLong("size", 0L)
                            break
                        }
                    }
                    if (apkUrl.isBlank()) return@mapNotNull null
                    Candidate(
                        version = parsed,
                        tagClean = tag,
                        apkUrl = apkUrl,
                        apkSize = apkSize,
                        notes = rel.optString("body", "").trim(),
                    )
                }

                val best = candidates.maxByOrNull { it.version }
                    ?: return@withContext UpdateState.UpToDate(currentVersion)

                if (isNewerInChannel(currentVersion, best.tagClean, channel)) {
                    UpdateState.Available(
                        currentVersion = currentVersion,
                        latestVersion = best.tagClean,
                        apkUrl = best.apkUrl,
                        apkSize = best.apkSize,
                        releaseNotes = best.notes,
                    )
                } else {
                    UpdateState.UpToDate(currentVersion)
                }
            }
        } catch (err: Throwable) {
            UpdateState.Error(err.message ?: "Could not check for updates")
        }
    }

    suspend fun downloadApk(
        context: Context,
        latestVersion: String,
        apkUrl: String,
        expectedSize: Long,
        onProgress: (loadedBytes: Long, totalBytes: Long) -> Unit,
        client: OkHttpClient = TransferHttpClient.bulkClient,
    ): File = withContext(Dispatchers.IO) {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        // Clean stale APKs before downloading the new one.
        dir.listFiles()?.forEach { if (it.name.endsWith(".apk")) it.delete() }
        val target = File(dir, "WaterDrop-$latestVersion.apk")

        val req = Request.Builder()
            .url(apkUrl)
            .header("User-Agent", "WaterDrop-Android/${BuildConfig.VERSION_NAME}")
            .get()
            .build()

        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("APK download failed (HTTP ${res.code})")
            val total = res.body?.contentLength()?.takeIf { it > 0 } ?: expectedSize
            val stream = res.body?.byteStream() ?: throw IOException("Empty APK stream")
            FileOutputStream(target).use { out ->
                val buf = ByteArray(64 * 1024)
                var loaded = 0L
                var lastEmit = 0L
                while (true) {
                    val read = stream.read(buf)
                    if (read == -1) break
                    out.write(buf, 0, read)
                    loaded += read
                    val now = System.currentTimeMillis()
                    if (now - lastEmit >= 80L || (total > 0 && loaded >= total)) {
                        lastEmit = now
                        onProgress(loaded, total)
                    }
                }
            }
        }
        if (!target.exists() || target.length() < 1024L) {
            target.delete()
            throw IOException("Downloaded APK is invalid")
        }
        target
    }

    fun canRequestPackageInstalls(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else {
            true
        }

    fun launchInstallUnknownAppsSettings(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }
    }

    fun launchApkInstaller(context: Context, apkFile: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }
}
