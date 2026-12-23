package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.CardCounts
import io.github.alexknight0.koreansrs.model.DailyKind
import io.github.alexknight0.koreansrs.model.PerKind
import io.github.alexknight0.koreansrs.model.StatsDaily
import io.github.alexknight0.koreansrs.ui.FutureRange
import io.github.alexknight0.koreansrs.ui.StatsFilter
import io.github.alexknight0.koreansrs.ui.addCounts
import io.github.alexknight0.koreansrs.ui.barScaleMax
import io.github.alexknight0.koreansrs.ui.binLabels
import io.github.alexknight0.koreansrs.ui.fmtDuration
import io.github.alexknight0.koreansrs.ui.fmtPct
import io.github.alexknight0.koreansrs.ui.futureRange
import io.github.alexknight0.koreansrs.ui.heatLevel
import io.github.alexknight0.koreansrs.ui.lastDays
import io.github.alexknight0.koreansrs.ui.timeNote
import kotlin.test.Test
import kotlin.test.assertEquals

class StatsMathTest {
    private val day = StatsDaily("2026-12-19",
        spelling = DailyKind(learning = listOf(3, 1), young = listOf(2, 0), ms = 30_000, timed = 6, added = 2),
        listening = DailyKind(learning = listOf(1, 1), mature = listOf(4, 1), ms = 10_000, timed = 7, added = 1))

    @Test
    fun filterAddsKinds() {
        val both = lastDays(listOf(day), "2026-12-19", 3, StatsFilter.BOTH)
        assertEquals(listOf("2026-12-17", "2026-12-18", "2026-12-19"), both.map { it.day })
        assertEquals(listOf(0, 0, 13), both.map { it.reviews })
        assertEquals(3, both.last().again)
        assertEquals(40_000L, both.last().ms); assertEquals(13, both.last().timed); assertEquals(3, both.last().added)
        assertEquals(2, lastDays(listOf(day), "2026-12-19", 1, StatsFilter.LISTENING).last().types.getValue("learning").sum())
        assertEquals(6, lastDays(listOf(day), "2026-12-19", 1, StatsFilter.SPELLING).last().reviews)
    }

    @Test
    fun futureRangeSumsAndPads() {
        val r = futureRange(listOf(2, 0, 1), listOf(1), FutureRange.MONTH, StatsFilter.BOTH)
        assertEquals(30, r.size); assertEquals(listOf(3, 0, 1, 0), r.take(4))
        assertEquals(listOf(2, 0), futureRange(listOf(2, 0, 1), listOf(1), FutureRange.MONTH, StatsFilter.SPELLING).take(2))
    }

    @Test
    fun heatLevels() {
        assertEquals(0, heatLevel(0, 10)); assertEquals(1, heatLevel(1, 10)); assertEquals(4, heatLevel(10, 10)); assertEquals(0, heatLevel(5, 0))
    }

    @Test
    fun scaleAndFormats() {
        assertEquals(1, barScaleMax(0)); assertEquals(8, barScaleMax(7)); assertEquals(100, barScaleMax(90))
        assertEquals("0s", fmtDuration(0)); assertEquals("35s", fmtDuration(35_000)); assertEquals("4m 20s", fmtDuration(260_000))
        assertEquals("1h 5m", fmtDuration(3_900_000)); assertEquals("–", fmtPct(0, 0)); assertEquals("75%", fmtPct(3, 4))
        assertEquals(listOf("1d", "2-3d", "4+d"), binLabels(listOf(1, 2, 4), "d"))
        assertEquals("Not recorded yet", timeNote(null, "Australia/Brisbane"))
        assertEquals("Not recorded before 2026-12-16", timeNote(1797418620890, "Australia/Brisbane"))
    }

    @Test
    fun countsAddOverFilter() {
        val c = PerKind(CardCounts(new = 2, young = 1), CardCounts(new = 1, mature = 4))
        assertEquals(3, addCounts(c, StatsFilter.BOTH).new); assertEquals(4, addCounts(c, StatsFilter.BOTH).mature)
        assertEquals(1, addCounts(c, StatsFilter.LISTENING).new)
    }
}
