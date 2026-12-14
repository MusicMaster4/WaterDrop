package dev.jubarte.waterdrop.transfer

import java.util.ArrayDeque
import kotlin.math.ceil
import kotlin.math.max

/**
 * Exact-byte sliding-window (2.5s) + EMA throughput tracker.
 * Reports reliable MB/s and ETA within ~160ms of the first bytes flowing.
 */
class SpeedTracker(private val windowMs: Long = 2500L) {
    private data class Sample(val atMs: Long, val bytes: Long)

    private val samples = ArrayDeque<Sample>()
    private var smoothedBps: Double = 0.0

    @Synchronized
    fun update(loadedBytes: Long, nowMs: Long = System.currentTimeMillis()): Double {
        val bytes = max(0L, loadedBytes)
        samples.addLast(Sample(nowMs, bytes))
        val cutoff = nowMs - windowMs
        while (samples.size > 2 && samples.first.atMs < cutoff) {
            samples.removeFirst()
        }
        val first = samples.first
        val dtMs = nowMs - first.atMs
        if (dtMs >= 160L && bytes > first.bytes) {
            val instant = ((bytes - first.bytes).toDouble() / dtMs.toDouble()) * 1000.0
            smoothedBps = if (smoothedBps > 0.0) {
                smoothedBps * 0.45 + instant * 0.55
            } else {
                instant
            }
        }
        return smoothedBps
    }

    @Synchronized
    fun getSpeed(): Double = smoothedBps

    @Synchronized
    fun getEtaSeconds(loadedBytes: Long, totalBytes: Long): Long {
        if (smoothedBps <= 0.0 || totalBytes <= 0L || loadedBytes >= totalBytes) return 0L
        return max(1L, ceil((totalBytes - loadedBytes).toDouble() / smoothedBps).toLong())
    }
}
