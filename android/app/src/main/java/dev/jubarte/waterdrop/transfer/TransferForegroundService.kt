package dev.jubarte.waterdrop.transfer

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import dev.jubarte.waterdrop.MainActivity
import dev.jubarte.waterdrop.R
import dev.jubarte.waterdrop.model.TransferItem
import dev.jubarte.waterdrop.model.TransferKind
import dev.jubarte.waterdrop.model.TransferStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Keeps multi-connection uploads & downloads running at full speed even when
 * the phone screen is locked or the user switches to another app, while showing
 * a clean live progress bar in the Android notification shade.
 */
class TransferForegroundService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private var updates: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val active = TransferRepository.transfers.value.filter { it.status == TransferStatus.ACTIVE }
        val notification = buildNotification(active)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        // Each file starts the service again. Keep a single collector and let
        // StateFlow conflate progress while the notification is rate limited.
        if (updates?.isActive == true) return START_NOT_STICKY
        updates = scope.launch {
            TransferRepository.transfers.collect { list ->
                val running = list.filter { it.status == TransferStatus.ACTIVE }
                if (running.isEmpty()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                } else {
                    val manager = getSystemService(NotificationManager::class.java)
                    manager?.notify(NOTIFICATION_ID, buildNotification(running))
                    delay(500)
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(
                CHANNEL_ID,
                "WaterDrop Transfers",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Live upload and download progress"
                setShowBadge(false)
            }
            manager?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(active: List<TransferItem>): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val totalBytes = active.sumOf { it.totalBytes.coerceAtLeast(0L) }
        val loadedBytes = active.sumOf { it.loadedBytes.coerceAtLeast(0L) }
        val totalSpeed = active.sumOf { it.speedBps }
        val pct = if (totalBytes > 0L) ((loadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100) else 0

        val title = when (active.size) {
            0 -> "WaterDrop transfer"
            1 -> {
                val first = active.first()
                val verb = if (first.kind == TransferKind.DOWNLOAD) "Downloading" else "Uploading"
                "$verb ${first.name}"
            }
            else -> "${active.size} active transfers"
        }

        val speedText = if (totalSpeed > 0.0) "${formatBytesCompact(totalSpeed.toLong())}/s" else "Connecting…"
        val content = if (totalBytes > 0L && loadedBytes > 0L) {
            "$speedText · ${formatBytesCompact(loadedBytes)} / ${formatBytesCompact(totalBytes)}"
        } else {
            speedText
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_waterdrop)
            .setContentTitle(title)
            .setContentText(content)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            .setProgress(100, pct, totalBytes <= 0L || loadedBytes <= 0L)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "waterdrop_transfers"
        private const val NOTIFICATION_ID = 41737

        fun startIfNeeded(context: Context) {
            runCatching {
                val intent = Intent(context, TransferForegroundService::class.java)
                ContextCompat.startForegroundService(context, intent)
            }
        }
    }
}

fun formatBytesCompact(bytes: Long): String {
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
