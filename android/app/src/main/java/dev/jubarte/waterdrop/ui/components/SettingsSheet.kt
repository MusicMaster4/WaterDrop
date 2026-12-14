package dev.jubarte.waterdrop.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.LinkOff
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jubarte.waterdrop.BuildConfig
import dev.jubarte.waterdrop.model.PairedServer
import dev.jubarte.waterdrop.model.UpdateState
import dev.jubarte.waterdrop.ui.theme.Noir
import dev.jubarte.waterdrop.ui.theme.formatBytes
import dev.jubarte.waterdrop.updater.AppUpdater

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsSheet(
    server: PairedServer,
    updateState: UpdateState,
    onScanRepair: () -> Unit,
    onUnpair: () -> Unit,
    onCheckUpdate: () -> Unit,
    onDownloadUpdate: (UpdateState.Available) -> Unit,
    onInstallUpdate: (UpdateState.ReadyToInstall) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = Noir.PanelSolid,
        contentColor = Noir.Text,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 18.dp)
                .padding(bottom = 22.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = "SETTINGS",
                color = Noir.Muted,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
                letterSpacing = 1.6.sp,
            )

            // Paired PC section
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(Noir.Panel)
                    .border(1.dp, Noir.Line, RoundedCornerShape(12.dp))
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = server.name,
                        color = Noir.Ink,
                        fontWeight = FontWeight.Bold,
                        fontSize = 15.sp,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = server.transportLabel.uppercase(),
                        color = Noir.Ok,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        fontSize = 10.sp,
                        modifier = Modifier
                            .clip(RoundedCornerShape(4.dp))
                            .background(Noir.OkSoft)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                Text(
                    text = server.activeUrl,
                    color = Noir.Muted,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = {
                            onDismiss()
                            onScanRepair()
                        },
                        shape = RoundedCornerShape(8.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Rounded.QrCodeScanner, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("RE-PAIR QR", fontSize = 11.sp, fontWeight = FontWeight.Bold)
                    }
                    OutlinedButton(
                        onClick = {
                            onDismiss()
                            onUnpair()
                        },
                        shape = RoundedCornerShape(8.dp),
                    ) {
                        Icon(Icons.Rounded.LinkOff, contentDescription = null, tint = Noir.Danger, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("UNPAIR", color = Noir.Danger, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }

            // Isolated Channel Self-Updater section
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(Noir.Panel)
                    .border(1.dp, Noir.Line, RoundedCornerShape(12.dp))
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column {
                        Text(
                            text = "WaterDrop v${AppUpdater.formatDisplayVersion(BuildConfig.VERSION_NAME)}",
                            color = Noir.Ink,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            fontSize = 13.sp,
                        )
                        val channelLabel = if (BuildConfig.UPDATE_CHANNEL == "testing") {
                            "Channel: beta (testing branch)"
                        } else {
                            "Channel: stable (main branch)"
                        }
                        Text(
                            text = channelLabel,
                            color = Noir.Muted,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        )
                    }
                    OutlinedButton(
                        onClick = onCheckUpdate,
                        enabled = updateState !is UpdateState.Checking && updateState !is UpdateState.Downloading,
                        shape = RoundedCornerShape(8.dp),
                    ) {
                        Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(5.dp))
                        Text("CHECK", fontSize = 11.sp, fontWeight = FontWeight.Bold)
                    }
                }

                when (updateState) {
                    UpdateState.Idle -> Unit
                    UpdateState.Checking -> {
                        Text(
                            text = "Checking GitHub Releases…",
                            color = Noir.Muted,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        )
                    }
                    is UpdateState.UpToDate -> {
                        Text(
                            text = "You're on the latest ${if (BuildConfig.UPDATE_CHANNEL == "testing") "beta" else "stable"} build.",
                            color = Noir.Ok,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        )
                    }
                    is UpdateState.Available -> {
                        HorizontalDivider(color = Noir.Line)
                        Text(
                            text = "Version ${AppUpdater.formatDisplayVersion(updateState.latestVersion)} is ready (${formatBytes(updateState.apkSize)}).",
                            color = Noir.Ink,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                        )
                        Button(
                            onClick = { onDownloadUpdate(updateState) },
                            colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                            shape = RoundedCornerShape(8.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Icon(Icons.Rounded.Download, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("DOWNLOAD UPDATE", fontWeight = FontWeight.Bold, fontSize = 12.sp, letterSpacing = 0.8.sp)
                        }
                    }
                    is UpdateState.Downloading -> {
                        val frac = if (updateState.totalBytes > 0) {
                            (updateState.loadedBytes.toFloat() / updateState.totalBytes.toFloat()).coerceIn(0f, 1f)
                        } else {
                            0f
                        }
                        LuminousProgressTrack(
                            fraction = frac,
                            isDownload = true,
                            isActive = true,
                            isDone = false,
                            isError = false,
                            isIndeterminate = updateState.totalBytes <= 0L,
                        )
                        Text(
                            text = "Downloading v${AppUpdater.formatDisplayVersion(updateState.latestVersion)} · ${formatBytes(updateState.loadedBytes)} / ${formatBytes(updateState.totalBytes)}",
                            color = Noir.Muted,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        )
                    }
                    is UpdateState.ReadyToInstall -> {
                        Button(
                            onClick = { onInstallUpdate(updateState) },
                            colors = ButtonDefaults.buttonColors(containerColor = Noir.Ok, contentColor = Noir.Bg),
                            shape = RoundedCornerShape(8.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Icon(Icons.Rounded.SystemUpdate, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("INSTALL UPDATE", fontWeight = FontWeight.Bold, fontSize = 12.sp, letterSpacing = 0.8.sp)
                        }
                    }
                    is UpdateState.Error -> {
                        Text(
                            text = updateState.message,
                            color = Noir.Danger,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        )
                    }
                }
            }

            Text(
                text = "Downloads are saved to Downloads/WaterDrop with up to 16× parallel WireGuard streams.",
                color = Noir.Faint,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
            )
        }
    }
}
