package io.github.alexknight0.koreansrs

/**
 * The playback bar's position, as pure maths (the Controller feeds it once per frame).
 *
 * Two estimates of where the listener is in the audio:
 *  - the **early** one, a clock that starts [lagMs] after Play (the lag the output was seen to have on an earlier play,
 *    [DEFAULT_LAG_MS] when none was learnt yet), at the playback [speed];
 *  - the **measured** one, the player's own timestamp projected to now (what really reaches the speaker).
 * On a cold output (first play after the app started: nothing keeps the earbuds' stream awake) the real lag is ~100+ ms
 * longer than the learnt warm one, and the first timestamps are projected ahead of the sound. The old bar switched
 * between the two formulas at fixed moments, so its target jumped (and a "far behind" rule snapped it forward).
 * Here there is ONE target: the early estimate, with the measured one eased in over [BLEND_MS] starting at
 * [BLEND_AFTER_MS]. The shown value only moves forward, at 0.5x..1.5x of the playback speed, leaning toward the target
 * (the lean saturates at +-50%, time constant [LEAN_MS]); it never snaps, except [seek] (a real jump in the audio).
 */
class BarModel(private val speed: Float, learnedLagMs: Float) {
    private val lagMs = if (learnedLagMs >= 0f) learnedLagMs else DEFAULT_LAG_MS
    private var blendStart = -1f

    /** Milliseconds of audio the bar shows. */
    var shown = 0f
        private set

    /** The target the bar leans toward, for the debug log (null before the sound can have started). */
    var target = 0f
        private set

    /**
     * One frame: [sinceStart] ms since Play was pressed, [dt] ms since the last frame, [measured] the player's
     * timestamp projected to now (ms of audio) or null while it has no settled timestamp. Returns the position to show.
     */
    fun step(sinceStart: Float, dt: Float, measured: Float?): Float {
        val early = ((sinceStart - lagMs) * speed).coerceAtLeast(0f)
        var t = early
        if (measured != null) {
            if (blendStart < 0f) blendStart = maxOf(sinceStart, BLEND_AFTER_MS)
            val w = ((sinceStart - blendStart) / BLEND_MS).coerceIn(0f, 1f)
            t = early + w * (measured - early)
        }
        target = t
        if (t > 0f || shown > 0f) {
            val lean = ((t - shown) / LEAN_MS).coerceIn(-0.5f, 0.5f)
            shown += dt * speed * (1f + lean)
        }
        return shown
    }

    /** The audio really jumped to [pos] (not used by the Play button, which always starts over with a new model). */
    fun seek(pos: Float) { shown = pos }

    companion object {
        const val DEFAULT_LAG_MS = 300f
        const val BLEND_AFTER_MS = 500f
        const val BLEND_MS = 400f
        const val LEAN_MS = 300f
    }
}
