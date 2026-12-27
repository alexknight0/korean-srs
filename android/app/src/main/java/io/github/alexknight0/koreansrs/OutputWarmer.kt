package io.github.alexknight0.koreansrs

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.SystemClock

/**
 * Keeps the phone's audio output awake with inaudible silence, so the sentence starts without waking it first.
 *
 * Measured on the phone with AirPods: a Play tap after the clip had ended took ~500 ms to be heard, but ~300 ms while
 * the output was still active: the mixer output goes idle within about a second of silence, and the next start() has
 * to re-create the Bluetooth audio patch (70-90 ms blocking, ~130 ms more before the first frame); after ~20 s the
 * A2DP stream itself is suspended (+260 ms). Playing silence on the same kind of stream avoids both.
 *
 * It runs only while [keep] keeps being called (the review screen calls it on opening a listening card and on every
 * Play), for [HOLD_MS] after the last call, so it never drains the earbuds' battery in the background for long.
 */
class OutputWarmer {
    private val lock = Any()
    private var until = 0L
    private var thread: Thread? = null

    /** Starts the silence if it is not running, and extends it to [HOLD_MS] from now. */
    fun keep() = synchronized(lock) {
        until = SystemClock.uptimeMillis() + HOLD_MS
        if (thread?.isAlive == true) return@synchronized
        thread = Thread({ run() }, "malmun-warm").apply { isDaemon = true; start() }
    }

    /** Stops the silence now (leaving the review screen, voice control taking over). */
    fun stop() = synchronized(lock) { until = 0L }

    private fun run() {
        val track = try {
            val rate = 16000
            val size = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT).coerceAtLeast(rate / 5)
            AudioTrack.Builder()
                // Same attributes as the sentence player, so both land on the same output.
                .setAudioAttributes(AudioAttributes.Builder().setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).setUsage(AudioAttributes.USAGE_MEDIA).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(size)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
        } catch (e: Exception) { synchronized(lock) { thread = null }; return }
        try {
            track.play()
            val silence = ByteArray(3200) // 100 ms
            while (synchronized(lock) { (SystemClock.uptimeMillis() < until).also { if (!it) thread = null } }) {
                if (track.write(silence, 0, silence.size) < 0) break // blocks while its buffer is full, which paces the loop
            }
        } catch (e: Exception) {
        } finally {
            runCatching { track.stop() }; runCatching { track.release() }
            synchronized(lock) { if (thread === Thread.currentThread()) thread = null }
        }
    }

    companion object { const val HOLD_MS = 45_000L }
}
