package io.github.alexknight0.koreansrs.handsfree

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import io.github.alexknight0.koreansrs.MalmunApp

/** Debug builds only: `--es text "good"` is handled as if the recognizer had heard it (emulator tests without a microphone). */
class HandsFreeDebugReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val text = intent.getStringExtra("text") ?: return
        (context.applicationContext as MalmunApp).controller.hear(text)
    }
}
