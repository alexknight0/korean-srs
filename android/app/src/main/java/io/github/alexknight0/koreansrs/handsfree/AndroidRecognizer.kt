package io.github.alexknight0.koreansrs.handsfree

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log

/**
 * Keeps the platform speech recognizer listening: after every result or error it starts a new session (see [RestartPolicy]).
 * Offline: the on-device recognizer where there is one (API 31+), else the default one asked to prefer offline.
 * Main thread only. Android has no way to switch off the recognizer's start and stop sounds, so they can be heard
 * every time it restarts; partial results are acted on at once so a command does not wait for the session to end.
 */
class AndroidRecognizer(private val ctx: Context) : CommandListener {
    private val handler = Handler(Looper.getMainLooper())
    private var rec: SpeechRecognizer? = null
    private var onHeard: ((Heard) -> Unit)? = null
    private var released = true
    private var muted = false
    private var failures = 0
    private var firstFailureAt = 0L
    private var downloadTried = false
    /** The on-device recognizer has no English model: the default recognizer (asked to prefer offline) is used instead. */
    private var avoidOnDevice = false

    private val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, "en-US")
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 5)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.packageName)
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        // Bias the recognizer towards the command words (API 33+; ignored by older ones): it then picks "repeat" over "re peak".
        if (Build.VERSION.SDK_INT >= 33) putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS,
            arrayListOf("stop", "english", "good", "again", "wrong", "undo", "repeat", "resume", "play", "exit"))
        // Hints (a recognizer may ignore them): a longer silence before it gives up means fewer restarts, and fewer start/stop sounds.
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2000L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1500L)
    }

    override fun start(onHeard: (Heard) -> Unit) {
        this.onHeard = onHeard
        released = false; muted = false; failures = 0; downloadTried = false; avoidOnDevice = false
        create()
        listen()
    }

    override fun mute() {
        muted = true
        handler.removeCallbacksAndMessages(null)
        runCatching { rec?.cancel() }
    }

    override fun resume() {
        if (released) return
        muted = false
        handler.removeCallbacksAndMessages(null)
        handler.postDelayed({ listen() }, 100)
    }

    override fun stop() {
        released = true; muted = true
        handler.removeCallbacksAndMessages(null)
        destroy()
        onHeard = null
    }

    private fun create() {
        destroy()
        val onDevice = !avoidOnDevice && Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)
        if (!onDevice && !SpeechRecognizer.isRecognitionAvailable(ctx)) {
            problem("Speech recognition isn't available on this phone", true); released = true; return
        }
        Log.d(TAG, "recognizer: ${if (onDevice) "on-device" else "default (prefer offline)"}")
        rec = (if (onDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx) else SpeechRecognizer.createSpeechRecognizer(ctx)).also { it.setRecognitionListener(listener) }
    }

    private fun destroy() { rec?.let { runCatching { it.cancel() }; runCatching { it.destroy() } }; rec = null }

    private fun listen() {
        if (released || muted) return
        val r = rec ?: run { create(); rec } ?: return
        runCatching { r.startListening(intent) }.onFailure { Log.w(TAG, "startListening failed", it); after(RestartPolicy.forError(5, ++failures)) }
    }

    private fun problem(msg: String, fatal: Boolean) { Log.w(TAG, "problem: $msg"); onHeard?.invoke(Heard.Problem(msg, fatal)) }

    private fun deliver(b: Bundle?, partial: Boolean) {
        if (muted || released) return
        val alts = b?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.filter { it.isNotBlank() } ?: return
        if (alts.isEmpty()) return
        Log.d(TAG, "heard ${if (partial) "partial" else "final"}: $alts")
        onHeard?.invoke(Heard.Text(alts, partial))
    }

    private fun after(a: RestartAction) {
        when (a) {
            is RestartAction.Restart -> handler.postDelayed({ listen() }, a.delayMs)
            is RestartAction.Recreate -> handler.postDelayed({ create(); listen() }, a.delayMs)
            is RestartAction.Fatal -> { released = true; destroy(); problem(a.message, true) }
        }
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
        override fun onPartialResults(partialResults: Bundle?) = deliver(partialResults, true)
        override fun onResults(results: Bundle?) {
            if (muted || released) return
            failures = 0
            deliver(results, false)
            if (!muted) after(RestartPolicy.forError(0))
        }
        override fun onError(error: Int) {
            if (muted || released) return
            Log.d(TAG, "recognizer error $error")
            if (error == 7 || error == 6) { failures = 0; after(RestartPolicy.forError(error)); return }
            val now = android.os.SystemClock.uptimeMillis()
            if (failures == 0 || now - firstFailureAt > RestartPolicy.FAILURE_WINDOW_MS) { failures = 0; firstFailureAt = now }
            failures++
            if (error == 13 && !avoidOnDevice && SpeechRecognizer.isRecognitionAvailable(ctx)) {
                // No English model for the on-device recognizer: ask for it once (Android shows its own download dialog)
                // and carry on with the default recognizer meanwhile.
                if (Build.VERSION.SDK_INT >= 33 && !downloadTried) { downloadTried = true; runCatching { rec?.triggerModelDownload(intent) } }
                avoidOnDevice = true
                problem("The English speech pack is downloading; using the standard recognizer", false)
                after(RestartAction.Recreate(500)); return
            }
            after(RestartPolicy.forError(error, failures, now - firstFailureAt))
        }
    }

    private companion object { const val TAG = "MalmunHF" }
}
