package io.github.alexknight0.koreansrs.handsfree

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

/** Plays the sentence audio on its own MediaPlayer (the review screen's player and its progress bar are not involved). */
class AndroidKoreanPlayer : KoreanPlayer {
    private var current: MediaPlayer? = null

    override suspend fun play(audio: AudioRef): PlayResult {
        val path = (audio as? AudioRef.File)?.path ?: return PlayResult.Failed
        val mp = try {
            withContext(Dispatchers.IO) {
                MediaPlayer().apply {
                    try {
                        setAudioAttributes(AudioAttributes.Builder().setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).setUsage(AudioAttributes.USAGE_MEDIA).build())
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
            suspendCancellableCoroutine { k ->
                mp.setOnCompletionListener { if (k.isActive) k.resume(PlayResult.Done) }
                mp.setOnErrorListener { _, what, extra -> Log.w(TAG, "player error $what/$extra"); if (k.isActive) k.resume(PlayResult.Failed); true }
                k.invokeOnCancellation { runCatching { mp.stop() } }
                mp.start()
            }
        } finally {
            if (current === mp) current = null
            runCatching { mp.release() }
        }
    }

    override fun cancel() { current?.let { runCatching { it.stop() } } }

    private companion object { const val TAG = "MalmunHF" }
}
