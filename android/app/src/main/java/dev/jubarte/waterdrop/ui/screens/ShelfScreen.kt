package dev.jubarte.waterdrop.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.view.HapticFeedbackConstants
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.AudioFile
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.CreateNewFolder
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderZip
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.PictureAsPdf
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import dev.jubarte.waterdrop.R
import dev.jubarte.waterdrop.data.SseEvent
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.PairedServer
import dev.jubarte.waterdrop.model.PendingUpload
import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.model.TransferItem
import dev.jubarte.waterdrop.model.TransferKind
import dev.jubarte.waterdrop.model.TransferStatus
import dev.jubarte.waterdrop.model.UpdateState
import dev.jubarte.waterdrop.transfer.TransferRepository
import dev.jubarte.waterdrop.ui.components.LuminousProgressTrack
import dev.jubarte.waterdrop.ui.components.PreviewDialog
import dev.jubarte.waterdrop.ui.components.SettingsSheet
import dev.jubarte.waterdrop.ui.components.TransferDock
import dev.jubarte.waterdrop.ui.theme.Noir
import dev.jubarte.waterdrop.ui.theme.formatBytes
import dev.jubarte.waterdrop.ui.theme.formatPercent
import dev.jubarte.waterdrop.ui.theme.formatTimeLeft
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun ShelfScreen(
    server: PairedServer,
    api: WaterDropApi,
    updateState: UpdateState,
    sharedUris: List<Uri>,
    sharedText: String?,
    onConsumeShares: () -> Unit,
    onRequestRepairScan: () -> Unit,
    onUnpair: () -> Unit,
    onCheckUpdate: () -> Unit,
    onDownloadUpdate: (UpdateState.Available) -> Unit,
    onInstallUpdate: (UpdateState.ReadyToInstall) -> Unit,
) {
    val context = LocalContext.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()

    val transfers by TransferRepository.transfers.collectAsState()
    var files by remember { mutableStateOf<List<ShelfFile>>(emptyList()) }
    var pending by remember { mutableStateOf<List<PendingUpload>>(emptyList()) }
    var online by remember { mutableStateOf(true) }
    var refreshing by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<Pair<String, Boolean>?>(null) }

    var query by remember { mutableStateOf("") }
    var createFolder by remember { mutableStateOf(false) }
    var textComposerOpen by remember { mutableStateOf(false) }
    var textDraft by remember { mutableStateOf("") }
    var confirmDeleteId by remember { mutableStateOf<String?>(null) }
    var previewFile by remember { mutableStateOf<ShelfFile?>(null) }
    var showSettings by remember { mutableStateOf(false) }

    fun showNotice(message: String, isWarn: Boolean = false) {
        notice = message to isWarn
    }

    LaunchedEffect(notice) {
        if (notice != null) {
            delay(3600)
            notice = null
        }
    }

    fun refreshShelf(silent: Boolean = false) {
        scope.launch {
            if (!silent) refreshing = true
            runCatching { api.fetchFiles(server.activeUrl) }
                .onSuccess { snap ->
                    files = snap.files
                    pending = snap.pending.filter { p -> snap.files.none { it.id == p.id } }
                    online = true
                }
                .onFailure { err ->
                    online = false
                    if (!silent) showNotice(err.message ?: "Could not reach PC", isWarn = true)
                }
            refreshing = false
        }
    }

    fun uploadPickedUris(uris: List<Uri>) {
        if (uris.isEmpty()) return
        view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        scope.launch {
            val folderId = if (createFolder) {
                runCatching { api.createFolder(server.activeUrl) }
                    .onFailure { showNotice(it.message ?: "Could not create folder", isWarn = true) }
                    .getOrNull()
                    ?.also { refreshShelf(silent = true) }
            } else {
                null
            }
            uris.forEach { uri ->
                TransferRepository.startUploadUri(
                    context = context,
                    server = server,
                    uri = uri,
                    folderId = folderId,
                    onComplete = { refreshShelf(silent = true) },
                )
            }
        }
    }

    val filePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        if (uris.isNotEmpty()) uploadPickedUris(uris)
    }

    // Initial load + SSE live event stream + gentle periodic backup poll
    LaunchedEffect(server.activeUrl) {
        refreshShelf(silent = false)
        launch {
            api.observeEvents(server.activeUrl) { event ->
                when (event) {
                    SseEvent.FilesChanged -> refreshShelf(silent = true)
                    SseEvent.NetworkChanged -> refreshShelf(silent = true)
                    is SseEvent.UploadProgress -> {
                        pending = pending.map { item ->
                            if (item.id == event.id) {
                                item.copy(
                                    receivedBytes = event.receivedBytes,
                                    size = if (event.totalSize > 0L) event.totalSize else item.size,
                                )
                            } else {
                                item
                            }
                        }
                    }
                }
            }
        }
        while (true) {
            delay(15_000)
            refreshShelf(silent = true)
        }
    }

    // Consume native Android Share Sheet files or shared text immediately!
    LaunchedEffect(sharedUris, sharedText, server.activeUrl) {
        if (sharedUris.isNotEmpty() || !sharedText.isNullOrBlank()) {
            val uris = sharedUris.toList()
            val text = sharedText
            onConsumeShares()
            if (uris.isNotEmpty()) uploadPickedUris(uris)
            if (!text.isNullOrBlank()) {
                TransferRepository.startUploadText(context, server, text) {
                    refreshShelf(silent = true)
                }
            }
        }
    }

    val activeDownloadByFileId = remember(transfers) {
        buildMap<String, TransferItem> {
            transfers.filter { it.kind == TransferKind.DOWNLOAD && it.fileId != null }
                .forEach { put(it.fileId!!, it) }
        }
    }

    val visibleFiles = remember(files, query) {
        val term = query.trim().lowercase()
        if (term.isEmpty()) files else files.filter { it.name.lowercase().contains(term) }
    }

    val hasUpdateBadge = updateState is UpdateState.Available || updateState is UpdateState.ReadyToInstall

    if (showSettings) {
        SettingsSheet(
            server = server,
            updateState = updateState,
            onScanRepair = onRequestRepairScan,
            onUnpair = onUnpair,
            onCheckUpdate = onCheckUpdate,
            onDownloadUpdate = onDownloadUpdate,
            onInstallUpdate = onInstallUpdate,
            onDismiss = { showSettings = false },
        )
    }

    previewFile?.let { file ->
        PreviewDialog(
            file = file,
            baseUrl = server.activeUrl,
            api = api,
            onDownload = {
                view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                TransferRepository.startDownload(context, server, file) { refreshShelf(silent = true) }
            },
            onCopyText = { text ->
                copyToClipboard(context, text)
                showNotice("Text copied")
            },
            onDismiss = { previewFile = null },
        )
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Noir.Bg),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding(),
        ) {
            // Top bar: WaterDrop mark + PC Direct connection pill + refresh + settings
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Noir.BgSoft)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Image(
                    painter = painterResource(id = R.drawable.ic_waterdrop_logo),
                    contentDescription = "WaterDrop",
                    modifier = Modifier
                        .size(30.dp)
                        .clip(RoundedCornerShape(8.dp)),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(if (online) Noir.Ok else Noir.Danger),
                        )
                        Text(
                            text = server.name,
                            color = Noir.Ink,
                            fontWeight = FontWeight.Bold,
                            fontSize = 14.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Text(
                        text = if (online) {
                            "${server.transportLabel} · ${files.size} items · ${formatBytes(files.sumOf { it.size })}"
                        } else {
                            "Offline · check Tailscale"
                        },
                        color = if (online) Noir.Muted else Noir.Danger,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                IconButton(
                    onClick = { refreshShelf(silent = false) },
                    modifier = Modifier
                        .size(36.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(Noir.Panel)
                        .border(1.dp, Noir.LineStrong, RoundedCornerShape(8.dp)),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Refresh",
                        tint = if (refreshing) Noir.Ice else Noir.Silver,
                        modifier = Modifier.size(18.dp),
                    )
                }

                Box {
                    IconButton(
                        onClick = { showSettings = true },
                        modifier = Modifier
                            .size(36.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(Noir.Panel)
                            .border(
                                1.dp,
                                if (hasUpdateBadge) Noir.Ok else Noir.LineStrong,
                                RoundedCornerShape(8.dp),
                            ),
                    ) {
                        Icon(
                            imageVector = if (hasUpdateBadge) Icons.Rounded.SystemUpdate else Icons.Rounded.Settings,
                            contentDescription = "Settings",
                            tint = if (hasUpdateBadge) Noir.Ok else Noir.Silver,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            // Transient notice banner
            AnimatedVisibility(visible = notice != null) {
                notice?.let { (msg, isWarn) ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 6.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (isWarn) Noir.DangerSoft else Noir.OkSoft)
                            .border(1.dp, if (isWarn) Color(0x55CF7A6B) else Color(0x558FB89A), RoundedCornerShape(8.dp))
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = msg,
                            color = Noir.Ink,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.5.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            // Main scrollable shelf
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(
                    start = 14.dp,
                    end = 14.dp,
                    top = 12.dp,
                    bottom = if (transfers.isNotEmpty()) 210.dp else 40.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                // Big native Upload button + quick Text button
                item(key = "upload-bar") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Button(
                                onClick = { filePicker.launch(arrayOf("*/*")) },
                                colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier
                                    .weight(1f)
                                    .height(50.dp),
                            ) {
                                Icon(
                                    imageVector = if (createFolder) Icons.Rounded.CreateNewFolder else Icons.Rounded.CloudUpload,
                                    contentDescription = null,
                                    modifier = Modifier.size(19.dp),
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    text = if (createFolder) "UPLOAD FOLDER" else "UPLOAD FILES",
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 12.sp,
                                    letterSpacing = 1.sp,
                                )
                            }

                            OutlinedButton(
                                onClick = { textComposerOpen = !textComposerOpen },
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.height(50.dp),
                            ) {
                                Icon(Icons.AutoMirrored.Rounded.Send, contentDescription = null, modifier = Modifier.size(17.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("TEXT", fontWeight = FontWeight.Bold, fontSize = 11.5.sp, letterSpacing = 0.8.sp)
                            }
                        }

                        // Collapsible text composer
                        AnimatedVisibility(
                            visible = textComposerOpen,
                            enter = expandVertically() + fadeIn(),
                            exit = shrinkVertically() + fadeOut(),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(Noir.Panel)
                                    .border(1.dp, Noir.Line, RoundedCornerShape(12.dp))
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                OutlinedTextField(
                                    value = textDraft,
                                    onValueChange = { textDraft = it },
                                    placeholder = { Text("Paste or type text to send to PC…", color = Noir.Faint, fontSize = 13.sp) },
                                    minLines = 3,
                                    maxLines = 6,
                                    colors = OutlinedTextFieldDefaults.colors(
                                        focusedBorderColor = Noir.LineStrong,
                                        unfocusedBorderColor = Noir.Line,
                                        focusedTextColor = Noir.Ink,
                                        unfocusedTextColor = Noir.Text,
                                        focusedContainerColor = Noir.PanelSolid,
                                        unfocusedContainerColor = Noir.PanelSolid,
                                    ),
                                    shape = RoundedCornerShape(8.dp),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.End,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    OutlinedButton(
                                        onClick = { textDraft = ""; textComposerOpen = false },
                                        shape = RoundedCornerShape(8.dp),
                                    ) {
                                        Text("CANCEL", fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                    }
                                    Spacer(Modifier.width(8.dp))
                                    Button(
                                        onClick = {
                                            val draft = textDraft.trim()
                                            if (draft.isNotEmpty()) {
                                                textDraft = ""
                                                textComposerOpen = false
                                                TransferRepository.startUploadText(context, server, draft) {
                                                    refreshShelf(silent = true)
                                                }
                                            }
                                        },
                                        enabled = textDraft.isNotBlank(),
                                        colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                                        shape = RoundedCornerShape(8.dp),
                                    ) {
                                        Text("SEND TEXT", fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                    }
                                }
                            }
                        }

                        // Group as folder toggle + search box
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(Noir.Panel)
                                .border(1.dp, Noir.Line, RoundedCornerShape(10.dp))
                                .clickable { createFolder = !createFolder }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(
                                checked = createFolder,
                                onCheckedChange = { createFolder = it },
                                colors = CheckboxDefaults.colors(
                                    checkedColor = Noir.Ink,
                                    checkmarkColor = Noir.Bg,
                                    uncheckedColor = Noir.LineStrong,
                                ),
                            )
                            Column {
                                Text("Create Folder", color = Noir.Text, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                                Text(
                                    "Group next upload selection as a ZIP folder.",
                                    color = Noir.Muted,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 10.5.sp,
                                )
                            }
                        }

                        if (files.isNotEmpty()) {
                            OutlinedTextField(
                                value = query,
                                onValueChange = { query = it },
                                placeholder = { Text("Search files…", color = Noir.Faint, fontFamily = FontFamily.Monospace, fontSize = 12.sp) },
                                leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null, tint = Noir.Muted, modifier = Modifier.size(18.dp)) },
                                trailingIcon = if (query.isNotEmpty()) {
                                    {
                                        IconButton(onClick = { query = "" }) {
                                            Icon(Icons.Rounded.Close, contentDescription = "Clear", tint = Noir.Muted, modifier = Modifier.size(16.dp))
                                        }
                                    }
                                } else {
                                    null
                                },
                                singleLine = true,
                                colors = OutlinedTextFieldDefaults.colors(
                                    focusedBorderColor = Noir.LineStrong,
                                    unfocusedBorderColor = Noir.Line,
                                    focusedTextColor = Noir.Ink,
                                    unfocusedTextColor = Noir.Text,
                                    focusedContainerColor = Noir.Panel,
                                    unfocusedContainerColor = Noir.Panel,
                                ),
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }

                // Incoming uploads from PC (with live progress bar via SSE!)
                items(pending, key = { "pending-${it.id}" }) { item ->
                    IncomingPlaceholderCard(item = item)
                }

                if (visibleFiles.isEmpty() && pending.isEmpty()) {
                    item(key = "empty") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .border(1.dp, Noir.Line, RoundedCornerShape(12.dp))
                                .padding(vertical = 36.dp, horizontal = 16.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = if (files.isEmpty()) "NO FILES ON THE SHELF" else "NO FILES MATCH YOUR SEARCH",
                                color = Noir.Faint,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                letterSpacing = 1.sp,
                            )
                        }
                    }
                }

                items(visibleFiles, key = { it.id }) { file ->
                    NativeFileCard(
                        file = file,
                        baseUrl = server.activeUrl,
                        activeDownload = activeDownloadByFileId[file.id],
                        confirmingDelete = confirmDeleteId == file.id,
                        onPreview = { previewFile = file },
                        onDownload = {
                            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                            TransferRepository.startDownload(context, server, file) {
                                refreshShelf(silent = true)
                            }
                        },
                        onCopyText = {
                            scope.launch {
                                runCatching { api.fetchTextPreview(server.activeUrl, file.id) }
                                    .onSuccess {
                                        copyToClipboard(context, it)
                                        showNotice("Text copied")
                                    }
                                    .onFailure { showNotice("Copy failed", isWarn = true) }
                            }
                        },
                        onRequestDelete = { confirmDeleteId = file.id },
                        onCancelDelete = { confirmDeleteId = null },
                        onConfirmDelete = {
                            confirmDeleteId = null
                            scope.launch {
                                runCatching { api.deleteFile(server.activeUrl, file.id) }
                                    .onSuccess {
                                        showNotice("Deleted")
                                        refreshShelf(silent = true)
                                    }
                                    .onFailure { showNotice(it.message ?: "Delete failed", isWarn = true) }
                            }
                        },
                    )
                }
            }
        }

        // Always-visible floating Transfer Dock at bottom of screen
        TransferDock(
            transfers = transfers,
            onCancel = { TransferRepository.cancel(it) },
            onRetry = { TransferRepository.retry(it) },
            onDismiss = { TransferRepository.dismiss(it) },
            modifier = Modifier.align(Alignment.BottomCenter),
        )
    }
}

@Composable
private fun IncomingPlaceholderCard(item: PendingUpload) {
    val hasProgress = item.size > 0L && item.receivedBytes > 0L
    val frac = if (hasProgress) (item.receivedBytes.toFloat() / item.size.toFloat()).coerceIn(0f, 0.996f) else 0f

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Noir.Panel)
            .border(1.dp, Noir.LineStrong, RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.Rounded.CloudUpload, contentDescription = null, tint = Noir.Silver, modifier = Modifier.size(20.dp))
            Text(
                text = item.name,
                color = Noir.Ink,
                fontWeight = FontWeight.SemiBold,
                fontSize = 13.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = if (hasProgress) formatPercent(frac * 100.0) else "Receiving…",
                color = Noir.Muted,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
            )
        }
        LuminousProgressTrack(
            fraction = frac,
            isDownload = false,
            isActive = true,
            isDone = false,
            isError = false,
            isIndeterminate = !hasProgress,
            heightDp = 5,
        )
    }
}

@Composable
private fun NativeFileCard(
    file: ShelfFile,
    baseUrl: String,
    activeDownload: TransferItem?,
    confirmingDelete: Boolean,
    onPreview: () -> Unit,
    onDownload: () -> Unit,
    onCopyText: () -> Unit,
    onRequestDelete: () -> Unit,
    onCancelDelete: () -> Unit,
    onConfirmDelete: () -> Unit,
) {
    val dlActive = activeDownload?.status == TransferStatus.ACTIVE
    val dlDone = activeDownload?.status == TransferStatus.DONE
    val dlIndeterminate = dlActive && (activeDownload?.loadedBytes ?: 0L) <= 0L

    val borderColor = when {
        dlDone -> Color(0x668FB89A)
        dlActive -> Color(0x66A9D4F2)
        else -> Noir.Line
    }
    val cardBg = when {
        dlDone -> Brush.verticalGradient(listOf(Color(0x168FB89A), Noir.Panel))
        dlActive -> Brush.verticalGradient(listOf(Color(0x16A9D4F2), Noir.Panel))
        else -> Brush.verticalGradient(listOf(Noir.Panel, Noir.Panel))
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(cardBg)
            .border(1.dp, borderColor, RoundedCornerShape(12.dp))
            .clickable(onClick = onPreview),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // File thumbnail / icon tile
            Box(
                modifier = Modifier
                    .size(78.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (file.isFolder) Color(0x1E8FB89A) else Noir.PanelSolid)
                    .border(1.dp, Noir.Line, RoundedCornerShape(10.dp)),
                contentAlignment = Alignment.Center,
            ) {
                if (file.isImage) {
                    AsyncImage(
                        model = WaterDropApi.joinUrl(baseUrl, "api/files/${file.id}/preview"),
                        contentDescription = file.name,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    Icon(
                        imageVector = fileIconFor(file),
                        contentDescription = null,
                        tint = if (file.isFolder) Noir.Ink else Noir.Silver,
                        modifier = Modifier.size(30.dp),
                    )
                }
                val badge = when {
                    file.isFolder -> "ZIP"
                    file.isVideo -> "VIDEO"
                    file.isPdf -> "PDF"
                    else -> null
                }
                if (badge != null) {
                    Text(
                        text = badge,
                        color = Noir.Ink,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        fontSize = 9.sp,
                        modifier = Modifier
                            .align(Alignment.BottomStart)
                            .padding(5.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .background(Color(0xCC08080A))
                            .border(1.dp, Noir.LineStrong, RoundedCornerShape(4.dp))
                            .padding(horizontal = 4.dp, vertical = 2.dp),
                    )
                }
            }

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = file.name,
                    color = Noir.Ink,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                Text(
                    text = buildString {
                        if (file.isFolder) append("${file.itemCount} files · ")
                        append(formatBytes(file.size))
                        append(" · ")
                        append(formatTimeLeft(file.expiresAt))
                        append(" · ↓${file.downloads}")
                    },
                    color = Noir.Muted,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 10.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(
                        onClick = onDownload,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = when {
                                dlDone -> Noir.Ok
                                dlActive -> Noir.IceBright
                                else -> Noir.Ink
                            },
                            contentColor = Noir.Bg,
                        ),
                        shape = RoundedCornerShape(7.dp),
                        contentPadding = PaddingValues(horizontal = 11.dp, vertical = 6.dp),
                        modifier = Modifier.height(32.dp),
                    ) {
                        Icon(
                            imageVector = when {
                                dlDone -> Icons.Rounded.Check
                                dlActive -> Icons.Rounded.ArrowDownward
                                else -> Icons.Rounded.Download
                            },
                            contentDescription = null,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(5.dp))
                        Text(
                            text = when {
                                dlDone -> "SAVED"
                                dlActive -> {
                                    val pct = activeDownload?.progressPercent ?: 0.0
                                    if (pct > 0.0) formatPercent(pct) else "STARTING…"
                                }
                                else -> "GET"
                            },
                            fontWeight = FontWeight.Bold,
                            fontFamily = if (dlActive) FontFamily.Monospace else FontFamily.SansSerif,
                            fontSize = 11.sp,
                            letterSpacing = 0.8.sp,
                        )
                    }

                    if (file.isText) {
                        OutlinedButton(
                            onClick = onCopyText,
                            shape = RoundedCornerShape(7.dp),
                            contentPadding = PaddingValues(horizontal = 9.dp, vertical = 4.dp),
                            modifier = Modifier.height(32.dp),
                        ) {
                            Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(13.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("COPY", fontWeight = FontWeight.Bold, fontSize = 10.5.sp)
                        }
                    }

                    Spacer(Modifier.weight(1f))

                    if (confirmingDelete) {
                        IconButton(
                            onClick = onConfirmDelete,
                            modifier = Modifier
                                .size(32.dp)
                                .clip(RoundedCornerShape(7.dp))
                                .background(Noir.DangerSoft)
                                .border(1.dp, Noir.Danger, RoundedCornerShape(7.dp)),
                        ) {
                            Icon(Icons.Rounded.Check, contentDescription = "Confirm delete", tint = Noir.Danger, modifier = Modifier.size(16.dp))
                        }
                        IconButton(
                            onClick = onCancelDelete,
                            modifier = Modifier
                                .size(32.dp)
                                .clip(RoundedCornerShape(7.dp))
                                .background(Noir.PanelSolid)
                                .border(1.dp, Noir.LineStrong, RoundedCornerShape(7.dp)),
                        ) {
                            Icon(Icons.Rounded.Close, contentDescription = "Cancel delete", tint = Noir.Silver, modifier = Modifier.size(16.dp))
                        }
                    } else {
                        IconButton(
                            onClick = onRequestDelete,
                            modifier = Modifier
                                .size(32.dp)
                                .clip(RoundedCornerShape(7.dp))
                                .background(Noir.PanelSolid)
                                .border(1.dp, Noir.Line, RoundedCornerShape(7.dp)),
                        ) {
                            Icon(Icons.Rounded.DeleteOutline, contentDescription = "Delete", tint = Noir.Muted, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }
        }

        // Inline luminous bottom progress rail right on the FileCard itself!
        if (dlActive || dlDone) {
            LuminousProgressTrack(
                fraction = activeDownload?.progressFraction ?: 0f,
                isDownload = true,
                isActive = dlActive,
                isDone = dlDone,
                isError = false,
                isIndeterminate = dlIndeterminate,
                heightDp = 3,
                modifier = Modifier.align(Alignment.BottomCenter),
            )
        }
    }
}

private fun fileIconFor(file: ShelfFile): ImageVector = when {
    file.isFolder -> Icons.Rounded.Folder
    file.isImage -> Icons.Rounded.Image
    file.isVideo -> Icons.Rounded.Movie
    file.isAudio -> Icons.Rounded.AudioFile
    file.isPdf -> Icons.Rounded.PictureAsPdf
    file.name.lowercase().endsWith(".zip") || file.name.lowercase().endsWith(".rar") || file.name.lowercase().endsWith(".7z") ->
        Icons.Rounded.FolderZip
    file.name.lowercase().let { it.endsWith(".kt") || it.endsWith(".js") || it.endsWith(".ts") || it.endsWith(".py") || it.endsWith(".json") } ->
        Icons.Rounded.Code
    file.isText -> Icons.Rounded.Description
    else -> Icons.AutoMirrored.Rounded.InsertDriveFile
}

private fun copyToClipboard(context: Context, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText("WaterDrop", text))
}
