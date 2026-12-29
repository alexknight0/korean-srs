package io.github.alexknight0.koreansrs.handsfree

import android.content.Context
import android.media.AudioAttributes
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.Locale
import java.util.UUID
import kotlin.coroutines.resume

/** The phone's own English text-to-speech, preferring a voice that works offline. Used for the English sentence and the short confirmations. */
class AndroidSpeaker(ctx: Context) : EnglishSpeaker {
    private val ready = CompletableDeferred<Boolean>()
    private var pending: ((Boolean) -> Unit)? = null
    private val tts: TextToSpeech = TextToSpeech(ctx.applicationContext) { status ->
        if (status != TextToSpeech.SUCCESS) { ready.complete(false); return@TextToSpeech }
        val t = tts
        t.setAudioAttributes(AudioAttributes.Builder().setUsage(HeadsetMic.usage()).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()) // (headset mic on: to the headset in call mode)
        t.language = Locale.US
        runCatching {
            t.voices?.filter { it.locale == Locale.US && !it.isNetworkConnectionRequired }?.minByOrNull { it.quality.inv() }?.let { t.voice = it }
        }
        t.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) { finish(true) }
            @Deprecated("Deprecated in Java") override fun onError(utteranceId: String?) { finish(false) }
            override fun onError(utteranceId: String?, errorCode: Int) { Log.w(TAG, "tts error $errorCode"); finish(false) }
            override fun onStop(utteranceId: String?, interrupted: Boolean) { finish(false) }
        })
        ready.complete(true)
    }

    private fun finish(ok: Boolean) { val p = pending; pending = null; p?.invoke(ok) }

    override suspend fun speak(text: String): Boolean {
        if (!ready.await()) { Log.w(TAG, "no voice: $text"); return false }
        Log.d(TAG, "say: $text")
        return suspendCancellableCoroutine { k ->
            pending = { ok -> if (k.isActive) k.resume(ok) }
            k.invokeOnCancellation { pending = null; runCatching { tts.stop() } }
            val r = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, UUID.randomUUID().toString())
            if (r != TextToSpeech.SUCCESS) finish(false)
        }
    }

    override fun cancel() { runCatching { tts.stop() } }

    /** Releases the engine (the service does this when the mode ends). */
    fun shutdown() { runCatching { tts.stop() }; runCatching { tts.shutdown() } }

    private companion object { const val TAG = "MalmunHF" }
}
