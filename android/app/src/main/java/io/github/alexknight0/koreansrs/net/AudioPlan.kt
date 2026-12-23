package io.github.alexknight0.koreansrs.net

import io.github.alexknight0.koreansrs.model.Card

/** One sentence recording to download: its id and the path to fetch it from. */
data class AudioItem(val id: String, val url: String)

private fun audioItem(p: io.github.alexknight0.koreansrs.model.Prompt): AudioItem? =
    p.sentenceId?.let { AudioItem(it, p.audioUrl ?: "/audio/$it") }

/**
 * The recordings to download ahead, in order, skipping those [cached]. Every listening card's own sentence comes first,
 * then the other sentences of its word by depth (every card's second sentence before any card's third), so the cards
 * on top of the queue are ready first. [wholeQueue] false (mobile data) stops after the two sentences a card would
 * play if it came back (Again / learning steps); true (Wi-Fi) takes all of them.
 */
fun audioPlan(cards: List<Card>, wholeQueue: Boolean, cached: (String) -> Boolean): List<AudioItem> {
    val listening = cards.filter { it.isListening }
    val depth = if (wholeQueue) listening.maxOfOrNull { it.prompt.alts.size } ?: 0 else 2
    val out = LinkedHashMap<String, AudioItem>()
    for (c in listening) audioItem(c.prompt)?.let { out.putIfAbsent(it.id, it) }
    for (d in 0 until depth) for (c in listening) c.prompt.alts.getOrNull(d)?.let(::audioItem)?.let { out.putIfAbsent(it.id, it) }
    return out.values.filter { !cached(it.id) }
}

/** (listening cards whose sentence is saved on the phone, listening cards) among [cards]. */
fun readyCount(cards: List<Card>, cached: (String) -> Boolean): Pair<Int, Int> {
    val l = cards.filter { it.isListening }
    return l.count { c -> c.prompt.sentenceId?.let(cached) == true } to l.size
}
