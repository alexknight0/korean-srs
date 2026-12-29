package io.github.alexknight0.koreansrs.handsfree

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Voice control listens through a Bluetooth headset's mic (AirPods) when one is connected (Alex, 2026-12-28, chose this
 * knowing the cost): the headset is put in its call mode (SCO / LE audio) while voice control is on. A Bluetooth headset
 * has no other way to send its mic, so its sound is call quality (mono, narrow band) for as long as this is active, and
 * everything voice control plays goes out as voice-communication audio so it reaches the same headset. Without a headset
 * nothing changes (the phone's own mic and normal media audio).
 */
object HeadsetMic {
    /** The headset's mic is in use: players created now use [usage]. */
    @Volatile var active = false
        private set

    private var am: AudioManager? = null
    private var callback: AudioDeviceCallback? = null
    private var scoLegacy = false

    /** Audio usage for anything played while voice control is on. */
    fun usage(): Int = if (active) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA

    /** Voice control starts: use a connected headset's mic now, and one that connects later. */
    fun start(ctx: Context) {
        val a = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        am = a
        tryRoute(a)
        if (callback == null) {
            val cb = object : AudioDeviceCallback() {
                override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) { if (!active) tryRoute(a) }
                override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
                    if (active && removed.any { isHeadset(it.type) }) { release(a); tryRoute(a) } // (headset gone: back to the phone's mic)
                }
            }
            callback = cb
            a.registerAudioDeviceCallback(cb, Handler(Looper.getMainLooper()))
        }
    }

    /** Voice control ends: the headset goes back to normal (media) audio. */
    fun stop() {
        val a = am ?: return
        callback?.let { a.unregisterAudioDeviceCallback(it) }
        callback = null
        release(a)
        am = null
    }

    private fun isHeadset(type: Int) = type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && type == AudioDeviceInfo.TYPE_BLE_HEADSET)

    private fun tryRoute(a: AudioManager) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val dev = a.availableCommunicationDevices.firstOrNull { isHeadset(it.type) } ?: return
                a.mode = AudioManager.MODE_IN_COMMUNICATION
                active = a.setCommunicationDevice(dev)
                if (!active) a.mode = AudioManager.MODE_NORMAL
            } else {
                @Suppress("DEPRECATION")
                if (!a.isBluetoothScoAvailableOffCall || a.getDevices(AudioManager.GET_DEVICES_INPUTS).none { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }) return
                a.mode = AudioManager.MODE_IN_COMMUNICATION
                @Suppress("DEPRECATION") a.startBluetoothSco()
                @Suppress("DEPRECATION") a.isBluetoothScoOn = true
                scoLegacy = true; active = true
            }
            Log.d(TAG, "headset mic: active=$active")
        } catch (e: Exception) { Log.w(TAG, "headset mic failed", e); active = false; runCatching { a.mode = AudioManager.MODE_NORMAL } }
    }

    private fun release(a: AudioManager) {
        if (!active && !scoLegacy) return
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) a.clearCommunicationDevice()
            if (scoLegacy) { @Suppress("DEPRECATION") a.stopBluetoothSco(); @Suppress("DEPRECATION") a.isBluetoothScoOn = false }
            a.mode = AudioManager.MODE_NORMAL
        }
        scoLegacy = false; active = false
        Log.d(TAG, "headset mic: released")
    }

    private const val TAG = "MalmunHF"
}
