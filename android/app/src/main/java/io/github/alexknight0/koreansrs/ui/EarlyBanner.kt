package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.Card

/** "30 s", "8 min", "2 h": how long until a card is due, for the early banner. */
fun aheadLabel(ms: Long): String {
    val s = Math.round(ms / 1000.0).coerceAtLeast(1)
    return when {
        s < 60 -> "$s s"
        s < 3600 -> "${Math.round(s / 60.0)} min"
        else -> "${Math.round(s / 3600.0)} h"
    }
}

/**
 * The note shown when the card on screen is not due yet: there are no new cards left in the queue for this way of studying
 * ([mode]) and today's new cards are used up ([newLeft] 0), so the app is starting a waiting card early. Tapping it adds [step]
 * new cards. Null when the card is due or overdue, when there is no card, or when new cards are waiting.
 */
fun earlyBannerText(card: Card?, queue: List<Card>, mode: String, now: Long, step: Int, newLeft: Int): String? {
    if (card == null) return null
    val due = card.localDue ?: card.due ?: return null
    if (due <= now) return null
    if (queue.any { it.isNew && (mode == "all" || it.kind == mode) }) return null
    if (newLeft > 0) return null
    return "Reviewing ahead (due in ${aheadLabel(due - now)}). Tap for $step new cards."
}
