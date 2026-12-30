package dev.jubarte.waterdrop.ui.components

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.model.ShelfFile
import dev.jubarte.waterdrop.ui.theme.Noir
import kotlinx.coroutines.launch

@Composable
fun ShareLimitSetting(limit: Int, onSave: suspend (Int) -> Unit) {
    val scope = rememberCoroutineScope()
    var input by remember(limit) { mutableStateOf(limit.toString()) }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val value = input.toIntOrNull()
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = input,
            onValueChange = { if (it.length < 4 && it.all(Char::isDigit)) input = it },
            label = { Text("External link visits") },
            supportingText = { Text(if (failed) "Could not save. Check your PC." else "1–100 visits per new link") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            modifier = Modifier.weight(1f),
        )
        Button(enabled = !saving && value != limit && value != null && value in 1..100, onClick = {
            saving = true
            scope.launch {
                failed = runCatching { onSave(requireNotNull(value)) }.isFailure
                saving = false
            }
        }) { Text("Save") }
    }
}

@Composable
fun ShareDialog(file: ShelfFile, limit: Int, base: String, api: WaterDropApi, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var link by remember(file.id) { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var slow by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    fun perform(revoke: Boolean) {
        busy = true
        message = ""
        scope.launch {
            runCatching {
                if (revoke) {
                    api.revokeLinks(base, file.id)
                    link = null
                    message = "Links revoked"
                } else {
                    link = api.createLink(base, file.id) { slow = true }
                }
            }.onFailure { message = it.message ?: "Could not update links" }
            busy = false
            slow = false
        }
    }
    AlertDialog(
        containerColor = Noir.PanelSolid,
        onDismissRequest = onDismiss,
        title = { Text("External link") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(file.name, color = Noir.Ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text("$limit ${if (limit == 1) "visit" else "visits"} · Up to 24 h", color = Noir.Silver)
                if (busy) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Text(
                        if (slow) "Cloudflare is slow to publish the address. This can take several minutes. You can close this window and create the link later."
                        else "Connecting…"
                    )
                } else {
                    val url = link
                    if (url == null) {
                        Button(onClick = { perform(false) }, modifier = Modifier.fillMaxWidth()) {
                            Text("Create link", color = MaterialTheme.colorScheme.onPrimary)
                        }
                    } else {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Button(modifier = Modifier.weight(1f), onClick = {
                                val intent = Intent(Intent.ACTION_SEND).apply {
                                    type = "text/plain"
                                    putExtra(Intent.EXTRA_TEXT, url)
                                }
                                context.startActivity(Intent.createChooser(intent, null))
                            }) { Text("Share", color = MaterialTheme.colorScheme.onPrimary) }
                            OutlinedButton(modifier = Modifier.weight(1f), onClick = {
                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                cm.setPrimaryClip(ClipData.newPlainText("WaterDrop", url))
                                message = "Link copied"
                            }) { Text("Copy") }
                        }
                    }
                }
                if (message.isNotBlank()) Text(message)
            }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = { perform(true) }) { Text("Revoke links") }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Close") } },
    )
}
