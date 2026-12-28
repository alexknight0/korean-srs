package io.github.alexknight0.koreansrs

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The playback bar on a cold start (longer real lag than the learnt one, first timestamps projected ahead) and a warm one. */
class BarModelTest {
    private class Run(val shown: List<Float>, val target: List<Float>, val dt: Float)

    /**
     * Frames of 16 ms for [seconds]. The sound really starts at [trueLag] ms and plays at [speed]; the player's
     * timestamps appear from [measuredFrom] ms, projected [aheadMs] too far ahead at first (shrinking to 0 by
     * [settledAt] ms), as on a cold Bluetooth output.
     */
    private fun run(learnedLag: Float, trueLag: Float, speed: Float = 1f, measuredFrom: Float = 300f, aheadMs: Float = 130f,
                    settledAt: Float = 1500f, seconds: Float = 4f): Run {
        val bar = BarModel(speed, learnedLag)
        val dt = 16f
        val shown = ArrayList<Float>(); val target = ArrayList<Float>()
        var t = 0f
        while (t < seconds * 1000f) {
            t += dt
            val real = ((t - trueLag) * speed).coerceAtLeast(0f)
            val ahead = if (t >= settledAt) 0f else aheadMs * (1f - (t - measuredFrom).coerceAtLeast(0f) / (settledAt - measuredFrom))
            val measured = if (t >= measuredFrom) real + ahead else null
            shown.add(bar.step(t, dt, measured)); target.add(bar.target)
        }
        return Run(shown, target, dt)
    }

    private fun assertSmooth(r: Run, speed: Float) {
        var prev = 0f
        r.shown.forEachIndexed { i, s ->
            val step = s - prev
            assertTrue(step >= 0f, "the bar never steps back (frame $i: $step)")
            if (prev > 0f) assertTrue(step in (0.5f * speed * r.dt - 0.01f)..(1.5f * speed * r.dt + 0.01f), "bounded step at frame $i: $step")
            prev = s
        }
    }

    @Test
    fun coldStartNeverStepsBackNorJumps() {
        // learnt warm lag 300, this (cold) play really starts 430 ms after the tap, early timestamps run 130 ms ahead
        val r = run(learnedLag = 300f, trueLag = 430f)
        assertSmooth(r, 1f)
        // the target itself is continuous: no frame moves it by more than a frame's worth plus the blend's pull
        for (i in 1 until r.target.size) assertTrue(kotlin.math.abs(r.target[i] - r.target[i - 1]) < 40f, "target jumped at frame $i")
        val t = r.shown.size * r.dt
        assertEquals(t - 430f, r.shown.last(), 60f, "ends within 60 ms of the sound")
    }

    @Test
    fun warmStartFollowsTheSound() {
        val r = run(learnedLag = 300f, trueLag = 300f, aheadMs = 0f)
        assertSmooth(r, 1f)
        assertEquals(r.shown.size * r.dt - 300f, r.shown.last(), 30f)
    }

    @Test
    fun noLearntLagStillStartsContinuously() {
        val r = run(learnedLag = -1f, trueLag = 430f)
        assertSmooth(r, 1f)
        assertEquals(r.shown.size * r.dt - 430f, r.shown.last(), 60f)
    }

    @Test
    fun slowPlaybackKeepsToItsSpeed() {
        val r = run(learnedLag = 300f, trueLag = 430f, speed = 0.7f)
        assertSmooth(r, 0.7f)
        assertEquals((r.shown.size * r.dt - 430f) * 0.7f, r.shown.last(), 60f)
    }

    @Test
    fun withoutAnyTimestampTheClockCarriesOn() {
        val bar = BarModel(1f, 300f)
        var last = 0f
        var t = 0f
        while (t < 2000f) { t += 16f; last = bar.step(t, 16f, null) }
        assertEquals(1700f, last, 30f)
    }

    @Test
    fun seekMovesTheBarAtOnce() {
        val bar = BarModel(1f, 300f)
        bar.seek(1234f)
        assertEquals(1234f, bar.shown)
    }
}
