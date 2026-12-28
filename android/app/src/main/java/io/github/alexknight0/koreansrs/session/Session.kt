package io.github.alexknight0.koreansrs.session

import io.github.alexknight0.koreansrs.model.BatchMeta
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
import io.github.alexknight0.koreansrs.model.withFixedWords
import io.github.alexknight0.koreansrs.model.Settings
import kotlinx.serialization.Serializable
import java.util.UUID

/** An answered card, as it was before the answer (so undo can put it back). */
@Serializable
data class HistoryItem(val eventId: String, val card: Card, val rating: Int = 0, val typed: String? = null, val sentenceId: String? = null, val ms: Long? = null)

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
    /** The answer history can be undone, or the last "turn off spelling" can (see [lastSpellingOff]). */
    val canUndo get() = lastSpellingOff != null || state.history.isNotEmpty()

    /** The spelling card just turned off, while nothing came after it (an answer, a reveal or another card action clears it):
     *  Undo then turns it back on instead of taking back the last answer. In memory only. */
    var lastSpellingOff: Card? = null
        private set

    /** Something else happened on the card: Undo goes back to the answer history. */
    fun clearSpellingUndo() { lastSpellingOff = null }

    /** The card to show now: the first queued card that is ready, else (learn-ahead) the soonest waiting one. */
    fun nextCard(now: Long): Card? {
        val q = state.queue.filter(::inMode)
        q.firstOrNull { (it.localDue ?: 0L) <= now }?.let { return it }
        return q.minByOrNull { it.localDue ?: Long.MAX_VALUE }
    }

    /** Cards left in the queue for the current way of studying (due or not). */
    fun remaining() = state.queue.count(::inMode)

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
    fun answer(card: Card, rating: Int, now: Long, typed: String? = null, sentenceId: String? = null, ms: Long? = null): Event {
        val ev = Event(id = newId(), cardId = card.id, at = now, rating = rating, typed = typed?.take(MAX_TYPED), sentenceId = sentenceId, ms = ms)
        var queue = state.queue.filter { it.id != card.id }
        val p = card.preview?.let { if (rating == 3) it.good else it.again }
        if (p != null) {
            // The wait is the step ("in"), counted from now: p.due was computed when the batch was built (and on the server's clock).
            val wait = p.inMs ?: (p.due - (state.meta?.now ?: now))
            if ((p.state == 1 || p.state == 3) && wait <= LEARN_AHEAD) {
                // The preview of the step after this one is unknown until the server answers, so it is cleared.
                queue = queue + card.nextSentence().copy(state = p.state, due = p.due, stability = p.stability, isNew = false,
                    reps = card.reps + 1, preview = null, localDue = now + wait.coerceAtLeast(0))
            }
        } else if (rating == 1) {
            queue = queue + card.nextSentence().copy(isNew = false, preview = null, localDue = now + 60_000)
        }
        val history = (state.history + HistoryItem(ev.id, card, rating, typed, sentenceId, ms)).takeLast(MAX_HISTORY)
        lastSpellingOff = null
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
        lastSpellingOff = null
        state = state.copy(queue = state.queue.filter { it.id != card.id }, ops = state.ops + Op("bad", sentenceId = sid))
    }

    /** Local effect of suspend / I know this word ([type] "suspend" or "known"): both cards of the lemma leave the queue. */
    fun wordAction(lemma: String, type: String) {
        lastSpellingOff = null
        state = state.copy(queue = state.queue.filter { it.lemma != lemma }, ops = state.ops + Op(type, lemma = lemma))
    }

    /** "No spelling for this word": only this spelling card leaves the queue (its listening card stays) and the server is told
     *  later. Undo ([undoSpellingOff]) can take it back until something else happens. */
    fun spellingOff(card: Card) {
        state = state.copy(queue = state.queue.filter { it.id != card.id }, ops = state.ops + Op("spelling_off", lemma = card.lemma))
        lastSpellingOff = card
    }

    /** Takes the last [spellingOff] back: the card is first in the queue again; the server hears "spelling_on", unless the
     *  "spelling_off" was never sent (then both just vanish). Returns the card, or null if there was nothing to undo. */
    fun undoSpellingOff(): Card? {
        val card = lastSpellingOff ?: return null
        lastSpellingOff = null
        val unsent = state.ops.lastOrNull { it.type == "spelling_off" && it.lemma == card.lemma }
        state = state.copy(
            queue = listOf(card) + state.queue.filter { it.id != card.id },
            ops = if (unsent != null) state.ops.filterNot { it === unsent } else state.ops + Op("spelling_on", lemma = card.lemma),
        )
        return card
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

    /** A word split was fixed: [found] (fresh word data from the server) replaces the data of those sentences in the queue and the
     *  undo history; pending word changes still win over it. */
    fun refreshWords(found: Map<String, SentenceWords>) {
        if (found.isEmpty()) return
        state = state.copy(queue = state.queue.map { it.withFixedWords(found) }, history = state.history.map { it.copy(card = it.card.withFixedWords(found)) })
        for (op in state.ops) if (op.type == "state" && op.lemma != null && op.status != null) setWordState(op.lemma, op.status)
    }

    /** Ids of the listening sentences (card prompts and alts, queue and history) whose Korean text contains [chunks]. */
    fun sentenceIdsWith(chunks: Collection<String>): List<String> {
        fun Prompt.ids(): List<String> = listOfNotNull(sentenceId.takeIf { id -> id != null && chunks.any { ko.contains(it) } })
        return (state.queue + state.history.map { it.card }).filter { it.isListening }.flatMap { c -> c.prompt.ids() + c.prompt.alts.flatMap { it.ids() } }.distinct()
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

    /** The first pending action, or null. */
    fun nextOp(): Op? = state.ops.firstOrNull()

    /** Forgets [op] once it was sent. By identity, not position: a newer tap on the same word may have replaced it while it was in flight. */
    fun dropOp(op: Op) { state = state.copy(ops = state.ops.filterNot { it === op }) }

    /** Forgets events the server refused with a 400 on their own: they could never be sent, and would block every later one. */
    fun dropEvents(bad: List<Event>) {
        val ids = bad.map { it.id }.toSet()
        state = state.copy(events = state.events.filter { it.id !in ids }, rejected = state.rejected + bad.size)
    }

    /** Replaces the queue with a fresh batch. The caller makes sure nothing is pending, so the server's view is current. */
    fun replaceBatch(b: Batch, now: Long = System.currentTimeMillis()) {
        // A learning card that is not due yet (the server offers those within 20 minutes) waits for its time. The wait is measured
        // on the server's clock (due - b.now) and counted from now here, so a phone clock that is off does not matter.
        val cards = b.cards.map { c ->
            val due = c.due
            if ((c.state == 1 || c.state == 3) && due != null && due > b.now) c.copy(localDue = now + (due - b.now)) else c
        }
        state = state.copy(meta = BatchMeta(b.now, b.day, b.settings, b.counts), queue = cards)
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

    /** Moves [card] to the back of the queue without answering it (hands-free mode skips cards whose audio is not saved). No event. */
    fun deferToBack(card: Card) {
        state = state.copy(queue = state.queue.filter { it.id != card.id } + card)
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
        const val MAX_TYPED = 200 // the server refuses a longer typed text
    }
}
