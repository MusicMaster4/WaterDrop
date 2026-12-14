package dev.jubarte.waterdrop.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil.compose.AsyncImage
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.ui.theme.Noir
import dev.jubarte.waterdrop.ui.theme.formatBytes
import dev.jubarte.waterdrop.ui.theme.formatTimeLeft

@Composable
fun PreviewDialog(
    file: ShelfFile,
    baseUrl: String,
    api: WaterDropApi,
    onDownload: () -> Unit,
    onOpenLink: (String) -> Unit,
    onCopyText: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var textBody by remember(file.id) { mutableStateOf<String?>(null) }
    var textLoading by remember(file.id) { mutableStateOf(file.isText && file.size <= 2 * 1024 * 1024) }
    var textError by remember(file.id) { mutableStateOf<String?>(null) }

    LaunchedEffect(file.id, baseUrl) {
        if (file.isText && file.size <= 2 * 1024 * 1024) {
            textLoading = true
            textError = null
            runCatching { api.fetchTextPreview(baseUrl, file.id) }
                .onSuccess { textBody = it }
                .onFailure { textError = it.message ?: "Could not load preview" }
            textLoading = false
        }
    }

    // A full-width dialog can be measured with unbounded height. Cap the
    // preview to the activity's safe area, leaving space for both actions.
    val screenHeight = LocalConfiguration.current.screenHeightDp.dp
    val insets = WindowInsets.safeDrawing.asPaddingValues()
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = screenHeight)
                .padding(insets)
                .padding(horizontal = 14.dp, vertical = 16.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(Noir.PanelSolid)
                .border(1.dp, Noir.LineStrong, RoundedCornerShape(14.dp)),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = file.name,
                        color = Noir.Ink,
                        fontWeight = FontWeight.Bold,
                        fontSize = 15.sp,
                        maxLines = 2,
                        lineHeight = 20.sp,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = "${formatBytes(file.size)} · ${if (file.isFolder) "${file.itemCount} files" else file.mimeType} · ${formatTimeLeft(file.expiresAt)}",
                        color = Noir.Muted,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close", tint = Noir.Silver)
                }
            }

            HorizontalDivider(color = Noir.Line)

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .heightIn(min = 160.dp, max = 440.dp)
                    .background(Color(0xFF050506)),
                contentAlignment = Alignment.Center,
            ) {
                when {
                    file.isVideo -> VideoFrames(baseUrl, file.id, Modifier.fillMaxWidth().height(220.dp))
                    file.isImage -> {
                        AsyncImage(
                            model = WaterDropApi.joinUrl(baseUrl, "api/files/${file.id}/preview"),
                            contentDescription = file.name,
                            contentScale = ContentScale.Fit,
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(8.dp),
                        )
                    }
                    file.isFolder -> {
                        if (file.children.isEmpty()) {
                            Text("This folder is empty.", color = Noir.Muted, fontSize = 13.sp)
                        } else {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .verticalScroll(rememberScrollState())
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                file.children.forEach { child ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(8.dp))
                                            .background(Noir.Panel)
                                            .clickable(enabled = child.linkUrl != null) { child.linkUrl?.let(onOpenLink) }
                                            .border(1.dp, Noir.Line, RoundedCornerShape(8.dp))
                                            .padding(horizontal = 10.dp, vertical = 9.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Icon(
                                            Icons.AutoMirrored.Rounded.InsertDriveFile,
                                            contentDescription = null,
                                            tint = Noir.Silver,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Spacer(Modifier.width(8.dp))
                                        Text(
                                            text = child.linkUrl ?: child.name,
                                            color = Noir.Text,
                                            fontSize = 13.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Spacer(Modifier.width(8.dp))
                                        Text(
                                            text = formatBytes(child.size),
                                            color = Noir.Muted,
                                            fontFamily = FontFamily.Monospace,
                                            fontSize = 11.sp,
                                        )
                                    }
                                }
                            }
                        }
                    }
                    file.isText -> {
                        when {
                            file.size > 2 * 1024 * 1024 ->
                                Text("Text preview is limited to 2 MB.", color = Noir.Muted, fontSize = 13.sp)
                            textLoading ->
                                CircularProgressIndicator(color = Noir.Ink, strokeWidth = 2.dp, modifier = Modifier.size(28.dp))
                            textError != null ->
                                Text(textError!!, color = Noir.Danger, fontSize = 13.sp)
                            else -> {
                                Text(
                                    text = textBody.orEmpty(),
                                    color = Noir.Text,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 12.sp,
                                    lineHeight = 18.sp,
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .verticalScroll(rememberScrollState())
                                        .padding(14.dp),
                                )
                            }
                        }
                    }
                    else -> {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Icon(
                                imageVector = if (file.isFolder) Icons.Rounded.Folder else Icons.AutoMirrored.Rounded.InsertDriveFile,
                                contentDescription = null,
                                tint = Noir.Muted,
                                modifier = Modifier.size(40.dp),
                            )
                            Spacer(Modifier.height(10.dp))
                            Text("Tap Download to save at full speed.", color = Noir.Muted, fontSize = 13.sp)
                        }
                    }
                }
            }

            HorizontalDivider(color = Noir.Line)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (file.isText && !textBody.isNullOrEmpty()) {
                    OutlinedButton(
                        onClick = { onCopyText(textBody!!) },
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Copy text", fontWeight = FontWeight.Bold, fontSize = 14.sp)
                    }
                }
                Button(
                    onClick = {
                        onDownload()
                        onDismiss()
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.Download, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Download", fontWeight = FontWeight.Bold, fontSize = 14.sp)
                }
            }
        }
    }
}
