package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.CardCounts
import io.github.alexknight0.koreansrs.model.DailyKind
import io.github.alexknight0.koreansrs.model.Hourly
import io.github.alexknight0.koreansrs.model.MemoryAvg
import io.github.alexknight0.koreansrs.model.PerKind
import io.github.alexknight0.koreansrs.model.StatsDaily
import io.github.alexknight0.koreansrs.model.TodayKind
import io.github.alexknight0.koreansrs.model.TrueRetentionWindow
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/** Pure helpers for the Stats screen. The Worker sends each section per kind; "Both" is added up here. */
enum class StatsFilter(val label: String) { BOTH("Both"), SPELLING("Spelling"), LISTENING("Listening") }

enum class FutureRange(val label: String, val days: Int) { MONTH("1 month", 30), QUARTER("3 months", 90), YEAR("1 year", 365) }

val CARD_TYPES = listOf("learning", "young", "mature", "relearning")

fun <T> PerKind<T>.pick(f: StatsFilter): List<T> = when (f) {
    StatsFilter.SPELLING -> listOf(spelling)
    StatsFilter.LISTENING -> listOf(listening)
    StatsFilter.BOTH -> listOf(spelling, listening)
}

/** Element-wise sum; missing entries count as zero. */
fun addLists(lists: List<List<Int>>): List<Int> {
    val n = lists.maxOfOrNull { it.size } ?: 0
    return List(n) { i -> lists.sumOf { it.getOrElse(i) { 0 } } }
}

/** One day added over the filter's kinds. [types] holds [good, again] per card type. */
data class DayTotals(
    val day: String, val types: Map<String, IntArray>, val reviews: Int, val again: Int, val ms: Long, val timed: Int, val added: Int,
) {
    fun share(type: String): Int = types.getValue(type).sum()
}

private fun DailyKind.of(type: String): List<Int> = when (type) {
    "learning" -> learning; "young" -> young; "mature" -> mature; else -> relearning
}

fun dayTotals(day: String, d: StatsDaily?, f: StatsFilter): DayTotals {
    val types = CARD_TYPES.associateWith { IntArray(2) }
    var reviews = 0; var again = 0; var ms = 0L; var timed = 0; var added = 0
    if (d != null) for (k in PerKind(d.spelling, d.listening).pick(f)) {
        for (t in CARD_TYPES) {
            val g = k.of(t).getOrElse(0) { 0 }; val a = k.of(t).getOrElse(1) { 0 }
            types.getValue(t)[0] += g; types.getValue(t)[1] += a
            reviews += g + a; again += a
        }
        ms += k.ms; timed += k.timed; added += k.added
    }
    return DayTotals(day, types, reviews, again, ms, timed, added)
}

/** The last [n] days ending at [end] ("YYYY-MM-DD"), oldest first, gaps filled with zero days. */
fun lastDays(daily: List<StatsDaily>, end: String, n: Int, f: StatsFilter): List<DayTotals> {
    val by = daily.associateBy { it.day }
    val e = LocalDate.parse(end)
    return (n - 1 downTo 0).map { i -> val day = e.minusDays(i.toLong()).toString(); dayTotals(day, by[day], f) }
}

/** Future due counts for the range; index 0 is overdue plus today. */
fun futureRange(spelling: List<Int>, listening: List<Int>, range: FutureRange, f: StatsFilter): List<Int> {
    val all = addLists(PerKind(spelling, listening).pick(f))
    return List(range.days) { all.getOrElse(it) { 0 } }
}

/** Heatmap level 0..4 from a day's count and the busiest day's count. */
fun heatLevel(count: Int, max: Int): Int = if (count <= 0 || max <= 0) 0 else min(4, 1 + floor(count.toDouble() / max * 3.999).toInt())

/** A round axis maximum for bars up to [max]. */
fun barScaleMax(max: Int): Int {
    if (max <= 0) return 1
    val mag = 10.0.pow(floor(log10(max.toDouble())))
    val step = listOf(1.0, 2.0, 5.0, 10.0).map { it * mag }.firstOrNull { max / it <= 4 } ?: (10 * mag)
    return (ceil(max / step) * step).roundToInt()
}

/** "1h 5m", "4m 20s", "35s", "0s". */
fun fmtDuration(ms: Long): String {
    val s = (ms / 1000.0).roundToInt()
    if (s < 60) return "${s}s"
    val m = s / 60
    if (m < 60) return if (s % 60 != 0 && m < 10) "${m}m ${s % 60}s" else "${m}m"
    val h = m / 60
    return if (m % 60 != 0) "${h}h ${m % 60}m" else "${h}h"
}

fun fmtPct(num: Int, den: Int): String = if (den > 0) "${(num.toDouble() / den * 100).roundToInt()}%" else "–"

/** Labels of histogram bins from their edges: "1", "2-3d"; the last bin is "N+". */
fun binLabels(edges: List<Int>, unit: String = ""): List<String> = edges.mapIndexed { i, e ->
    if (i == edges.lastIndex) "$e+$unit" else {
        val hi = edges[i + 1] - 1
        if (hi > e) "$e-$hi$unit" else "$e$unit"
    }
}

fun addCounts(c: PerKind<CardCounts>, f: StatsFilter): CardCounts = c.pick(f).let { l ->
    CardCounts(l.sumOf { it.new }, l.sumOf { it.learning }, l.sumOf { it.relearning }, l.sumOf { it.young }, l.sumOf { it.mature }, l.sumOf { it.suspended })
}

fun addToday(t: PerKind<TodayKind>, f: StatsFilter): TodayKind = t.pick(f).let { l ->
    TodayKind(l.sumOf { it.cards }, l.sumOf { it.reviews }, l.sumOf { it.again }, l.sumOf { it.ms }, l.sumOf { it.timed },
        l.sumOf { it.learning }, l.sumOf { it.young }, l.sumOf { it.mature }, l.sumOf { it.relearning })
}

/** Weighted average memory numbers over the filter's kinds; null when no card has memory data. */
fun avgMemory(avg: PerKind<MemoryAvg>, f: StatsFilter): MemoryAvg? {
    val l = avg.pick(f).filter { it.n > 0 }
    val n = l.sumOf { it.n }
    if (n == 0) return null
    return MemoryAvg(n, l.sumOf { it.difficulty * it.n } / n, l.sumOf { it.stability * it.n } / n, l.sumOf { it.retrievability * it.n } / n)
}

data class RetentionRow(val young: IntArray, val mature: IntArray, val all: IntArray)

/** True retention for one window over the filter's kinds, each as [good, again]. */
fun trueRetention(tr: PerKind<Map<String, TrueRetentionWindow>>, win: String, f: StatsFilter): RetentionRow {
    val young = IntArray(2); val mature = IntArray(2)
    for (m in tr.pick(f)) m[win]?.let { w ->
        young[0] += w.young.getOrElse(0) { 0 }; young[1] += w.young.getOrElse(1) { 0 }
        mature[0] += w.mature.getOrElse(0) { 0 }; mature[1] += w.mature.getOrElse(1) { 0 }
    }
    return RetentionRow(young, mature, intArrayOf(young[0] + mature[0], young[1] + mature[1]))
}

fun hourlyFor(h: PerKind<Hourly>, f: StatsFilter): Pair<List<Int>, List<Int>> =
    addLists(h.pick(f).map { it.reviews }) to addLists(h.pick(f).map { it.good })

/** Why the time view is empty or partial. */
fun timeNote(since: Long?, tz: String): String {
    if (since == null) return "Not recorded yet"
    val zone = runCatching { ZoneId.of(tz) }.getOrDefault(ZoneId.systemDefault())
    return "Not recorded before ${Instant.ofEpochMilli(since).atZone(zone).toLocalDate()}"
}
