package io.github.alexknight0.koreansrs.handsfree

import android.content.Context

/** The hands-free settings, kept on this phone only (they are not part of the server's Options). */
class HandsFreePrefs(ctx: Context) {
    private val prefs = ctx.getSharedPreferences("malmun-handsfree", Context.MODE_PRIVATE)

    /** Seconds of silence between two plays of the Korean (1..30, default 4). */
    var pauseSeconds: Double
        get() = prefs.getFloat("pause", 4f).toDouble()
        set(v) { prefs.edit().putFloat("pause", v.coerceIn(1.0, 30.0).toFloat()).apply() }

    /** Minutes without a command after which the Korean stops repeating (1..60, default 3). */
    var timeoutMinutes: Double
        get() = prefs.getFloat("timeout", 3f).toDouble()
        set(v) { prefs.edit().putFloat("timeout", v.coerceIn(1.0, 60.0).toFloat()).apply() }

    fun settings() = HfSettings.fromUser(pauseSeconds, timeoutMinutes)
}
