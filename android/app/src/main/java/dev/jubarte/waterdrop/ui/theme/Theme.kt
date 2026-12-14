package dev.jubarte.waterdrop.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import kotlin.math.ceil

/**
 * WaterDrop "Chapa Noir" design tokens — pixel-matched to the Electron desktop
 * renderer (`#08080a` obsidian canvas, `#f7f8fa` warm ivory ink, `#8fb89a` sage ok,
 * `#cf7a6b` terracotta danger, `#aeb2b8` silver accents).
 */
object Noir {
    val Bg = Color(0xFF08080A)
    val BgSoft = Color(0xFF0D0D10)
    val Panel = Color(0xFF101013)
    val PanelSolid = Color(0xFF121215)
    val PanelElevated = Color(0xFF19191F)
    val Line = Color(0x1AF7F8FA)
    val LineStrong = Color(0x3DF7F8FA)
    val Ink = Color(0xFFF7F8FA)
    val Text = Color(0xFFD7DADE)
    val Silver = Color(0xFFAEB2B8)
    val Muted = Color(0xFF878B91)
    val Faint = Color(0xFF595D63)
    val Ok = Color(0xFF8FB89A)
    val OkSoft = Color(0x288FB89A)
    val Danger = Color(0xFFCF7A6B)
    val DangerSoft = Color(0x26CF7A6B)
}

private val WaterDropColorScheme = darkColorScheme(
    primary = Noir.Ink,
    onPrimary = Noir.Bg,
    secondary = Noir.Silver,
    surfaceTint = Noir.Ink,
    surfaceContainer = Noir.PanelSolid,
    surfaceContainerHigh = Noir.PanelElevated,
    primaryContainer = Noir.PanelElevated,
    onPrimaryContainer = Noir.Ink,
    secondaryContainer = Noir.PanelElevated,
    onSecondaryContainer = Noir.Ink,
    onSecondary = Noir.Bg,
    tertiary = Noir.Ok,
    onTertiary = Noir.Bg,
    background = Noir.Bg,
    onBackground = Noir.Text,
    surface = Noir.Panel,
    onSurface = Noir.Text,
    surfaceVariant = Noir.PanelSolid,
    onSurfaceVariant = Noir.Muted,
    outline = Noir.Line,
    outlineVariant = Noir.LineStrong,
    error = Noir.Danger,
    onError = Noir.Bg,
)

// Leave typography color unspecified so nested text (especially dialog
// buttons) inherits the component's content color, including disabled states.
private val WaterDropTypography = Typography(
    headlineMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Black,
        fontSize = 26.sp,
        lineHeight = 30.sp,
        letterSpacing = (-0.3).sp,
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Bold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    labelSmall = TextStyle(
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.Medium,
        fontSize = 11.sp,
        lineHeight = 15.sp,
        letterSpacing = 0.4.sp,
    ),
)

@Composable
fun WaterDropTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = WaterDropColorScheme,
        typography = WaterDropTypography,
        content = content,
    )
}

fun formatBytes(bytes: Long): String {
    if (bytes < 1024L) return "$bytes B"
    val units = arrayOf("KB", "MB", "GB", "TB")
    var value = bytes.toDouble() / 1024.0
    var idx = 0
    while (value >= 1024.0 && idx < units.lastIndex) {
        value /= 1024.0
        idx += 1
    }
    return when {
        value >= 100 -> String.format(java.util.Locale.US, "%.0f %s", value, units[idx])
        value >= 10 -> String.format(java.util.Locale.US, "%.1f %s", value, units[idx])
        else -> String.format(java.util.Locale.US, "%.2f %s", value, units[idx])
    }
}

fun formatPercent(percent: Double): String {
    val clamped = percent.coerceIn(0.0, 100.0)
    return when {
        clamped >= 100.0 -> "100%"
        clamped > 0.0 && clamped < 10.0 -> String.format(java.util.Locale.US, "%.1f%%", clamped)
        else -> "${clamped.toInt()}%"
    }
}

fun formatEta(seconds: Long): String {
    if (seconds <= 0L) return ""
    if (seconds < 60L) return "${seconds}s"
    val mins = ceil(seconds.toDouble() / 60.0).toLong()
    if (mins < 60L) return "${mins}m"
    return "${ceil(mins.toDouble() / 60.0).toLong()}h"
}

fun formatTimeLeft(expiresAtMs: Long): String {
    val ms = expiresAtMs - System.currentTimeMillis()
    if (ms <= 0L) return "expired"
    val mins = ceil(ms.toDouble() / 60_000.0).toLong()
    if (mins < 60L) return "${mins}m"
    val hours = ceil(mins.toDouble() / 60.0).toLong()
    if (hours < 48L) return "${hours}h"
    return "${ceil(hours.toDouble() / 24.0).toLong()}d"
}
