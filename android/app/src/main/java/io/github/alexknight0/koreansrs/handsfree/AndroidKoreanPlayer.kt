package io.github.alexknight0.koreansrs.handsfree

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Plays the sentence audio on its own MediaPlayer; it reports how far it is, and the Controller shows that on the review screen's bar. */
class AndroidKoreanPlayer : KoreanPlayer {
    private var current: MediaPlayer? = null

    override suspend fun play(audio: AudioRef, onProgress: (Float) -> Unit): PlayResult {
        val path = (audio as? AudioRef.File)?.path ?: return PlayResult.Failed
        val mp = try {
            withContext(Dispatchers.IO) {
                MediaPlayer().apply {
                    try {
                        setAudioAttributes(AudioAttributes.Builder().setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).setUsage(HeadsetMic.usage()).build()) // (headset mic on: to the headset in call mode)
                        setDataSource(path)
                        prepare()
                    } catch (e: Exception) { release(); throw e }
                }
            }
        } catch (e: CancellationException) { throw e
        } catch (e: Exception) { Log.w(TAG, "prepare failed", e); return PlayResult.Failed }
        current = mp
        Log.d(TAG, "play ${path.substringAfterLast('/')} (${mp.duration} ms)")
        return try {
            coroutineScope {
                val ended = CompletableDeferred<PlayResult>()
                mp.setOnCompletionListener { ended.complete(PlayResult.Done) }
                mp.setOnErrorListener { _, what, extra -> Log.w(TAG, "player error $what/$extra"); ended.complete(PlayResult.Failed); true }
                mp.start()
                val ticker = launch {
                    val dur = mp.duration.toFloat().coerceAtLeast(1f)
                    var shown = 0f // ms the bar shows: a steady clock leaning toward the player's own (coarse) position
                    var last = SystemClock.uptimeMillis()
                    while (true) {
                        delay(16)
                        val now = SystemClock.uptimeMillis()
                        // Like the review screen's own player: where the sound reaching the speaker is (getTimestamp: output latency
                        // included), and the player's coarse currentPosition only until it has measured one.
                        val ts = runCatching { mp.timestamp }.getOrNull()
                        val target = if (ts != null && ts.anchorMediaTimeUs > 0 && ts.anchorSystemNanoTime > 0)
                            ts.anchorMediaTimeUs / 1000f + (System.nanoTime() - ts.anchorSystemNanoTime) / 1_000_000f * ts.mediaClockRate
                        else runCatching { mp.currentPosition }.getOrDefault(0).toFloat()
                        shown += (now - last) * (1f + ((target - shown) / 300f).coerceIn(-0.5f, 0.5f)); last = now
                        onProgress((shown / dur).coerceIn(0f, 1f))
                    }
                }
                try { ended.await() } finally { ticker.cancel(); if (!ended.isCompleted) runCatching { mp.stop() } }
            }
        } finally {
            if (current === mp) current = null
            runCatching { mp.release() }
        }
    }

    override fun cancel() { current?.let { runCatching { it.stop() } } }

    private companion object { const val TAG = "MalmunHF" }
}
