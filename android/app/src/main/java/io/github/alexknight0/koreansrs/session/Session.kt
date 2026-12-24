package io.github.alexknight0.koreansrs.session

import io.github.alexknight0.koreansrs.model.BatchMeta
import io.github.alexknight0.koreansrs.model.BlameTap
import io.github.alexknight0.koreansrs.model.WordMark
import io.github.alexknight0.koreansrs.model.Batch
import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.nextSentence
import io.github.alexknight0.koreansrs.model.Event
import io.github.alexknight0.koreansrs.model.Op
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.ReviewsResponse
import io.github.alexknight0.koreansrs.model.SentenceWords
import io.github.alexknight0.koreansrs.model.ServerCard
import io.github.alexknight0.koreansrs.model.withAltWords
import io.github.alexknight0.koreansrs.model.Settings
import kotlinx.serialization.Serializable
import java.util.UUID

/** An answered card, as it was before the answer (so undo can put it back). */
@Serializable
data class HistoryItem(val eventId: String, val card: Card, val rating: Int = 0, val typed: String? = null, val sentenceId: String? = null, val ms: Long? = null,
                       val blame: BlameTap? = null, val marks: List<WordMark> = emptyList())

/** Everything the study screen needs to survive a process death; saved by OfflineStore. */
@Serializable
data class SessionState(
    val meta: BatchMeta? = null,
    /** Cards still to study, in order; learning cards carry localDue until they are due. */
    val queue: List<Card> = emptyList(),
    /** Review/undo events the server has not acknowledged yet, oldest first. */
    val events: List<Event> = emptyList(),
    /** Word/sentence actions not acknowledged yet. */
    val ops: List<Op> = emptyList(),
    /** Answered cards, newest last. */
    val history: List<HistoryItem> = emptyList(),
    val rejected: Int = 0,
)

data class QueueCounts(val new: Int, val learning: Int, val review: Int)

/**
 * The local study queue with the same behaviour as docs/offline.js: every answer is applied locally first and
 * recorded as an event to send later, so studying never waits for the network. Not thread-safe: call from one thread.
 */
class Session(
    var state: SessionState = SessionState(),
    private val newId: () -> String = { UUID.randomUUID().toString() },
) {
    /** Which cards to study: "all", "spelling" or "listening". Not saved here (the Device remembers it). */
    var mode: String = "all"
    private fun inMode(c: Card) = mode == "all" || c.kind == mode

    val pendingCount get() = state.events.size + state.ops.size
    val canUndo get() = state.history.isNotEmpty()

    /** The card to show now: the first queued card that is ready, else (learn-ahead) the soonest waiting one. */
    fun nextCard(now: Long): Card? {
        val q = state.queue.filter(::inMode)
        q.firstOrNull { (it.localDue ?: 0L) <= now }?.let { return it }
        return q.minByOrNull { it.localDue ?: Long.MAX_VALUE }
    }

    /** New / learning / review cards left in the queue. */
    fun counts(): QueueCounts {
        var n = 0; var l = 0; var r = 0
        for (c in state.queue.filter(::inMode)) when {
            c.isNew -> n++
            c.state == 2 -> r++
            else -> l++
        }
        return QueueCounts(n, l, r)
    }

    /**
     * Records an answer (1 Again, 3 Good) for [card]. The card leaves the queue, or comes back at its learning-step
     * time when the server preview says it is learning within 20 minutes. Without a preview an Again retries in a minute.
     */
    fun answer(card: Card, rating: Int, now: Long, typed: String? = null, sentenceId: String? = null, ms: Long? = null,
               blame: BlameTap? = null, marks: List<WordMark> = emptyList()): Event {
        val ev = Event(id = newId(), cardId = card.id, at = now, rating = rating, typed = typed, sentenceId = sentenceId, ms = ms,
            blame = blame, marks = marks.takeIf { it.isNotEmpty() })
        var queue = state.queue.filter { it.id != card.id }
        // A listening Again that blames another word (tap or re-mark) or speed / grammar is Hard on the server (no lapse).
        val hard = rating == 1 && blame?.kind != "target" && (blame?.kind == "word" || blame?.kind == "speed" || marks.any { it.during && it.status != "known" })
        val p = card.preview?.let { if (rating == 3) it.good else if (hard) (it.hard ?: it.again) else it.again }
        if (p != null) {
            if ((p.state == 1 || p.state == 3) && p.due - now <= LEARN_AHEAD) {
                // The preview of the step after this one is unknown until the server answers, so it is cleared.
                queue = queue + card.nextSentence().copy(state = p.state, due = p.due, stability = p.stability, isNew = false,
                    reps = card.reps + 1, preview = null, localDue = p.due)
            }
        } else if (rating == 1) {
            queue = queue + card.nextSentence().copy(isNew = false, preview = null, localDue = now + 60_000)
        }
        val history = (state.history + HistoryItem(ev.id, card, rating, typed, sentenceId, ms, blame, marks)).takeLast(MAX_HISTORY)
        state = state.copy(queue = queue, events = state.events + ev, history = history)
        return ev
    }

    /** The answer the last [undo] took back (null if none). */
    var lastUndone: HistoryItem? = null
        private set

    /** Undoes the most recent answer: the card goes back to the front and an undo event is queued. Repeatable, works offline. */
    fun undo(now: Long): Event? {
        val h = state.history.lastOrNull() ?: return null
        lastUndone = h
        val card = h.card.copy(localDue = null)
        val queue = listOf(card) + state.queue.filter { it.id != card.id }
        val ev = Event(id = newId(), cardId = card.id, at = now, kind = "undo", undoes = h.eventId)
        state = state.copy(queue = queue, events = state.events + ev, history = state.history.dropLast(1))
        return ev
    }

    /** Local effect of a bad sentence: the card leaves the queue; the server stops serving the sentence. */
    fun badSentence(card: Card) {
        val sid = card.prompt.sentenceId ?: return
        state = state.copy(queue = state.queue.filter { it.id != card.id }, ops = state.ops + Op("bad", sentenceId = sid))
    }

    /** Local effect of suspend / I know this word ([type] "suspend" or "known"): both cards of the lemma leave the queue. */
    fun wordAction(lemma: String, type: String) {
        state = state.copy(queue = state.queue.filter { it.lemma != lemma }, ops = state.ops + Op(type, lemma = lemma))
    }

    /** After a word's state changed on the server: every saved card (queue and undo history) showing that lemma gets the new state. */
    /** Known / Learning / Unknown from the word popup, applied here at once and sent later (one pending change per word:
     *  a newer tap replaces an unsent one). */
    fun queueWordState(lemma: String, status: String, at: Long = System.currentTimeMillis()) {
        setWordState(lemma, status)
        state = state.copy(ops = state.ops.filterNot { it.type == "state" && it.lemma == lemma } + Op("state", lemma = lemma, status = status, at = at))
    }

    /** A word was deleted: its cards leave the queue and the undo history, and no queued answer or change for it (or, for a base
     *  word, its separate meanings) is sent any more (the server would refuse them: unknown card / 404). */
    fun forgetWord(lemma: String) {
        fun mine(l: String?) = l != null && (l == lemma || (!lemma.contains('#') && l.startsWith("$lemma#")))
        fun lemmaOf(cardId: String) = cardId.substring(0, cardId.lastIndexOf(':').coerceAtLeast(0))
        state = state.copy(
            queue = state.queue.filterNot { mine(it.lemma) },
            history = state.history.filterNot { mine(it.card.lemma) },
            events = state.events.filterNot { mine(lemmaOf(it.cardId)) },
            ops = state.ops.filterNot { mine(it.lemma) },
        )
    }

    /** Puts word data fetched in the background into the alts of the queued and undo-history cards; pending word changes win over it. */
    fun fillAltWords(found: Map<String, SentenceWords>) {
        if (found.isEmpty()) return
        state = state.copy(queue = state.queue.map { it.withAltWords(found) }, history = state.history.map { it.copy(card = it.card.withAltWords(found)) })
        for (op in state.ops) if (op.type == "state" && op.lemma != null && op.status != null) setWordState(op.lemma, op.status)
    }

    /** A word change is still waiting to be sent. */
    fun hasPendingState(lemma: String) = state.ops.any { it.type == "state" && it.lemma == lemma }

    fun setWordState(lemma: String, newState: String) {
        state = state.copy(
            queue = state.queue.map { withWordState(it, lemma, newState) },
            history = state.history.map { it.copy(card = withWordState(it.card, lemma, newState)) },
        )
    }

    /** The next events to send (at most [max]); they stay in the state until [acknowledge]. */
    fun pendingEvents(max: Int = 200): List<Event> = state.events.take(max)

    /** Forgets the events of a chunk the server answered for and refreshes queued cards it reports as changed. */
    fun acknowledge(r: ReviewsResponse, sent: List<Event>) {
        val done = sent.map { it.id }.toSet() // the server answered for every event of the chunk (applied, duplicate or rejected)
        val events = state.events.filter { it.id !in done }
        state = state.copy(events = events, rejected = state.rejected + r.rejected.size)
        applyServerCards(r.cards)
    }

    private fun applyServerCards(cards: List<ServerCard>) {
        var queue = state.queue
        for (sc in cards) {
            if (state.events.any { it.cardId == sc.id }) continue // newer local answers: the server copy is stale
            queue = queue.map { c ->
                if (c.id != sc.id) c
                else c.copy(state = sc.state, due = sc.due, stability = sc.stability, reps = sc.reps, lapses = sc.lapses,
                    preview = sc.preview, isNew = sc.state == 0)
            }
        }
        state = state.copy(queue = queue)
    }

    /** The words of [card]'s sentence that the user re-marked and the server should know about: the ones changed while the card
     *  was on screen ([during], word -> status) and the changes still queued from earlier cards. */
    fun marksFor(card: Card, during: Map<String, String>): List<WordMark> {
        val bases = card.prompt.words.keys.map { io.github.alexknight0.koreansrs.model.baseOf(it) }.toSet()
        val out = ArrayList<WordMark>()
        for ((l, st) in during) if (l in bases) out.add(WordMark(l, st, true))
        for (op in state.ops) {
            val b = if (op.type == "state" && op.lemma != null && op.status != null) io.github.alexknight0.koreansrs.model.baseOf(op.lemma) else null
            if (b != null && b in bases && b !in during && op.status in listOf("known", "learning", "unknown")) out.add(WordMark(b, op.status!!, false))
        }
        return out.take(12)
    }

    /** The first pending action, or null. */
    fun nextOp(): Op? = state.ops.firstOrNull()

    fun dropOp() { state = state.copy(ops = state.ops.drop(1)) }

    /** Replaces the queue with a fresh batch. The caller makes sure nothing is pending, so the server's view is current. */
    fun replaceBatch(b: Batch) {
        state = state.copy(meta = BatchMeta(b.now, b.day, b.settings, b.counts), queue = b.cards)
    }

    /**
     * After the first refill on opening the app: the card already on screen (and playing) stays, if the fresh queue still
     * has it due now and unchanged (same reps: not answered elsewhere meanwhile). It goes first, keeping the sentence on
     * screen, so the app doesn't start one card and switch to another a moment later. Returns whether it was kept.
     */
    fun keepOnScreen(shown: Card, now: Long): Boolean {
        val fresh = state.queue.firstOrNull { it.id == shown.id } ?: return false
        if (fresh.reps != shown.reps || (fresh.localDue ?: 0L) > now || !inMode(fresh)) return false
        keepFront(fresh.copy(prompt = shown.prompt))
        return true
    }

    /** Puts [card] (the one on screen) first in the queue, replacing the queue's copy of it. */
    fun keepFront(card: Card) {
        state = state.copy(queue = listOf(card) + state.queue.filter { it.id != card.id })
    }

    fun updateSettings(s: Settings) {
        state.meta?.let { state = state.copy(meta = it.copy(settings = s)) }
    }

    companion object {
        /** [c] with the state of [lemma] replaced in its prompt (unchanged if the card does not show that word). */
        fun withWordState(c: Card, lemma: String, newState: String): Card {
            fun Prompt.set(): Prompt = words[lemma]?.let { copy(words = words + (lemma to it.copy(state = newState))) } ?: this
            val p = c.prompt.set().let { it.copy(alts = it.alts.map { a -> a.set() }) }
            return if (p == c.prompt) c else c.copy(prompt = p)
        }

        const val LEARN_AHEAD = 20 * 60_000L // same window as the server's learning cards
        const val MAX_HISTORY = 100
    }
}
