package dev.jubarte.waterdrop.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jubarte.waterdrop.model.TransferItem
import dev.jubarte.waterdrop.model.TransferKind
import dev.jubarte.waterdrop.model.TransferStatus
import dev.jubarte.waterdrop.ui.theme.Noir
import dev.jubarte.waterdrop.ui.theme.formatBytes
import dev.jubarte.waterdrop.ui.theme.formatEta
import dev.jubarte.waterdrop.ui.theme.formatPercent
import kotlin.math.roundToInt

/**
 * Floating bottom Transfer Dock — always visible regardless of scroll position.
 *
 * Uses a clean 3-tier layout per transfer card so speed & ETA NEVER crush the
 * progress bar:
 *   Row 1: Animated directional badge + filename + tabular % + compact action
 *   Row 2: Dedicated 100%-width luminous progress bar (with GPU sheen & start sweep)
 *   Row 3: Bright live speed + ETA + 16x/gzip boost tag (left) | bytes (right)
 */
@Composable
fun TransferDock(
    transfers: List<TransferItem>,
    onCancel: (String) -> Unit,
    onRetry: (String) -> Unit,
    onDismiss: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var collapsed by remember { mutableStateOf(false) }

    AnimatedVisibility(
        visible = transfers.isNotEmpty(),
        enter = slideInVertically(
            initialOffsetY = { it / 2 },
            animationSpec = spring(stiffness = Spring.StiffnessMediumLow, dampingRatio = 0.85f),
        ) + fadeIn(tween(220)),
        exit = slideOutVertically(targetOffsetY = { it / 2 }) + fadeOut(tween(180)),
        modifier = modifier,
    ) {
        val activeCount = transfers.count { it.status == TransferStatus.ACTIVE }
        val totalSpeed = transfers
            .filter { it.status == TransferStatus.ACTIVE }
            .sumOf { it.speedBps }
        val showHeader = transfers.size > 1 || collapsed

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 10.dp, vertical = 8.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(Color(0xF2121216))
                .border(1.dp, Noir.LineStrong, RoundedCornerShape(14.dp)),
        ) {
            if (showHeader) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0x0AF7F8FA))
                        .clickable { collapsed = !collapsed }
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = if (activeCount > 0) {
                            "$activeCount ACTIVE ${if (activeCount == 1) "TRANSFER" else "TRANSFERS"}"
                        } else {
                            "${transfers.size} ${if (transfers.size == 1) "TRANSFER" else "TRANSFERS"}"
                        },
                        color = Noir.Ink,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        fontSize = 11.sp,
                        letterSpacing = 0.8.sp,
                    )
                    Spacer(Modifier.weight(1f))
                    if (totalSpeed > 0.0) {
                        Text(
                            text = "${formatBytes(totalSpeed.toLong())}/s",
                            color = Noir.Ice,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            fontSize = 11.sp,
                        )
                        Spacer(Modifier.width(6.dp))
                    }
                    Icon(
                        imageVector = if (collapsed) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                        contentDescription = if (collapsed) "Expand transfers" else "Collapse transfers",
                        tint = Noir.Muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            AnimatedVisibility(
                visible = !collapsed,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 290.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    transfers.forEachIndexed { index, item ->
                        if (index > 0 || showHeader) {
                            HorizontalDivider(color = Noir.Line, thickness = 1.dp)
                        }
                        TransferCard(
                            item = item,
                            onCancel = { onCancel(item.id) },
                            onRetry = { onRetry(item.id) },
                            onDismiss = { onDismiss(item.id) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TransferCard(
    item: TransferItem,
    onCancel: () -> Unit,
    onRetry: () -> Unit,
    onDismiss: () -> Unit,
) {
    val isActive = item.status == TransferStatus.ACTIVE
    val isDone = item.status == TransferStatus.DONE
    val isError = item.status == TransferStatus.ERROR
    val isDownload = item.kind == TransferKind.DOWNLOAD
    val isIndeterminate = isActive && item.loadedBytes <= 0L

    val animatedFraction by animateFloatAsState(
        targetValue = item.progressFraction,
        animationSpec = tween(durationMillis = 120, easing = LinearEasing),
        label = "txProgress",
    )

    val rowBg = when {
        isDone -> Color(0x148FB89A)
        isError -> Color(0x14CF7A6B)
        else -> Color.Transparent
    }

    val pctLabel = when {
        isDone -> "Done"
        isError -> "Error"
        isIndeterminate -> "Starting"
        else -> formatPercent(item.progressPercent)
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(rowBg)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Row 1: Directional animated icon + filename + tabular percentage + compact action
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            DirectionBadge(kind = item.kind, status = item.status)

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
                text = pctLabel,
                color = when {
                    isDone -> Noir.Ok
                    isError -> Noir.Danger
                    else -> Noir.Ink
                },
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                fontSize = 11.5.sp,
            )

            if (isError) {
                IconButton(
                    onClick = onRetry,
                    modifier = Modifier
                        .size(28.dp)
                        .clip(RoundedCornerShape(7.dp))
                        .background(Color(0x0FF7F8FA)),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Retry",
                        tint = Noir.Ink,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }

            IconButton(
                onClick = if (isActive) onCancel else onDismiss,
                modifier = Modifier
                    .size(28.dp)
                    .clip(RoundedCornerShape(7.dp))
                    .background(Color(0x0FF7F8FA)),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = if (isActive) "Cancel" else "Dismiss",
                    tint = Noir.Silver,
                    modifier = Modifier.size(15.dp),
                )
            }
        }

        // Row 2: Dedicated 100%-width luminous progress bar
        LuminousProgressTrack(
            fraction = animatedFraction,
            isDownload = isDownload,
            isActive = isActive,
            isDone = isDone,
            isError = isError,
            isIndeterminate = isIndeterminate,
        )

        // Row 3: Dedicated telemetry footer (speed + ETA + boost chip | bytes)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                modifier = Modifier.weight(1f),
            ) {
                when {
                    isDone -> {
                        Text(
                            text = if (isDownload) "Saved to Downloads/WaterDrop" else "Uploaded to PC",
                            color = Noir.Ok,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    isError -> {
                        Text(
                            text = item.errorMessage ?: "Transfer paused · tap retry",
                            color = Noir.Danger,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    item.speedBps > 0.0 -> {
                        Text(
                            text = "${formatBytes(item.speedBps.toLong())}/s",
                            color = Noir.Ink,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            fontSize = 11.sp,
                        )
                        if (item.etaSeconds > 0L) {
                            Text(
                                text = "· ${formatEta(item.etaSeconds)}",
                                color = Noir.Muted,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                            )
                        } else if (item.progressPercent >= 99.0) {
                            Text(
                                text = "· Saving…",
                                color = Noir.Muted,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                            )
                        }
                        val boost = when {
                            item.compressed -> "gzip"
                            item.parallelCount >= 2 -> "${item.parallelCount}×"
                            else -> ""
                        }
                        if (boost.isNotEmpty()) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(4.dp))
                                    .background(Color(0x16F7F8FA))
                                    .border(1.dp, Noir.Line, RoundedCornerShape(4.dp))
                                    .padding(horizontal = 4.dp, vertical = 1.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Bolt,
                                    contentDescription = null,
                                    tint = if (isDownload) Noir.Ice else Noir.Ink,
                                    modifier = Modifier.size(10.dp),
                                )
                                Text(
                                    text = boost,
                                    color = Noir.Silver,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 10.sp,
                                )
                            }
                        }
                    }
                    else -> {
                        Text(
                            text = if (item.progressPercent >= 99.0) "Finalizing…" else "Connecting…",
                            color = Noir.Muted,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        )
                    }
                }
            }

            Spacer(Modifier.width(8.dp))

            val byteLabel = when {
                isActive && item.totalBytes > 0L && item.loadedBytes > 0L ->
                    "${formatBytes(item.loadedBytes)} / ${formatBytes(item.totalBytes)}"
                item.totalBytes > 0L -> formatBytes(item.totalBytes)
                else -> ""
            }
            if (byteLabel.isNotEmpty()) {
                Text(
                    text = byteLabel,
                    color = Noir.Muted,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun DirectionBadge(kind: TransferKind, status: TransferStatus) {
    val isActive = status == TransferStatus.ACTIVE
    val isDone = status == TransferStatus.DONE
    val isError = status == TransferStatus.ERROR
    val isDownload = kind == TransferKind.DOWNLOAD

    val bg = when {
        isDone -> Noir.OkSoft
        isError -> Noir.DangerSoft
        isDownload -> Noir.IceSoft
        else -> Color(0x14F7F8FA)
    }
    val border = when {
        isDone -> Color(0x668FB89A)
        isError -> Color(0x5ECF7A6B)
        isDownload -> Color(0x44A9D4F2)
        else -> Color(0x28F7F8FA)
    }
    val tint = when {
        isDone -> Noir.Ok
        isError -> Noir.Danger
        isDownload -> Noir.Ice
        else -> Noir.Ink
    }

    val motionY = if (isActive) {
        val infinite = rememberInfiniteTransition(label = "arrowMotion")
        val y by infinite.animateFloat(
            initialValue = if (isDownload) -2f else 2f,
            targetValue = if (isDownload) 2.2f else -2.2f,
            animationSpec = infiniteRepeatable(
                animation = tween(550, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "arrowY",
        )
        y
    } else {
        0f
    }

    val doneScale by animateFloatAsState(
        targetValue = if (isDone) 1f else 0.96f,
        animationSpec = spring(dampingRatio = 0.55f, stiffness = Spring.StiffnessMedium),
        label = "doneScale",
    )

    Box(
        modifier = Modifier
            .size(28.dp)
            .graphicsLayer(scaleX = doneScale, scaleY = doneScale)
            .clip(RoundedCornerShape(8.dp))
            .background(bg)
            .border(1.dp, border, RoundedCornerShape(8.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = when {
                isDone -> Icons.Rounded.Check
                isError -> Icons.Rounded.ErrorOutline
                isDownload -> Icons.Rounded.ArrowDownward
                else -> Icons.Rounded.ArrowUpward
            },
            contentDescription = null,
            tint = tint,
            modifier = Modifier
                .size(15.dp)
                .offset { IntOffset(0, motionY.roundToInt()) },
        )
    }
}

@Composable
fun LuminousProgressTrack(
    fraction: Float,
    isDownload: Boolean,
    isActive: Boolean,
    isDone: Boolean,
    isError: Boolean,
    isIndeterminate: Boolean,
    heightDp: Int = 7,
    modifier: Modifier = Modifier,
) {
    var trackWidthPx by remember { mutableStateOf(0) }
    val fillBrush = when {
        isDone -> Brush.horizontalGradient(listOf(Noir.Ok, Noir.Ok))
        isError -> Brush.horizontalGradient(listOf(Noir.Danger, Noir.Danger))
        isDownload -> Brush.horizontalGradient(listOf(Color(0xFF7FB8DF), Noir.IceBright))
        else -> Brush.horizontalGradient(listOf(Color(0xB8F7F8FA), Color.White))
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(heightDp.dp)
            .clip(RoundedCornerShape(99.dp))
            .background(Color(0x18F7F8FA))
            .onSizeChanged { trackWidthPx = it.width },
    ) {
        if (isIndeterminate) {
            val infinite = rememberInfiniteTransition(label = "indeterminate")
            val sweep by infinite.animateFloat(
                initialValue = -0.42f,
                targetValue = 1.05f,
                animationSpec = infiniteRepeatable(
                    animation = tween(1100, easing = FastOutSlowInEasing),
                    repeatMode = RepeatMode.Restart,
                ),
                label = "indeterminateX",
            )
            Box(
                modifier = Modifier
                    .fillMaxWidth(0.42f)
                    .fillMaxHeight()
                    .graphicsLayer { translationX = sweep * trackWidthPx }
                    .clip(RoundedCornerShape(99.dp))
                    .background(fillBrush),
            )
        } else {
            val clamped = fraction.coerceIn(0f, 1f)
            Box(
                modifier = Modifier
                    .fillMaxWidth(clamped)
                    .fillMaxHeight()
                    .clip(RoundedCornerShape(99.dp))
                    .background(fillBrush),
            ) {
                if (isActive && !isDone && !isError && clamped > 0.03f) {
                    val infinite = rememberInfiniteTransition(label = "sheen")
                    val sheenX by infinite.animateFloat(
                        initialValue = -0.6f,
                        targetValue = 1.6f,
                        animationSpec = infiniteRepeatable(
                            animation = tween(1150, easing = LinearEasing),
                            repeatMode = RepeatMode.Restart,
                        ),
                        label = "sheenSlide",
                    )
                    Box(
                        modifier = Modifier
                            .fillMaxWidth(0.55f)
                            .fillMaxHeight()
                            .graphicsLayer { translationX = sheenX * (trackWidthPx * clamped) }
                            .background(
                                Brush.horizontalGradient(
                                    listOf(Color.Transparent, Color(0x88FFFFFF), Color.Transparent),
                                ),
                            ),
                    )
                }
            }
        }
    }
}
