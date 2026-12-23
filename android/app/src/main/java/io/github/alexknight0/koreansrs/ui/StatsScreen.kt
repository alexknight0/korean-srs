package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Loaded
import io.github.alexknight0.koreansrs.Screen
import io.github.alexknight0.koreansrs.model.PerKind
import io.github.alexknight0.koreansrs.model.Retention
import io.github.alexknight0.koreansrs.model.Stats
import java.time.LocalDate

@Composable
fun StatsScreen(c: Controller) {
    LaunchedEffect(Unit) { if (c.screen == Screen.STATS && c.stats is Loaded.Loading) c.loadStats() }
    Column(Modifier.fillMaxSize()) { BackRow(c, "Stats")
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        when (val s = c.stats) {
            Loaded.Loading -> Text("Loading…")
            is Loaded.Failed -> Text(s.message, color = MaterialTheme.colorScheme.error)
            is Loaded.Ok -> StatsBody(s.value)
        }
    }
    }
}

@Composable
private fun Tile(label: String, value: Int, modifier: Modifier) = Tile(label, value.toString(), modifier)

@Composable
private fun Tile(label: String, value: String, modifier: Modifier) {
    Card(modifier, border = BorderStroke(1.dp, Pal.line)) { Column(Modifier.padding(12.dp)) { Text(value, style = MaterialTheme.typography.headlineMedium); Text(label, style = MaterialTheme.typography.bodySmall) } }
}

/** "87%", or a dash when there were no review-card answers. */
internal fun retentionText(r: Retention): String = r.rate?.let { "${Math.round(it * 100)}%" } ?: "–"

@Composable
private fun LegacyStats(s: Stats) {
    Text("Reviews per day (30 days)", style = MaterialTheme.typography.titleMedium)
    val max = maxOf(1, s.reviewsPerDay.maxOfOrNull { it.reviews } ?: 1)
    val againColor = CountColors.learning(Pal.dark)
    Row(Modifier.fillMaxWidth().height(100.dp).testTag("bars"), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.Bottom) {
        s.reviewsPerDay.forEachIndexed { i, d ->
            val last = i == s.reviewsPerDay.lastIndex
            // Stacked: the Again answers sit at the bottom of the day's bar in red.
            Column(Modifier.weight(1f).fillMaxHeight(maxOf(0.01f, d.reviews.toFloat() / max))) {
                if (d.reviews - d.again > 0) Box(Modifier.weight((d.reviews - d.again).toFloat()).fillMaxWidth()
                    .background(if (last) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.primary))
                if (d.again > 0) Box(Modifier.weight(d.again.toFloat()).fillMaxWidth().background(againColor))
                if (d.reviews == 0) Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.primary))
            }
        }
    }
    Row(Modifier.fillMaxWidth().testTag("bars-axis"), horizontalArrangement = Arrangement.SpaceBetween) {
        val small = MaterialTheme.typography.bodySmall
        Text(s.reviewsPerDay.firstOrNull()?.day?.drop(5) ?: "", style = small)
        Text("most ${s.reviewsPerDay.maxOfOrNull { it.reviews } ?: 0} a day · red = Again", style = small)
        Text("today", style = small)
    }
    Text("Retention (Good on review cards, 30 days)", style = MaterialTheme.typography.titleMedium)
    Row(Modifier.testTag("retention"), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((name, r) in listOf("Spelling" to s.retention.spelling, "Listening" to s.retention.listening)) {
            Card(Modifier.weight(1f), border = androidx.compose.foundation.BorderStroke(1.dp, Pal.line)) { Column(Modifier.padding(12.dp)) {
                Text(retentionText(r), style = MaterialTheme.typography.headlineMedium)
                Text("$name · ${r.good} of ${r.reviews}", style = MaterialTheme.typography.bodySmall)
            } }
        }
    }
    Text("Most often Again (30 days)", style = MaterialTheme.typography.titleMedium)
    if (s.mostAgain.isEmpty()) Text("No Again answers in the last 30 days.")
    else Column(Modifier.testTag("most-again"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (w in s.mostAgain) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(w.lemma)
                if (w.english.isNotBlank()) Text(w.english, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Text("${w.again}×  (spelling ${w.spelling}, listening ${w.listening})", style = MaterialTheme.typography.bodySmall)
        }
    }
    Text("Sentences ready for learning words", style = MaterialTheme.typography.titleMedium)
    if (s.sentencePool.isEmpty()) Text("No learning words have sentences yet.")
    else for (p in s.sentencePool) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) { Text(p.lemma); Text(p.sentences.toString()) }
}

@Composable
private fun Pill(text: String, selected: Boolean, enabled: Boolean = true, tag: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(50)
    val m = Modifier.clip(shape).let { if (selected) it.background(Pal.accent, shape) else it.background(Pal.soft, shape) }
        .let { if (enabled) it.clickable(onClick = onClick) else it }.testTag(tag).padding(horizontal = 14.dp, vertical = 7.dp)
    Text(text, modifier = m, style = MaterialTheme.typography.labelLarge,
        color = if (selected) androidx.compose.ui.graphics.Color.White else if (enabled) Pal.ink else Pal.sub.copy(alpha = 0.5f))
}

@Composable
private fun SectionCard(title: String, tag: String, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().cardLook(Pal).padding(14.dp).testTag(tag), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        content()
    }
}

@Composable
private fun Sub(text: String) = Text(text, style = MaterialTheme.typography.bodySmall, color = Pal.sub)

private val TYPE_NAMES = mapOf("learning" to "Learning", "young" to "Young", "mature" to "Mature", "relearning" to "Relearning")
private val COUNT_KEYS = listOf("new", "learning", "relearning", "young", "mature", "suspended")
private val COUNT_NAMES = mapOf("new" to "New", "suspended" to "Suspended") + TYPE_NAMES

@Composable
private fun StatsBody(s: Stats) {
    var filter by rememberSaveable { mutableStateOf(StatsFilter.BOTH) }
    var range by rememberSaveable { mutableStateOf(FutureRange.MONTH) }
    var byTime by rememberSaveable { mutableStateOf(false) }
    val dark = Pal.dark
    val tc = { n: String -> TypeColors.of(n, dark) }
    val timeOk = s.timeRecordedSince != null
    val showTime = byTime && timeOk
    val todayKey = s.today.day.ifEmpty { s.daily.lastOrNull()?.day ?: LocalDate.now().toString() }

    Row(Modifier.fillMaxWidth().testTag("filter"), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (f in StatsFilter.entries) Pill(f.label, filter == f, tag = "filter-${f.name.lowercase()}") { filter = f }
    }
    LegacyTiles(s)

    // Today
    val t = addToday(PerKind(s.today.spelling, s.today.listening), filter)
    SectionCard("Today", "st-today") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Tile("Reviews", t.reviews, Modifier.weight(1f)); Tile("Cards", t.cards, Modifier.weight(1f))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Tile("Again", if (t.again > 0) "${t.again} (${fmtPct(t.again, t.reviews)})" else "0", Modifier.weight(1f))
            Tile(if (t.timed > 0) "Time · ${fmtDuration(t.ms / t.timed)}/card" else "Time (not recorded)", if (t.timed > 0) fmtDuration(t.ms) else "–", Modifier.weight(1f))
        }
        Sub(listOf("learning" to t.learning, "young" to t.young, "mature" to t.mature, "relearning" to t.relearning).joinToString(" · ") { "${TYPE_NAMES[it.first]} ${it.second}" })
    }

    // Future due
    val fut = futureRange(s.futureDue.spelling, s.futureDue.listening, range, filter)
    SectionCard("Future due", "st-future") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { for (r in FutureRange.entries) Pill(r.label, range == r, tag = "range-${r.name.lowercase()}") { range = r } }
        SimpleBars(fut, tc("young"))
        ChartAxis("today", null, "+${fut.size - 1}d")
        Sub("Due now or today ${fut.firstOrNull() ?: 0} · tomorrow ${fut.getOrElse(1) { 0 }} · ${fut.sum()} in the next ${fut.size} days")
    }

    // Calendar
    val year = lastDays(s.daily, todayKey, 365, filter)
    val maxDay = year.maxOfOrNull { it.reviews } ?: 0
    val studied = year.count { it.reviews > 0 }
    var streak = 0
    for (i in year.indices.reversed()) { if (year[i].reviews > 0) streak++ else if (i != year.lastIndex) break }
    SectionCard("Calendar", "st-calendar") {
        Heatmap(year.map { heatLevel(it.reviews, maxDay) }, LocalDate.parse(year.first().day).dayOfWeek.value - 1)
        Sub("$studied days studied in the last year · streak $streak day${if (streak == 1) "" else "s"}")
    }

    // Reviews by card type
    val last30 = year.takeLast(30)
    val keys = CARD_TYPES
    SectionCard("Reviews", "st-reviews") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill("Count", !showTime, tag = "mode-count") { byTime = false }
            Pill("Time", showTime, enabled = timeOk, tag = "mode-time") { byTime = true }
        }
        StackedBars(last30.map { d -> keys.map { k -> if (!showTime) d.share(k).toFloat() else if (d.reviews > 0) (d.ms / 60000f) * d.share(k) / d.reviews else 0f } }, keys.map(tc))
        ChartAxis(last30.first().day.drop(5), null, "today")
        Legend(keys.map { TYPE_NAMES.getValue(it) to tc(it) })
        val totalRev = last30.sumOf { it.reviews }; val totalMs = last30.sumOf { it.ms }; val timed = last30.sumOf { it.timed }
        val days = last30.count { it.reviews > 0 }
        Sub(if (!showTime) "$totalRev reviews in 30 days · $days days studied · ${if (days > 0) Math.round(totalRev.toDouble() / days) else 0} per studied day"
            else "${fmtDuration(totalMs)} in 30 days · ${if (timed > 0) fmtDuration(totalMs / timed) else "0s"} per card")
        if (!timeOk) Sub(timeNote(s.timeRecordedSince, s.tz))
    }

    // Card counts
    val cc = addCounts(s.cardCounts, filter)
    val ccv = mapOf("new" to cc.new, "learning" to cc.learning, "relearning" to cc.relearning, "young" to cc.young, "mature" to cc.mature, "suspended" to cc.suspended)
    SectionCard("Card counts", "st-counts") {
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
            Donut(COUNT_KEYS.map { ccv.getValue(it) to tc(it) })
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for (k in COUNT_KEYS) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.size(10.dp).background(tc(k), CircleShape))
                    Text(COUNT_NAMES.getValue(k), Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                    Text(ccv.getValue(k).toString(), style = MaterialTheme.typography.titleSmall)
                }
            }
        }
        Sub("${ccv.values.sum()} cards")
    }

    // Intervals
    val iv = addLists(PerKind(s.intervals.spelling, s.intervals.listening).pick(filter))
    val ivl = binLabels(s.intervals.edges, "d")
    SectionCard("Intervals", "st-intervals") {
        SimpleBars(iv, tc("mature"))
        if (ivl.isNotEmpty()) ChartAxis(ivl.first(), ivl[ivl.size / 2], ivl.last())
        Sub("Review cards by days until they are due again")
    }

    // Card memory
    val mem = s.memory
    SectionCard("Card memory", "st-memory") {
        val a = avgMemory(mem.avg, filter)
        if (a != null) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Tile("Difficulty", "%.1f".format(a.difficulty), Modifier.weight(1f))
            Tile("Stability", "%.1f d".format(a.stability), Modifier.weight(1f))
            Tile("Retrievability", "${Math.round(a.retrievability)}%", Modifier.weight(1f))
        } else Sub("No cards with memory data yet.")
        Text("Difficulty", style = MaterialTheme.typography.titleSmall)
        SimpleBars(addLists(PerKind(mem.difficulty.spelling, mem.difficulty.listening).pick(filter)), tc("relearning"), height = 80)
        ChartAxis("easy", null, "hard")
        Text("Stability", style = MaterialTheme.typography.titleSmall)
        SimpleBars(addLists(PerKind(mem.stability.spelling, mem.stability.listening).pick(filter)), tc("mature"), height = 80)
        ChartAxis("1d", null, "1y+")
        Text("Retrievability", style = MaterialTheme.typography.titleSmall)
        SimpleBars(addLists(PerKind(mem.retrievability.spelling, mem.retrievability.listening).pick(filter)), tc("young"), height = 80)
        ChartAxis("0%", null, "100%")
    }

    // Hourly
    val (hr, hg) = hourlyFor(s.hourly, filter)
    SectionCard("Hourly breakdown", "st-hourly") {
        StackedBars(hr.mapIndexed { i, n -> listOf(hg.getOrElse(i) { 0 }.toFloat(), (n - hg.getOrElse(i) { 0 }).toFloat()) }, listOf(tc("young"), tc("relearning")), height = 90)
        ChartAxis("0h", "12h", "23h")
        Legend(listOf("Good" to tc("young"), "Again" to tc("relearning")))
    }

    // Answer buttons
    val sums = keys.associateWith { IntArray(2) }
    for (d in s.daily) { val dt = dayTotals(d.day, d, filter); for (k in keys) { sums.getValue(k)[0] += dt.types.getValue(k)[0]; sums.getValue(k)[1] += dt.types.getValue(k)[1] } }
    SectionCard("Answer buttons", "st-buttons") {
        Row { for ((i, h) in listOf("Card type", "Again", "Good", "Correct").withIndex()) Text(h, Modifier.weight(if (i == 0) 1.6f else 1f), style = MaterialTheme.typography.labelMedium, color = Pal.sub) }
        for (k in keys) { val (g, a) = sums.getValue(k).let { it[0] to it[1] }
            Row { Text(TYPE_NAMES.getValue(k), Modifier.weight(1.6f)); Text("$a", Modifier.weight(1f)); Text("$g", Modifier.weight(1f)); Text(fmtPct(g, g + a), Modifier.weight(1f)) } }
        Sub("All time")
    }

    // Added
    SectionCard("Added", "st-added") {
        SimpleBars(last30.map { it.added }, tc("learning"))
        ChartAxis(last30.first().day.drop(5), null, "today")
        Sub("New cards started per day · ${last30.sumOf { it.added }} in 30 days")
    }

    // True retention
    SectionCard("True retention", "st-retention") {
        Row { for ((i, h) in listOf("", "Young", "Mature", "Total").withIndex()) Text(h, Modifier.weight(if (i == 0) 1.2f else 1f), style = MaterialTheme.typography.labelMedium, color = Pal.sub) }
        for ((w, label) in listOf("today" to "Today", "yesterday" to "Yesterday", "week" to "Last week", "month" to "Last month", "year" to "Last year", "all" to "All time")) {
            val r = trueRetention(s.trueRetention, w, filter)
            fun cell(p: IntArray) = if (p[0] + p[1] > 0) "${fmtPct(p[0], p[0] + p[1])}\n${p[0]}/${p[0] + p[1]}" else "–"
            Row { Text(label, Modifier.weight(1.2f)); for (p in listOf(r.young, r.mature, r.all)) Text(cell(p), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall) }
        }
        Sub("Share of review answers that were Good (learning cards left out)")
    }

    LegacyStats(s)
}

/** The tiles that were the whole screen before the Anki-style sections. */
@Composable
private fun LegacyTiles(s: Stats) {
    Column(Modifier.testTag("tiles"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (row in listOf(
            listOf("Due now" to s.due.now, "Due today" to s.due.today),
            listOf("Known words" to s.known, "Learning words" to s.learning),
            listOf("Words in Malmun" to s.totals.words, "Need sentences" to s.needsSentences),
        )) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { for ((l, v) in row) Tile(l, v, Modifier.weight(1f)) }
    }
}
