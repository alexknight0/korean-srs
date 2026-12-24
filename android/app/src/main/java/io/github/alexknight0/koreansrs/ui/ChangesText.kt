package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.ChangeEntry
import io.github.alexknight0.koreansrs.model.WordEvidence
import io.github.alexknight0.koreansrs.model.EvidenceEvent
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

/** Pure text of the Changes page and word evidence; the same wording as docs/words-view.js (the Worker writes the "why"). */
val CHANGE_FILTERS = listOf("all" to "All", "demotion" to "Demotions", "promotion" to "Promotions")

/** "known → learning" (a null `from` is "unknown"). */
fun changeArrow(c: ChangeEntry) = "${c.from ?: "unknown"} → ${c.to}"

/** "just now", "5 min ago", "3 h ago", "2 d ago", then the date. */
fun agoText(at: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val m = maxOf(0L, Math.round((now - at) / 60_000.0))
    return when {
        m < 1 -> "just now"
        m < 60 -> "$m min ago"
        m < 60 * 24 -> "${Math.round(m / 60.0)} h ago"
        m < 60 * 24 * 14 -> "${Math.round(m / 60.0 / 24)} d ago"
        else -> DateTimeFormatter.ofPattern("d MMM yyyy", Locale.ENGLISH).withZone(zone).format(Instant.ofEpochMilli(at))
    }
}

/** Reverted rows and revert rows themselves cannot be reverted. */
fun canRevert(c: ChangeEntry) = c.undoneAt == null && c.source != "revert"

/** The shown rows plus an older page (by id, no duplicates). */
fun mergeChanges(shown: List<ChangeEntry>, more: List<ChangeEntry>): List<ChangeEntry> {
    val seen = shown.map { it.id }.toSet()
    return shown + more.filter { it.id !in seen }
}

/** "83% sure you know it (from its listening card)". */
fun estimateText(e: WordEvidence): String {
    val pct = "${(e.estimate * 100).roundToInt()}%"
    val src = when {
        e.source == "card" -> "from its ${e.card ?: "listening"} card"
        e.source == "evidence" -> "from your answers"
        e.priorVia == "explicit" -> "you marked it known"
        e.priorVia == "learning" || e.priorVia == "unknown" -> "starting from ${e.priorVia}"
        else -> "from the base list"
    }
    return "$pct sure you know it ($src)"
}

/** "Understood", "Blamed 40%", "You blamed it", "You re-marked it" (+ " (undone)"). */
fun evidenceText(ev: EvidenceEvent): String {
    val what = when (ev.outcome) {
        "good" -> "Understood"
        "tapped" -> "You blamed it"
        "marked" -> "You re-marked it"
        else -> "Blamed ${((ev.share ?: 0.0) * 100).roundToInt()}%"
    }
    return what + if (ev.undone) " (undone)" else ""
}
