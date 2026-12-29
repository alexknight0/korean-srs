package io.github.alexknight0.koreansrs.handsfree

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.ServiceCompat
import io.github.alexknight0.koreansrs.MainActivity
import io.github.alexknight0.koreansrs.MalmunApp
import io.github.alexknight0.koreansrs.model.baseOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

/** The four platform pieces the engine runs on. */
class HfAdapters(val listener: AndroidRecognizer, val speaker: AndroidSpeaker, val player: AndroidKoreanPlayer, val focus: AndroidFocusGate)

/**
 * Keeps hands-free listening alive with the screen off: a foreground service (mediaPlayback + microphone, so it must be
 * started while the app is visible) with an ongoing notification that has a Turn off button, and a partial wake lock so the
 * 4 s pauses do not stall. The engine itself lives in the Controller; this only hosts it.
 */
class HandsFreeService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var adapters: HfAdapters? = null
    private var wake: PowerManager.WakeLock? = null
    private var running = false
    private val controller get() = (application as MalmunApp).controller

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) { controller.stopHandsFree(); finish(); return START_NOT_STICKY }
        if (running) return START_NOT_STICKY
        running = true
        ensureChannel()
        try {
            ServiceCompat.startForeground(this, NOTIF_ID, build(HfState(on = true, phase = HfPhase.LOADING)),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } catch (e: Exception) { // e.g. started while the app was not visible: Android refuses the microphone type
            Log.w(TAG, "startForeground failed", e)
            controller.handsFreeFailed("Couldn't start hands-free listening: ${e.message}")
            finish(); return START_NOT_STICKY
        }
        HeadsetMic.start(applicationContext) // (AirPods connected: their mic, in call mode; before the players and the voice are made)
        wake = (getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "malmun:handsfree").apply { setReferenceCounted(false); acquire() }
        val a = HfAdapters(AndroidRecognizer(applicationContext), AndroidSpeaker(applicationContext), AndroidKoreanPlayer(), AndroidFocusGate(applicationContext))
        adapters = a
        scope.launch {
            val flow = controller.hfFlow
            // The notification follows the engine's state; when the engine turns off (button, "exit", this notification) the service ends.
            launch {
                var seenOn = false
                flow.collect { s ->
                    if (s.on) { seenOn = true; getSystemService(NotificationManager::class.java).notify(NOTIF_ID, build(s)) }
                    else if (seenOn) finish()
                }
            }
            controller.startHandsFree(a)
        }
        return START_NOT_STICKY
    }

    private fun finish() {
        running = false
        HeadsetMic.stop()
        scope.coroutineContext[Job]?.cancelChildren()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onTaskRemoved(rootIntent: Intent?) { controller.stopHandsFree(); finish() }

    override fun onDestroy() {
        controller.stopHandsFree()
        HeadsetMic.stop()
        adapters?.speaker?.shutdown()
        adapters = null
        wake?.let { if (it.isHeld) it.release() }
        wake = null
        scope.cancel()
        super.onDestroy()
    }

    private fun ensureChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        // Default importance (with no sound or vibration), not low: Android hides "silent" notifications on the lock screen
        // by default, and the Turn off button must be there with the phone locked in a pocket.
        nm.deleteNotificationChannel("handsfree") // the first (low importance) channel, emulator builds only
        if (nm.getNotificationChannel(CHANNEL) == null)
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Voice control", NotificationManager.IMPORTANCE_DEFAULT).apply {
                setSound(null, null); enableVibration(false); setShowBadge(false); lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            })
    }

    private fun build(s: HfState): Notification {
        val off = PendingIntent.getService(this, 1, Intent(this, HandsFreeService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Malmun voice control")
            .setContentText(notificationText(s))
            .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setContentIntent(open)
            // MediaStyle draws actions as icons only (a null icon left an empty space), and shows this one even when collapsed
            .addAction(Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel), "Turn off", off).build())
            .setStyle(Notification.MediaStyle().setShowActionsInCompactView(0))
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    companion object {
        const val ACTION_START = "io.github.alexknight0.koreansrs.HF_START"
        const val ACTION_STOP = "io.github.alexknight0.koreansrs.HF_STOP"
        private const val CHANNEL = "handsfree-on"
        private const val NOTIF_ID = 41
        private const val TAG = "MalmunHF"
    }
}

/** The state in words, for the notification and the banner. */
fun notificationText(s: HfState): String {
    val word = s.card?.let { baseOf(it.lemma) }?.takeIf { it.isNotEmpty() }
    val core = when (s.phase) {
        HfPhase.PLAYING, HfPhase.GAP, HfPhase.LOADING -> "Repeating${word?.let { " · $it" } ?: ""} · say stop, english, good, again"
        HfPhase.STOPPED -> if (s.stoppedBy == StoppedBy.TIMEOUT) "No command heard, stopped · say repeat" else "Stopped · say repeat"
        HfPhase.ENGLISH -> "Speaking the English"
        HfPhase.FOCUS_PAUSED -> "Paused: another app is playing"
        HfPhase.DONE -> s.message ?: "No more cards"
        HfPhase.SPELLING -> "Waiting: a spelling card is on screen"
        HfPhase.OFF -> "Off"
    }
    return s.micProblem?.let { "$core · $it" } ?: core
}
