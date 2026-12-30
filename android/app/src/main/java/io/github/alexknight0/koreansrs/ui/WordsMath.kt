package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.WordRow
import io.github.alexknight0.koreansrs.model.WordsPage
import java.text.Normalizer

/** Pure logic of the condensed Words page (segments, search, the one flat list). The same rules are in docs/words-view.js;
 *  both are tested against shared/words-segments.json. */
data class WordSegment(val id: String, val label: String)

/** `next` = New (cards created); `creating` = New (cards under creation): the running sync run is working on the word;
 *  `waiting` = New (cards not created): learning in the vocab API but no cards yet or waiting for sentences. */
val WORD_SEGMENTS = listOf(
    WordSegment("learning", "Learning"), WordSegment("review", "Review"), WordSegment("next", "New (cards created)"),
    WordSegment("creating", "New (cards under creation)"), WordSegment("waiting", "New (cards not created)"), WordSegment("problems", "Problems"), WordSegment("suspended", "Suspended"),
)

fun segmentLabel(id: String) = WORD_SEGMENTS.first { it.id == id }.label

/** A word of GET /words, the group (array) it came in and its segment. */
data class WordEntry(val row: WordRow, val group: String, val segment: String)

/** The segment of a row that sits in [group] (studying, next, waiting, problems). */
fun segmentOf(row: WordRow, group: String): String = row.segment ?: when (group) {
    "studying" -> if (row.cards.any { it.state == 1 || it.state == 3 }) "learning" else "review"
    "problems" -> if (row.issue == "suspended") "suspended" else "problems"
    else -> group
}

private fun groups(p: WordsPage) = listOf("studying" to p.studying, "next" to p.next, "waiting" to p.waiting, "problems" to p.problems)

/** Count of words per segment id, plus "total". */
fun segmentCounts(p: WordsPage): Map<String, Int> {
    val out = WORD_SEGMENTS.associate { it.id to 0 }.toMutableMap()
    var total = 0
    for ((g, list) in groups(p)) for (r in list) { val s = segmentOf(r, g); out[s] = out.getValue(s) + 1; total++ }
    out["total"] = total
    return out
}

/** NFC, lower case, no whitespace: "자체 휴강" and "자체휴강" are the same. */
fun normalizeWord(s: String): String = Normalizer.normalize(s, Normalizer.Form.NFC).lowercase().filterNot { it.isWhitespace() }

/** The Korean word of a row (a variant's key is "<base>#<sense>"). */
fun wordOf(row: WordRow): String = row.base ?: row.lemma

private fun texts(row: WordRow): List<String> =
    listOfNotNull(row.english, row.senseGloss).filter { it.isNotEmpty() } + (row.senses?.items?.map { it.gloss } ?: emptyList())

/** Does the row match the query (word, variant gloss, english, sense glosses)? An empty query matches everything. */
fun matchWord(row: WordRow, q: String): Boolean {
    val n = normalizeWord(q)
    if (n.isEmpty()) return true
    return normalizeWord(wordOf(row)).contains(n) || texts(row).any { normalizeWord(it).contains(n) }
}

/** 0 exact word, 1 word starts with it, 2 word contains it, 3 an English word equals it, 4 other english match; 5 no match. */
fun searchRank(row: WordRow, q: String): Int {
    val n = normalizeWord(q)
    if (n.isEmpty()) return 5
    val w = normalizeWord(wordOf(row))
    if (w == n) return 0
    if (w.startsWith(n)) return 1
    if (w.contains(n)) return 2
    val lower = Normalizer.normalize(q, Normalizer.Form.NFC).trim().lowercase()
    if (texts(row).any { t -> t.lowercase().split(Regex("[^\\p{L}\\p{N}]+")).contains(lower) }) return 3
    return if (texts(row).any { normalizeWord(it).contains(n) }) 4 else 5
}

/** Every word once: studying (server order, by due), up next and waiting (by queue position), problems, then suspended. */
fun flatList(p: WordsPage): List<WordEntry> {
    val all = groups(p).flatMap { (g, list) -> list.map { WordEntry(it, g, segmentOf(it, g)) } }
    return all.filter { it.segment != "suspended" } + all.filter { it.segment == "suspended" }
}

/** Learning-priority bands for the filter chips (1..10, 10 = studied first); the same in docs/words-view.js. */
data class PriorityBand(val id: String, val label: String, val min: Int, val max: Int)

val PRIORITY_BANDS = listOf(PriorityBand("high", "High 8–10", 8, 10), PriorityBand("mid", "Mid 4–7", 4, 7), PriorityBand("low", "Low 1–3", 1, 3))

/** Does the answer carry priorities at all? When no row has one the vocab API has no priority feature and the UI hides every control. */
fun hasPriorities(p: WordsPage): Boolean = groups(p).any { (_, l) -> l.any { it.learnPriority != null } }

/** The page with one word's priority replaced (after a change was saved); other rows are untouched. */
fun withPriority(p: WordsPage, lemma: String, priority: Int, source: String): WordsPage {
    fun fix(l: List<WordRow>) = l.map { if (it.lemma == lemma) it.copy(learnPriority = priority, prioritySource = source) else it }
    return p.copy(studying = fix(p.studying), next = fix(p.next), waiting = fix(p.waiting), problems = fix(p.problems))
}

/** The list to show: a non-empty search ignores the chip, band and sort and ranks the matches; otherwise the segment (null = all), the priority
 *  band (null = any; rows with no priority are in none) and [sortPriority] (highest first, none last, ties keep the list order). */
fun filterRows(p: WordsPage, segment: String?, q: String, band: String? = null, sortPriority: Boolean = false): List<WordEntry> {
    val all = flatList(p)
    if (normalizeWord(q).isNotEmpty()) {
        return all.withIndex().map { Triple(it.value, it.index, searchRank(it.value.row, q)) }
            .filter { it.third < 5 && matchWord(it.first.row, q) }
            .sortedWith(compareBy({ it.third }, { it.second })).map { it.first }
    }
    var out = if (segment == null) all else all.filter { it.segment == segment }
    PRIORITY_BANDS.firstOrNull { it.id == band }?.let { b -> out = out.filter { e -> e.row.learnPriority?.let { it in b.min..b.max } == true } }
    if (sortPriority) out = out.withIndex().sortedWith(compareBy({ -(it.value.row.learnPriority ?: 0) }, { it.index })).map { it.value }
    return out
}

/** A donut slice: angles in radians clockwise from 12 o'clock. */
data class DonutArc(val seg: String, val n: Int, val frac: Double, val start: Double, val end: Double)

fun donutArcs(parts: List<Pair<String, Int>>): List<DonutArc> {
    val total = parts.sumOf { it.second }
    if (total == 0) return emptyList()
    var at = 0.0
    val out = ArrayList<DonutArc>()
    for ((seg, n) in parts) {
        if (n <= 0) continue
        val frac = n.toDouble() / total
        out.add(DonutArc(seg, n, frac, at * 2 * Math.PI, (at + frac) * 2 * Math.PI))
        at += frac
    }
    return out
}

/** The slice under an angle (radians clockwise from 12 o'clock), or null. */
fun arcAt(arcs: List<DonutArc>, angle: Double): String? {
    val full = 2 * Math.PI
    val a = ((angle % full) + full) % full
    return arcs.firstOrNull { a >= it.start && a < it.end }?.seg
}

/** "Where it is" of a search result: segment label, card states, next due, queue position and generation stage. */
fun whereText(e: WordEntry, now: Long): String {
    val r = e.row
    val parts = mutableListOf(segmentLabel(e.segment))
    parts.add(if (r.cards.isEmpty()) "no cards yet" else r.cards.joinToString(", ") { "${if (it.kind == "spelling") "S" else "L"} ${cardStateLabel(it.state)}" })
    val due = r.cards.filter { it.state != 0 }.mapNotNull { it.due }
    if (due.isNotEmpty()) {
        val t = dueText(r.cards.first { it.due == due.min() }, now)
        parts.add(if (t == "due now") t else "due $t")
    }
    r.queuePosition?.let { parts.add("queue position $it") }
    r.gen?.let { parts.add(genText(it)) }
    return parts.joinToString(" · ")
}
