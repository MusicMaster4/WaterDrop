package dev.jubarte.waterdrop.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Share
import dev.jubarte.waterdrop.ui.components.VideoFrames
import dev.jubarte.waterdrop.ui.components.ShareDialog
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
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
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.PictureAsPdf
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import coil.compose.AsyncImage
import dev.jubarte.waterdrop.R
import dev.jubarte.waterdrop.data.ShelfResult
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
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.launch

private enum class Connection { Checking, Connected, Reconnecting, ListUnavailable, Unreachable }

@Composable
fun ShelfScreen(
    server: PairedServer,
    api: WaterDropApi,
    updateState: UpdateState,
    onRouteChanged: (PairedServer) -> Unit,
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
    var files by remember(server.name) { mutableStateOf<List<ShelfFile>>(emptyList()) }
    var pending by remember(server.name) { mutableStateOf<List<PendingUpload>>(emptyList()) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val refreshRequests = remember { Channel<Unit>(Channel.CONFLATED) }
    var connection by remember(server.name) { mutableStateOf(Connection.Checking) }
    var refreshing by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<Pair<String, Boolean>?>(null) }

    var query by remember { mutableStateOf("") }
    var createFolder by remember { mutableStateOf(false) }
    var textComposerOpen by remember { mutableStateOf(false) }
    var textDraft by remember { mutableStateOf("") }
    var confirmDeleteId by remember { mutableStateOf<String?>(null) }
    var previewFile by remember { mutableStateOf<ShelfFile?>(null) }
    var shareFile by remember { mutableStateOf<ShelfFile?>(null) }
    var shareLimit by remember(server.name) { mutableStateOf(1) }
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

    fun requestRefresh() {
        refreshRequests.trySend(Unit)
    }

    fun uploadPickedUris(uris: List<Uri>) {
        if (uris.isEmpty()) return
        view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        scope.launch {
            val folderId = if (createFolder) {
                runCatching { api.createFolder(server.activeUrl) }
                    .onFailure { showNotice(it.message ?: "Could not create folder", isWarn = true) }
                    .getOrNull()
                    ?.also { requestRefresh() }
            } else {
                null
            }
            uris.forEach { uri ->
                TransferRepository.startUploadUri(
                    context = context,
                    server = server,
                    uri = uri,
                    folderId = folderId,
                    onComplete = { requestRefresh() },
                )
            }
        }
    }

    val filePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        if (uris.isNotEmpty()) uploadPickedUris(uris)
    }

    // One reader serializes polling, manual refresh and bursts of live events.
    // Returning from the background always checks the PC immediately.
    LaunchedEffect(server, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            launch {
                api.observeEvents(server.activeUrl) { event ->
                    when (event) {
                        SseEvent.FilesChanged, SseEvent.NetworkChanged -> requestRefresh()
                        is SseEvent.UploadProgress -> launch {
                            pending = pending.map { item ->
                                if (item.id != event.id) item else item.copy(
                                    receivedBytes = event.receivedBytes,
                                    size = event.totalSize.takeIf { it > 0 } ?: item.size,
                                )
                            }
                        }
                    }
                }
            }
            var misses = 0
            while (true) {
                refreshing = true
                val result = api.refreshShelf(server)
                refreshing = false
                when (result) {
                    is ShelfResult.Loaded -> {
                        misses = 0
                        connection = Connection.Connected
                        shareLimit = result.snapshot.shareLimit
                        files = result.snapshot.files
                        pending = result.snapshot.pending.filter { p -> files.none { it.id == p.id } }
                        if (result.server != server) onRouteChanged(result.server)
                    }
                    ShelfResult.ListUnavailable -> {
                        misses = 0
                        connection = Connection.ListUnavailable
                    }
                    ShelfResult.Unreachable -> {
                        misses++
                        connection = if (misses == 1) Connection.Reconnecting else Connection.Unreachable
                    }
                }
                val interval = when (connection) {
                    Connection.Reconnecting -> 2_000L
                    Connection.Unreachable, Connection.ListUnavailable -> 6_000L
                    else -> 15_000L
                }
                withTimeoutOrNull(interval) { refreshRequests.receive() }
            }
        }
    }

    // Consume each Android share once, even if the active route changes.
    LaunchedEffect(sharedUris, sharedText, server.activeUrl) {
        if (sharedUris.isNotEmpty() || !sharedText.isNullOrBlank()) {
            val uris = sharedUris.toList()
            val text = sharedText
            onConsumeShares()
            if (uris.isNotEmpty()) uploadPickedUris(uris)
            if (!text.isNullOrBlank()) {
                TransferRepository.startUploadText(context, server, text) {
                    requestRefresh()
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
        if (term.isEmpty()) files else files.filter { it.name.lowercase().contains(term) || it.linkUrl?.lowercase()?.contains(term) == true }
    }

    val hasUpdateBadge = updateState is UpdateState.Available || updateState is UpdateState.ReadyToInstall

    fun openLink(url: String) {
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
        }.onFailure { showNotice("No app available to open this link", isWarn = true) }
    }

    shareFile?.let { file ->
        ShareDialog(file, shareLimit, server.activeUrl, api, onDismiss = { shareFile = null })
    }

    if (showSettings) {
        SettingsSheet(
            shareLimit = shareLimit,
            onSaveLimit = { value ->
                api.saveShareLimit(server.activeUrl, value)
                shareLimit = value
            },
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
            onOpenLink = ::openLink,
            file = file,
            baseUrl = server.activeUrl,
            api = api,
            onDownload = {
                view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                TransferRepository.startDownload(context, server, file) { requestRefresh() }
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
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 20.dp, end = 12.dp, top = 12.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Image(
                    painter = painterResource(id = R.drawable.ic_waterdrop_logo),
                    contentDescription = "WaterDrop",
                    modifier = Modifier.size(40.dp).clip(RoundedCornerShape(12.dp)),
                )
                Column(
                    modifier = Modifier.weight(1f).padding(start = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        server.name, color = Noir.Ink, fontWeight = FontWeight.Bold,
                        fontSize = 17.sp, lineHeight = 22.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        val color = when (connection) {
                            Connection.Connected -> Noir.Ok
                            Connection.Unreachable -> Noir.Danger
                            else -> Noir.Ink
                        }
                        Box(Modifier.size(7.dp).background(color, CircleShape))
                        Text(
                            text = when (connection) {
                                Connection.Checking -> "Connecting…"
                                Connection.Connected -> "Connected · ${server.transportLabel}"
                                Connection.ListUnavailable -> "Connected · Retrying"
                                Connection.Reconnecting -> "Reconnecting…"
                                Connection.Unreachable -> "PC unreachable"
                            },
                            color = if (connection == Connection.Unreachable) Noir.Danger else Noir.Silver,
                            fontSize = 12.sp, lineHeight = 16.sp,
                        )
                    }
                }
                IconButton(onClick = { requestRefresh() }, enabled = !refreshing, modifier = Modifier.size(48.dp)) {
                    if (refreshing) {
                        CircularProgressIndicator(Modifier.size(20.dp), color = Noir.Ink, strokeWidth = 2.dp)
                    } else {
                        Icon(Icons.Rounded.Refresh, contentDescription = "Refresh", tint = Noir.Text)
                    }
                }
                IconButton(onClick = { showSettings = true }, modifier = Modifier.size(48.dp)) {
                    Icon(
                        imageVector = if (hasUpdateBadge) Icons.Rounded.SystemUpdate else Icons.Rounded.Settings,
                        contentDescription = "Settings",
                        tint = if (hasUpdateBadge) Noir.Ok else Noir.Text,
                    )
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
                    start = 20.dp, end = 20.dp, top = 16.dp, bottom = 24.dp,
                ),
            ) {
                item(key = "upload-bar") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            Button(
                                onClick = { filePicker.launch(arrayOf("*/*")) },
                                colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                                shape = RoundedCornerShape(18.dp),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 14.dp),
                                modifier = Modifier.weight(1.55f).heightIn(min = 56.dp),
                            ) {
                                Icon(
                                    if (createFolder) Icons.Rounded.CreateNewFolder else Icons.Rounded.CloudUpload,
                                    contentDescription = null, modifier = Modifier.size(22.dp),
                                )
                                Spacer(Modifier.width(10.dp))
                                Text(if (createFolder) "Upload folder" else "Upload files", fontWeight = FontWeight.Bold, fontSize = 15.sp)
                            }
                            Button(
                                onClick = { textComposerOpen = !textComposerOpen },
                                colors = ButtonDefaults.buttonColors(containerColor = Noir.PanelElevated, contentColor = Noir.Ink),
                                shape = RoundedCornerShape(18.dp),
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 14.dp),
                                modifier = Modifier.weight(1f).heightIn(min = 56.dp),
                            ) {
                                Icon(Icons.AutoMirrored.Rounded.Send, contentDescription = null, modifier = Modifier.size(19.dp))
                                Spacer(Modifier.width(8.dp))
                                Text("Text", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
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
                                        focusedBorderColor = Noir.Ink,
                                        unfocusedBorderColor = Color.Transparent,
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
                                        Text("Cancel", fontSize = 14.sp, fontWeight = FontWeight.Bold)
                                    }
                                    Spacer(Modifier.width(12.dp))
                                    Button(
                                        onClick = {
                                            val draft = textDraft.trim()
                                            if (draft.isNotEmpty()) {
                                                textDraft = ""
                                                textComposerOpen = false
                                                TransferRepository.startUploadText(context, server, draft) {
                                                    requestRefresh()
                                                }
                                            }
                                        },
                                        enabled = textDraft.isNotBlank(),
                                        colors = ButtonDefaults.buttonColors(containerColor = Noir.Ink, contentColor = Noir.Bg),
                                        shape = RoundedCornerShape(8.dp),
                                    ) {
                                        Text("Send text", fontSize = 14.sp, fontWeight = FontWeight.Bold)
                                    }
                                }
                            }
                        }

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .toggleable(createFolder, role = Role.Switch) { createFolder = it }
                                .padding(horizontal = 6.dp)
                                .heightIn(min = 52.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(Icons.Rounded.FolderZip, null, tint = Noir.Silver, modifier = Modifier.size(22.dp))
                            Text("Group files into a ZIP", color = Noir.Text, fontSize = 14.sp, modifier = Modifier.weight(1f))
                            Switch(
                                checked = createFolder,
                                onCheckedChange = null,
                                colors = SwitchDefaults.colors(
                                    checkedTrackColor = Noir.Ink, uncheckedTrackColor = Noir.PanelElevated,
                                    uncheckedBorderColor = Noir.LineStrong, uncheckedThumbColor = Noir.Silver,
                                ),
                            )
                        }

                        if (files.isNotEmpty()) {
                            OutlinedTextField(
                                value = query,
                                onValueChange = { query = it },
                                placeholder = { Text("Search files", color = Noir.Silver, fontSize = 14.sp) },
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
                                    focusedBorderColor = Noir.Ink,
                                    unfocusedBorderColor = Color.Transparent,
                                    focusedTextColor = Noir.Ink,
                                    unfocusedTextColor = Noir.Text,
                                    focusedContainerColor = Noir.Panel,
                                    unfocusedContainerColor = Noir.Panel,
                                ),
                                shape = RoundedCornerShape(18.dp),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }

                item(key = "list-gap") { Spacer(Modifier.height(12.dp)) }

                // Incoming uploads from PC (with live progress bar via SSE!)
                items(pending, key = { "pending-${it.id}" }) { item ->
                    IncomingPlaceholderCard(item = item)
                    Spacer(Modifier.height(12.dp))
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
                                text = when {
                                    files.isNotEmpty() -> "No files match your search"
                                    connection == Connection.Connected -> "No files on the shelf"
                                    connection == Connection.Unreachable -> "Check that WaterDrop is open on your PC."
                                    connection == Connection.ListUnavailable -> "Couldn’t load files. Retrying…"
                                    else -> "Connecting to your PC…"
                                },
                                color = Noir.Silver,
                                fontSize = 14.sp,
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
                        onPreview = { file.linkUrl?.let(::openLink) ?: run { previewFile = file } },
                        onShare = { shareFile = file },
                        onDownload = {
                            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                            TransferRepository.startDownload(context, server, file) {
                                requestRefresh()
                            }
                        },
                        onCopyText = {
                            scope.launch {
                                runCatching { file.linkUrl ?: api.fetchTextPreview(server.activeUrl, file.id) }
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
                                        requestRefresh()
                                    }
                                    .onFailure { showNotice(it.message ?: "Delete failed", isWarn = true) }
                            }
                        },
                    )
                }
            }

            TransferDock(
                transfers = transfers,
                onCancel = { TransferRepository.cancel(it) },
                onRetry = { TransferRepository.retry(it) },
                onDismiss = { TransferRepository.dismiss(it) },
            )
        }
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
    onShare: () -> Unit,
    onDownload: () -> Unit,
    onCopyText: () -> Unit,
    onRequestDelete: () -> Unit,
    onCancelDelete: () -> Unit,
    onConfirmDelete: () -> Unit,
) {
    val dlActive = activeDownload?.status == TransferStatus.ACTIVE
    val dlDone = activeDownload?.status == TransferStatus.DONE
    val dlIndeterminate = dlActive && (activeDownload?.loadedBytes ?: 0L) <= 0L

    var menuOpen by remember { mutableStateOf(false) }

    if (confirmingDelete) {
        AlertDialog(
            onDismissRequest = onCancelDelete,
            title = { Text("Delete from shelf?") },
            text = { Text(file.name) },
            confirmButton = {
                TextButton(onClick = onConfirmDelete) { Text("Delete", color = Noir.Danger) }
            },
            dismissButton = { TextButton(onClick = onCancelDelete) { Text("Cancel") } },
        )
    }

    Column {
        Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClickLabel = if (file.linkUrl != null) "Open link" else "Preview", onClick = onPreview)
                    .padding(vertical = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val tint = when {
                    file.isFolder -> Noir.Ok
                    file.isPdf -> Noir.Danger
                    file.isText || file.isVideo -> Noir.Ink
                    else -> Noir.Silver
                }
                Box(
                    modifier = Modifier.size(if (file.isVideo) 74.dp else 46.dp, 46.dp)
                        .clip(RoundedCornerShape(12.dp)).background(tint.copy(alpha = 0.12f)),
                    contentAlignment = Alignment.Center,
                ) {
                    if (file.isVideo) {
                        VideoFrames(baseUrl, file.id, Modifier.fillMaxSize())
                    } else if (file.isImage) {
                        AsyncImage(
                            model = WaterDropApi.joinUrl(baseUrl, "api/files/${file.id}/preview"),
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else {
                        Icon(fileIconFor(file), null, tint = tint, modifier = Modifier.size(24.dp))
                    }
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    val display = file.linkUrl?.removePrefix("https://") ?: file.name
                    // Reserve the extension even when the name is too long for one line.
                    val suffix = file.name.substringAfterLast('.', "")
                        .takeIf { file.linkUrl == null && !file.isFolder && it.length in 1..6 }?.let { ".$it" }.orEmpty()
                    Row(Modifier.clearAndSetSemantics { contentDescription = display }) {
                        Text(
                            text = display.removeSuffix(suffix),
                            color = Noir.Ink, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, lineHeight = 20.sp,
                            maxLines = if (file.linkUrl == null) 1 else 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                        )
                        if (suffix.isNotEmpty()) {
                            Text(suffix, color = Noir.Ink, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, lineHeight = 20.sp, maxLines = 1)
                        }
                    }
                    Text(
                        text = buildString {
                            if (file.isFolder) append("${file.itemCount} files · ")
                            append(formatBytes(file.size))
                            append(" · ")
                            append(formatTimeLeft(file.expiresAt))
                            if (file.downloads > 0) append(" · ↓${file.downloads}")
                        },
                        color = Noir.Silver, fontSize = 12.sp, lineHeight = 16.sp,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            IconButton(
                onClick = onDownload, enabled = !dlActive, modifier = Modifier.size(48.dp),
            ) {
                Box(
                    modifier = Modifier.size(40.dp).background(if (dlDone) Noir.OkSoft else Noir.Line, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = when {
                            dlDone -> Icons.Rounded.Check
                            dlActive -> Icons.Rounded.ArrowDownward
                            else -> Icons.Rounded.Download
                        },
                        contentDescription = when {
                            dlDone -> "Saved ${file.name}"
                            dlActive -> "Downloading ${file.name}"
                            else -> "Download ${file.name}"
                        },
                        tint = if (dlDone) Noir.Ok else Noir.Ink,
                        modifier = Modifier.size(22.dp),
                    )
                }
            }
            Box {
                IconButton(onClick = { menuOpen = true }, modifier = Modifier.size(48.dp)) {
                    Icon(Icons.Rounded.MoreVert, contentDescription = "More options for ${file.name}", tint = Noir.Silver)
                }
                DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }, containerColor = Noir.PanelElevated) {
                    if (!file.isFolder) {
                        DropdownMenuItem(
                            text = { Text("Share external link") },
                            leadingIcon = { Icon(Icons.Rounded.Share, null) },
                            onClick = { menuOpen = false; onShare() },
                        )
                    }
                    if (file.isText) {
                        DropdownMenuItem(
                            text = { Text(if (file.linkUrl != null) "Copy link" else "Copy text") },
                            leadingIcon = { Icon(Icons.Rounded.ContentCopy, null) },
                            onClick = { menuOpen = false; onCopyText() },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text("Delete", color = Noir.Danger) },
                        leadingIcon = { Icon(Icons.Rounded.DeleteOutline, null, tint = Noir.Danger) },
                        onClick = { menuOpen = false; onRequestDelete() },
                    )
                }
            }
        }
        if (dlActive || dlDone) {
            LuminousProgressTrack(
                fraction = activeDownload?.progressFraction ?: 0f,
                isDownload = true,
                isActive = dlActive,
                isDone = dlDone,
                isError = false,
                isIndeterminate = dlIndeterminate,
                heightDp = 3,
            )
        } else {
            HorizontalDivider(color = Noir.Line)
        }
    }
}

private fun fileIconFor(file: ShelfFile): ImageVector = when {
    file.isFolder -> Icons.Rounded.Folder
    file.isImage -> Icons.Rounded.Image
    file.linkUrl != null -> Icons.Rounded.Link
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
