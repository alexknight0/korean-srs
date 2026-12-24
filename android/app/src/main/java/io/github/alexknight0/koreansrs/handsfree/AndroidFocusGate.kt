package io.github.alexknight0.koreansrs.handsfree

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.util.Log

/** Audio focus for the Korean and the English voice: calls and other apps pause the mode, and it picks up again when focus returns. */
class AndroidFocusGate(ctx: Context) : FocusGate {
    private val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var request: AudioFocusRequest? = null

    override fun request(onEvent: (FocusEvent) -> Unit): Boolean {
        abandon()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAcceptsDelayedFocusGain(true)
            .setWillPauseWhenDucked(false) // ducking (a navigation prompt) is left to the system
            .setOnAudioFocusChangeListener({ change ->
                Log.d(TAG, "focus change $change")
                when (change) {
                    AudioManager.AUDIOFOCUS_GAIN -> onEvent(FocusEvent.Gained)
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> onEvent(FocusEvent.LostTransient)
                    AudioManager.AUDIOFOCUS_LOSS -> onEvent(FocusEvent.Lost)
                }
            }, Handler(Looper.getMainLooper()))
            .build()
        request = req
        val r = am.requestAudioFocus(req)
        Log.d(TAG, "focus request -> $r")
        return r == AudioManager.AUDIOFOCUS_REQUEST_GRANTED // DELAYED: the grant arrives as a Gained event
    }

    override fun abandon() {
        request?.let { am.abandonAudioFocusRequest(it) }
        request = null
    }

    private companion object { const val TAG = "MalmunHF" }
}
