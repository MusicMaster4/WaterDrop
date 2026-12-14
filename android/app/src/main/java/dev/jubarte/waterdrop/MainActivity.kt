package dev.jubarte.waterdrop

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import dev.jubarte.waterdrop.data.PairingParser
import dev.jubarte.waterdrop.data.PairingStore
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.PairedServer
import dev.jubarte.waterdrop.model.UpdateState
import dev.jubarte.waterdrop.ui.components.QrScannerDialog
import dev.jubarte.waterdrop.ui.screens.OnboardingScreen
import dev.jubarte.waterdrop.ui.screens.ShelfScreen
import dev.jubarte.waterdrop.ui.theme.WaterDropTheme
import dev.jubarte.waterdrop.updater.AppUpdater
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File

class MainActivity : ComponentActivity() {

    private val incomingPairUri = mutableStateOf<String?>(null)
    private val incomingShareUris = mutableStateOf<List<Uri>>(emptyList())
    private val incomingShareText = mutableStateOf<String?>(null)

    private val notificationPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* optional — transfers work either way */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        handleIntent(intent)

        val pairingStore = PairingStore(applicationContext)
        val api = WaterDropApi()

        setContent {
            WaterDropTheme {
                val scope = rememberCoroutineScope()
                var pairedServer by remember { mutableStateOf(pairingStore.load()) }
                var pairingError by remember { mutableStateOf<String?>(null) }
                var showRepairScanner by remember { mutableStateOf(false) }
                var updateState by remember { mutableStateOf<UpdateState>(UpdateState.Idle) }

                val pairUri by incomingPairUri
                val shareUris by incomingShareUris
                val shareText by incomingShareText

                fun runUpdateCheck() {
                    scope.launch {
                        updateState = UpdateState.Checking
                        updateState = AppUpdater.checkForUpdate()
                    }
                }

                fun downloadUpdate(available: UpdateState.Available) {
                    scope.launch {
                        updateState = UpdateState.Downloading(available.latestVersion, 0L, available.apkSize)
                        runCatching {
                            AppUpdater.downloadApk(
                                context = applicationContext,
                                latestVersion = available.latestVersion,
                                apkUrl = available.apkUrl,
                                expectedSize = available.apkSize,
                                onProgress = { loaded, total ->
                                    updateState = UpdateState.Downloading(available.latestVersion, loaded, total)
                                },
                            )
                        }.onSuccess { apkFile ->
                            updateState = UpdateState.ReadyToInstall(available.latestVersion, apkFile.absolutePath)
                            if (AppUpdater.canRequestPackageInstalls(this@MainActivity)) {
                                AppUpdater.launchApkInstaller(this@MainActivity, apkFile)
                            }
                        }.onFailure { err ->
                            updateState = UpdateState.Error(err.message ?: "Update download failed")
                        }
                    }
                }

                fun installUpdate(ready: UpdateState.ReadyToInstall) {
                    val file = File(ready.apkFilePath)
                    if (!file.exists()) {
                        updateState = UpdateState.Error("Update file missing. Please download again.")
                        return
                    }
                    if (!AppUpdater.canRequestPackageInstalls(this@MainActivity)) {
                        AppUpdater.launchInstallUnknownAppsSettings(this@MainActivity)
                        return
                    }
                    AppUpdater.launchApkInstaller(this@MainActivity, file)
                }

                // Quiet isolated-channel update check shortly after launch (mirrors Desktop updater.js).
                LaunchedEffect(Unit) {
                    delay(3500)
                    val result = AppUpdater.checkForUpdate()
                    if (result is UpdateState.Available) {
                        updateState = result
                    }
                }

                // Handle deep-link `waterdrop://pair?...` scanned from system camera.
                LaunchedEffect(pairUri) {
                    val raw = pairUri ?: return@LaunchedEffect
                    incomingPairUri.value = null
                    val parsed = PairingParser.parse(raw)
                    if (parsed != null) {
                        val resolved = api.resolveBestServer(parsed)
                        if (resolved != null) {
                            pairingStore.save(resolved)
                            pairedServer = resolved
                            pairingError = null
                        } else {
                            pairingError = "Could not connect to the PC from that QR code. Make sure Tailscale is on."
                        }
                    }
                }

                // Re-probe fastest endpoint in background whenever app opens already paired.
                LaunchedEffect(pairedServer?.activeUrl) {
                    val current = pairedServer ?: return@LaunchedEffect
                    val parsed = dev.jubarte.waterdrop.data.ParsedPairing(
                        name = current.name,
                        directUrl = current.directUrl,
                        httpsUrls = current.httpsUrls,
                        serveUrl = current.serveUrl,
                    )
                    val refreshed = api.resolveBestServer(parsed)
                    if (refreshed != null && refreshed != current) {
                        pairingStore.save(refreshed)
                        pairedServer = refreshed
                    }
                }

                if (showRepairScanner) {
                    QrScannerDialog(
                        onScanned = { code ->
                            showRepairScanner = false
                            scope.launch {
                                val parsed = PairingParser.parse(code) ?: return@launch
                                val resolved = api.resolveBestServer(parsed)
                                if (resolved != null) {
                                    pairingStore.save(resolved)
                                    pairedServer = resolved
                                }
                            }
                        },
                        onDismiss = { showRepairScanner = false },
                    )
                }

                val activeServer = pairedServer
                if (activeServer == null) {
                    OnboardingScreen(
                        api = api,
                        initialError = pairingError,
                        onPaired = { resolved ->
                            pairingStore.save(resolved)
                            pairedServer = resolved
                            pairingError = null
                        },
                    )
                } else {
                    ShelfScreen(
                        server = activeServer,
                        api = api,
                        updateState = updateState,
                        sharedUris = shareUris,
                        sharedText = shareText,
                        onConsumeShares = {
                            incomingShareUris.value = emptyList()
                            incomingShareText.value = null
                        },
                        onRequestRepairScan = { showRepairScanner = true },
                        onUnpair = {
                            pairingStore.clear()
                            pairedServer = null
                        },
                        onCheckUpdate = { runUpdateCheck() },
                        onDownloadUpdate = { downloadUpdate(it) },
                        onInstallUpdate = { installUpdate(it) },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        when (intent.action) {
            Intent.ACTION_VIEW -> {
                val data = intent.dataString
                if (!data.isNullOrBlank() && data.startsWith("waterdrop://", ignoreCase = true)) {
                    incomingPairUri.value = data
                }
            }
            Intent.ACTION_SEND -> {
                val streamUri = getParcelableUri(intent, Intent.EXTRA_STREAM)
                if (streamUri != null) {
                    incomingShareUris.value = listOf(streamUri)
                } else {
                    val shared = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
                    if (!shared.isNullOrEmpty()) {
                        incomingShareText.value = shared
                    }
                }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val uris = getParcelableUriList(intent, Intent.EXTRA_STREAM)
                if (uris.isNotEmpty()) {
                    incomingShareUris.value = uris
                }
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUri(intent: Intent, key: String): Uri? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(key, Uri::class.java)
        } else {
            intent.getParcelableExtra(key)
        }

    @Suppress("DEPRECATION")
    private fun getParcelableUriList(intent: Intent, key: String): List<Uri> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(key, Uri::class.java)?.toList().orEmpty()
        } else {
            intent.getParcelableArrayListExtra<Uri>(key)?.toList().orEmpty()
        }
}
