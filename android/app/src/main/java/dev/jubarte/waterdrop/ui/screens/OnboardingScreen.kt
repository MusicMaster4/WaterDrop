package dev.jubarte.waterdrop.ui.screens

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.VpnKey
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jubarte.waterdrop.BuildConfig
import dev.jubarte.waterdrop.R
import dev.jubarte.waterdrop.data.PairingParser
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.PairedServer
import dev.jubarte.waterdrop.ui.components.QrScannerDialog
import dev.jubarte.waterdrop.ui.theme.Noir
import dev.jubarte.waterdrop.updater.AppUpdater
import kotlinx.coroutines.launch

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OnboardingScreen(
    api: WaterDropApi,
    initialError: String? = null,
    onPaired: (PairedServer) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var step by remember { mutableIntStateOf(0) }
    var showScanner by remember { mutableStateOf(false) }
    var manualAddress by remember { mutableStateOf("") }
    var connecting by remember { mutableStateOf(false) }
    var errorMessage by remember(initialError) { mutableStateOf(initialError) }

    val tailscaleInstalled = remember(context) { isPackageInstalled(context, "com.tailscale.ipn") }

    fun attemptPair(rawInput: String) {
        val parsed = PairingParser.parse(rawInput)
        if (parsed == null) {
            errorMessage = "Invalid QR or address. Scan the QR code shown in WaterDrop on your PC."
            return
        }
        scope.launch {
            connecting = true
            errorMessage = null
            val resolved = api.resolveBestServer(parsed)
            connecting = false
            if (resolved != null) {
                onPaired(resolved)
            } else {
                errorMessage = "Could not reach your PC. Make sure Tailscale is connected on both devices and WaterDrop is running on your PC."
            }
        }
    }

    if (showScanner) {
        QrScannerDialog(
            onScanned = { code ->
                showScanner = false
                attemptPair(code)
            },
            onDismiss = { showScanner = false },
        )
    }

    val steps = listOf("Welcome", "Tailscale", "Pair PC")

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.radialGradient(
                    colors = listOf(Color(0x168FB89A), Noir.Bg),
                    radius = 900f,
                ),
            ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = 22.dp, vertical = 18.dp),
        ) {
            // Top step bar
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                steps.forEachIndexed { i, label ->
                    val done = i < step
                    val active = i == step
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(24.dp)
                                .clip(CircleShape)
                                .background(
                                    when {
                                        done -> Noir.Ink
                                        active -> Noir.PanelSolid
                                        else -> Noir.BgSoft
                                    },
                                )
                                .border(
                                    1.dp,
                                    if (done || active) Noir.Ink else Noir.LineStrong,
                                    CircleShape,
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (done) {
                                Icon(Icons.Rounded.Check, contentDescription = null, tint = Noir.Bg, modifier = Modifier.size(14.dp))
                            } else {
                                Text(
                                    text = "${i + 1}",
                                    color = if (active) Noir.Ink else Noir.Muted,
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 11.sp,
                                )
                            }
                        }
                        Text(
                            text = label,
                            color = if (active) Noir.Ink else Noir.Muted,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 12.sp,
                        )
                    }
                }
            }

            Spacer(Modifier.height(22.dp))

            // Animated step body
            AnimatedContent(
                targetState = step,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                transitionSpec = {
                    val fwd = targetState >= initialState
                    (slideInHorizontally(tween(300)) { if (fwd) it / 4 else -it / 4 } + fadeIn(tween(240))) togetherWith
                        (slideOutHorizontally(tween(220)) { if (fwd) -it / 4 else it / 4 } + fadeOut(tween(180)))
                },
                label = "onboardingStep",
            ) { currentStep ->
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.Center,
                ) {
                    when (currentStep) {
                        0 -> {
                            Image(
                                painter = painterResource(id = R.drawable.ic_waterdrop_logo),
                                contentDescription = "WaterDrop logo",
                                modifier = Modifier
                                    .size(76.dp)
                                    .clip(RoundedCornerShape(18.dp)),
                            )
                            Spacer(Modifier.height(20.dp))
                            Text(
                                text = "Welcome to WaterDrop",
                                color = Noir.Ink,
                                fontWeight = FontWeight.Black,
                                fontSize = 28.sp,
                                lineHeight = 32.sp,
                            )
                            Spacer(Modifier.height(12.dp))
                            Text(
                                text = "Direct, full-speed file transfers between this phone and your PC over your private Tailscale network — no browser, no cloud, no size limits.",
                                color = Noir.Text,
                                fontSize = 15.sp,
                                lineHeight = 22.sp,
                            )
                            Spacer(Modifier.height(20.dp))
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                listOf(
                                    "16× parallel TCP streams",
                                    "Direct WireGuard tunnel",
                                    "Background transfers",
                                    "No RAM size limit",
                                ).forEach { chip ->
                                    Text(
                                        text = chip,
                                        color = Noir.Silver,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(99.dp))
                                            .background(Noir.Panel)
                                            .border(1.dp, Noir.Line, RoundedCornerShape(99.dp))
                                            .padding(horizontal = 12.dp, vertical = 7.dp),
                                    )
                                }
                            }
                            Spacer(Modifier.height(22.dp))
                            Text(
                                text = "v${AppUpdater.formatDisplayVersion(BuildConfig.VERSION_NAME)} · ${if (BuildConfig.UPDATE_CHANNEL == "testing") "beta channel" else "stable channel"}",
                                color = Noir.Faint,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                            )
                        }

                        1 -> {
                            Icon(
                                imageVector = Icons.Rounded.VpnKey,
                                contentDescription = null,
                                tint = Noir.Ink,
                                modifier = Modifier
                                    .size(44.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(Noir.PanelSolid)
                                    .border(1.dp, Noir.LineStrong, RoundedCornerShape(12.dp))
                                    .padding(10.dp),
                            )
                            Spacer(Modifier.height(18.dp))
                            Text(
                                text = "Connect Tailscale",
                                color = Noir.Ink,
                                fontWeight = FontWeight.Black,
                                fontSize = 26.sp,
                            )
                            Spacer(Modifier.height(10.dp))
                            Text(
                                text = "WaterDrop talks directly to your PC inside your private Tailscale network. Make sure Tailscale is installed, signed into the same account as your PC, and switched ON.",
                                color = Noir.Text,
                                fontSize = 14.5.sp,
                                lineHeight = 22.sp,
                            )
                            Spacer(Modifier.height(18.dp))

                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Noir.Panel)
                                    .border(1.dp, if (tailscaleInstalled) Color(0x448FB89A) else Noir.Line, RoundedCornerShape(10.dp))
                                    .padding(14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(9.dp)
                                        .clip(CircleShape)
                                        .background(if (tailscaleInstalled) Noir.Ok else Noir.Danger),
                                )
                                Text(
                                    text = if (tailscaleInstalled) {
                                        "Tailscale is installed on this phone. Turn it on before pairing."
                                    } else {
                                        "Tailscale wasn't detected yet. Install it from Google Play first."
                                    },
                                    color = Noir.Text,
                                    fontSize = 13.sp,
                                )
                            }
                            Spacer(Modifier.height(14.dp))
                            OutlinedButton(
                                onClick = { openTailscale(context, tailscaleInstalled) },
                                shape = RoundedCornerShape(8.dp),
                            ) {
                                Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(7.dp))
                                Text(
                                    text = if (tailscaleInstalled) "OPEN TAILSCALE" else "INSTALL TAILSCALE",
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 12.sp,
                                    letterSpacing = 0.8.sp,
                                )
                            }
                        }

                        else -> {
                            Text(
                                text = "Pair with your PC",
                                color = Noir.Ink,
                                fontWeight = FontWeight.Black,
                                fontSize = 26.sp,
                            )
                            Spacer(Modifier.height(10.dp))
                            Text(
                                text = "Open WaterDrop on your computer and scan the QR code to link directly — no browser or web publishing needed.",
                                color = Noir.Text,
                                fontSize = 14.5.sp,
                                lineHeight = 21.sp,
                            )
                            Spacer(Modifier.height(22.dp))

                            Button(
                                onClick = { showScanner = true },
                                enabled = !connecting,
                                colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(54.dp),
                            ) {
                                if (connecting) {
                                    CircularProgressIndicator(color = Noir.Bg, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.width(10.dp))
                                    Text("CONNECTING TO PC…", fontWeight = FontWeight.Bold, letterSpacing = 1.sp)
                                } else {
                                    Icon(Icons.Rounded.QrCodeScanner, contentDescription = null, modifier = Modifier.size(20.dp))
                                    Spacer(Modifier.width(9.dp))
                                    Text("SCAN PC QR CODE", fontWeight = FontWeight.Bold, letterSpacing = 1.sp)
                                }
                            }

                            if (!errorMessage.isNullOrBlank()) {
                                Spacer(Modifier.height(12.dp))
                                Text(
                                    text = errorMessage!!,
                                    color = Noir.Danger,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.5.sp,
                                    lineHeight = 16.sp,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(Noir.DangerSoft)
                                        .border(1.dp, Color(0x55CF7A6B), RoundedCornerShape(8.dp))
                                        .padding(11.dp),
                                )
                            }

                            Spacer(Modifier.height(22.dp))
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                HorizontalDivider(color = Noir.Line, modifier = Modifier.weight(1f))
                                Text("OR ENTER ADDRESS", color = Noir.Faint, fontFamily = FontFamily.Monospace, fontSize = 10.sp)
                                HorizontalDivider(color = Noir.Line, modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(14.dp))

                            OutlinedTextField(
                                value = manualAddress,
                                onValueChange = { manualAddress = it },
                                placeholder = {
                                    Text(
                                        "http://100.x.y.z:41737/drop/",
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 12.sp,
                                        color = Noir.Faint,
                                    )
                                },
                                singleLine = true,
                                colors = OutlinedTextFieldDefaults.colors(
                                    focusedBorderColor = Noir.Ink,
                                    unfocusedBorderColor = Noir.LineStrong,
                                    focusedTextColor = Noir.Ink,
                                    unfocusedTextColor = Noir.Text,
                                    focusedContainerColor = Noir.PanelSolid,
                                    unfocusedContainerColor = Noir.PanelSolid,
                                ),
                                shape = RoundedCornerShape(8.dp),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(10.dp))
                            OutlinedButton(
                                onClick = { attemptPair(manualAddress) },
                                enabled = !connecting && manualAddress.isNotBlank(),
                                shape = RoundedCornerShape(8.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Icon(Icons.Rounded.Link, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(7.dp))
                                Text("CONNECT DIRECTLY", fontWeight = FontWeight.Bold, fontSize = 12.sp, letterSpacing = 0.8.sp)
                            }
                        }
                    }
                }
            }

            HorizontalDivider(color = Noir.Line)
            Spacer(Modifier.height(14.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (step > 0) {
                    OutlinedButton(
                        onClick = { step -= 1 },
                        shape = RoundedCornerShape(8.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("BACK", fontWeight = FontWeight.Bold, fontSize = 12.sp)
                    }
                } else {
                    Spacer(Modifier.width(1.dp))
                }

                if (step < 2) {
                    Button(
                        onClick = { step += 1 },
                        colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                        shape = RoundedCornerShape(8.dp),
                    ) {
                        Text("NEXT", fontWeight = FontWeight.Bold, fontSize = 12.sp, letterSpacing = 0.8.sp)
                        Spacer(Modifier.width(6.dp))
                        Icon(Icons.AutoMirrored.Rounded.ArrowForward, contentDescription = null, modifier = Modifier.size(16.dp))
                    }
                }
            }
        }
    }
}

private fun isPackageInstalled(context: Context, packageName: String): Boolean =
    runCatching { context.packageManager.getPackageInfo(packageName, 0); true }.getOrDefault(false)

private fun openTailscale(context: Context, installed: Boolean) {
    val intent = if (installed) {
        context.packageManager.getLaunchIntentForPackage("com.tailscale.ipn")
    } else {
        null
    } ?: Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=com.tailscale.ipn"))
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { context.startActivity(intent) }
}
