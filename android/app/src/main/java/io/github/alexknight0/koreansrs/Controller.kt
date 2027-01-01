package io.github.alexknight0.koreansrs

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.net.ConnectivityManager
import android.net.Network
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.alexknight0.koreansrs.handsfree.AudioRef
import io.github.alexknight0.koreansrs.handsfree.CardHost
import io.github.alexknight0.koreansrs.handsfree.HandsFreeEngine
import io.github.alexknight0.koreansrs.handsfree.HandsFreePrefs
import io.github.alexknight0.koreansrs.handsfree.HandsFreeService
import io.github.alexknight0.koreansrs.handsfree.HfAdapters
import io.github.alexknight0.koreansrs.handsfree.HfState
import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.DeleteInfo
import io.github.alexknight0.koreansrs.model.VariantRef
import io.github.alexknight0.koreansrs.model.WordInfoFull
import io.github.alexknight0.koreansrs.model.WordRow
import io.github.alexknight0.koreansrs.ui.withPriority
import io.github.alexknight0.koreansrs.model.Seg
import io.github.alexknight0.koreansrs.model.SplitFixRequest
import io.github.alexknight0.koreansrs.model.withFixedWords
import io.github.alexknight0.koreansrs.model.baseOf
import io.github.alexknight0.koreansrs.model.nextSentence
import io.github.alexknight0.koreansrs.model.Overview
import io.github.alexknight0.koreansrs.model.SentenceWords
import io.github.alexknight0.koreansrs.model.Settings
import io.github.alexknight0.koreansrs.model.altIdsLackingWords
import io.github.alexknight0.koreansrs.model.withAltWords
import io.github.alexknight0.koreansrs.model.StateResult
import io.github.alexknight0.koreansrs.model.Stats
import io.github.alexknight0.koreansrs.model.WordsPage
import io.github.alexknight0.koreansrs.net.ApiError
import io.github.alexknight0.koreansrs.net.AudioCache
import io.github.alexknight0.koreansrs.net.audioPlan
import io.github.alexknight0.koreansrs.net.readyCount
import io.github.alexknight0.koreansrs.net.ChatClient
import io.github.alexknight0.koreansrs.net.ChatEvent
import io.github.alexknight0.koreansrs.net.ChatRequest
import io.github.alexknight0.koreansrs.net.ChatTurn
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.net.ErrorKind
import io.github.alexknight0.koreansrs.net.HttpMalmunApi
import io.github.alexknight0.koreansrs.net.MalmunApi
import io.github.alexknight0.koreansrs.session.Session
import io.github.alexknight0.koreansrs.session.SessionState
import io.github.alexknight0.koreansrs.session.SyncEngine
import io.github.alexknight0.koreansrs.session.SyncResult
import io.github.alexknight0.koreansrs.ui.wordsFailureNote
import io.github.alexknight0.koreansrs.store.Device
import io.github.alexknight0.koreansrs.store.OfflineStore
import io.github.alexknight0.koreansrs.store.Pairing
import io.github.alexknight0.koreansrs.typein.TypeIn
import kotlinx.coroutines.CoroutineScope
import io.github.alexknight0.koreansrs.model.Batch
import kotlinx.coroutines.delay
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File

enum class Screen { PAIR, HOME, REVIEW, STATS, SETTINGS, WORDS }
enum class Phase { ASK, ANSWERED }

/** What the review screen shows for the current card. */
data class ReviewState(
    val card: Card? = null,
    val phase: Phase = Phase.ASK,
    val typed: String = "",
    val correct: Boolean = false,
    val audioErr: String = "",
    val played: Boolean = false,
    /** The card's audio is being fetched / prepared: Play shows a spinner and ignores taps until it starts. */
    val audioLoading: Boolean = false,
    val loading: Boolean = false,
    val offlineEmpty: Boolean = false,
)

/** One message of an Ask AI chat. The opening question is built by the Worker, so the list starts with its answer. */
@kotlinx.serialization.Serializable
data class ChatMsg(val role: String, val text: String, val error: Boolean = false, val stopped: Boolean = false)

/**
 * Ask AI about one word of a listening sentence (Gemini through the Worker), or about the whole sentence (no [lemma];
 * [start] and [end] are then unused). Saved on the device (chats.json) so it survives closing the app.
 */
@kotlinx.serialization.Serializable
data class ChatConv(
    val key: String, val sentenceId: String, val start: Int, val end: Int, val lemma: String?,
    val ko: String, val en: String,
    val messages: List<ChatMsg> = emptyList(),
    /** An answer is on its way (the last message is the one being written, or none has arrived yet). Never saved as true. */
    val streaming: Boolean = false,
    /** When the chat was last opened (ms), to keep the newest ones. */
    val t: Long = 0,
) {
    val whole get() = lemma == null
}

const val MAX_SAVED_CHATS = 40

/** The chats worth saving: the newest [cap] that have an answer, without failed answers and never mid-answer. */
fun packChats(convs: Collection<ChatConv>, cap: Int = MAX_SAVED_CHATS): List<ChatConv> =
    convs.map { it.copy(messages = it.messages.filter { m -> !m.error && m.text.isNotBlank() }, streaming = false) }
        .filter { c -> c.messages.any { it.role == "model" } }
        .sortedByDescending { it.t }.take(cap)

/**
 * The turns sent to the Worker: answers and questions, without failed answers (and the question they failed on is resent).
 * The model must take turns, so a question that never got an answer (stopped before any text came, or an older saved
 * chat) is left out when another question follows it.
 */
fun chatTurns(messages: List<ChatMsg>): List<ChatTurn> {
    val kept = messages.filter { !it.error && it.text.isNotBlank() }
    return kept.filterIndexed { i, m -> !(m.role == "user" && kept.getOrNull(i + 1)?.role == "user") }.map { ChatTurn(it.role, it.text) }
}

/** Result of loading a screen that needs the server (stats, settings). */
sealed interface Loaded<out T> {
    data object Loading : Loaded<Nothing>
    data class Ok<T>(val value: T) : Loaded<T>
    data class Failed(val message: String) : Loaded<Nothing>
}

/** How long the priority control stays in the word popup after a word was added as learning. */
private const val PRIORITY_SHOWN_MS = 12_000L

/**
 * Everything the screens need, in one place that outlives the Activity (held by [MalmunApp]). All state changes
 * happen on the main thread; the network and disk-heavy bits are suspend functions that switch threads themselves.
 */
class Controller(private val app: Context, private val scope: CoroutineScope) {
    private val store = OfflineStore(File(app.filesDir, "malmun"))
    // "audio-3": the sentence audio was cut again on 2026-12-26 (faint hiss before the voice, softer end threshold; see tools/trim.mjs),
    // so files saved before then are not used (the older folders are deleted below). Clips made from now on are cut when they are made.
    private val audioCache = AudioCache(File(app.filesDir, "audio-3")).also { runCatching { File(app.filesDir, "audio").deleteRecursively(); File(app.filesDir, "audio-2").deleteRecursively() } }
    private val session = Session(store.loadState())
    private val mutex = Mutex() // one flush/refill at a time
    private var api: MalmunApi? = null
    private var engine: SyncEngine? = null
    private var player: MediaPlayer? = null
    private var token = 0 // bumps whenever a new card is shown, so late audio for an old card is ignored
    private var emptyChecked = false
    private var interacted = false
    private var prefetchJob: Job? = null
    /** Batches fetched ahead (when the app opens) for each way of studying, so choosing one on the home screen
     *  shows its first card at once; a fresh batch then replaces it in the background. mode -> (batch, fetched at). */
    private val prefetched = mutableMapOf<String, Pair<Batch, Long>>()
    private var modesJob: Job? = null
    private var progressJob: Job? = null
    private var holding = false
    /** How long, on this output (e.g. AirPods, ~0.4 s), the sound takes to start after play; learnt from the player's
     *  settled timestamps and used for the start of the next play, when its timestamps are not settled yet. */
    private val prefs = app.getSharedPreferences("malmun-audio", Context.MODE_PRIVATE)
    private var learnedLagMs = prefs.getFloat("lag", -1f) // kept between app starts
    private var anchorSpeed = 1f // playback speed of the play in progress (see BarModel)

    /** The sentence audio is playing (Play shows a restart symbol), and how far along it is (0..1, a bar). */
    var playing by mutableStateOf(false)
        private set
    var progress by mutableStateOf(0f)
        private set
    /** Play was tapped but the sound has not reached the ear yet (output waking up, Bluetooth delay): Play shows a spinner. */
    var starting by mutableStateOf(false)
        private set

    var device by mutableStateOf<Device?>(store.loadDevice())
        private set
    var screen by mutableStateOf(Screen.HOME)
        private set
    var ss by mutableStateOf(session.state) // mirrors the session for Compose
        private set
    var rev by mutableStateOf(ReviewState())
        private set
    /** null = not tried yet, false = last call failed to reach the server. */
    var online by mutableStateOf<Boolean?>(null)
        private set
    var toast by mutableStateOf<String?>(null)
    var pairError by mutableStateOf<String?>(null)
    var pairing by mutableStateOf(false)
        private set
    var stats by mutableStateOf<Loaded<Stats>>(Loaded.Loading)
        private set
    /** The Words page; offline it keeps the last copy ([wordsNote] says so). The copy is also saved on the phone. */
    var words by mutableStateOf<Loaded<WordsPage>>(store.loadWords()?.let { Loaded.Ok(it) } ?: Loaded.Loading)
        private set
    var wordsNote by mutableStateOf<String?>(store.loadWords()?.let { "Last saved copy." })
        private set
    /** The lemma whose action is running (its buttons wait). */
    var wordBusy by mutableStateOf<String?>(null)
        private set
    var settings by mutableStateOf<Loaded<Settings>>(Loaded.Loading)
        private set
    var settingsMsg by mutableStateOf("")
    /** The home screen's counts; the last good answer stays while offline. */
    var overview by mutableStateOf<Overview?>(null)
        private set
    var overviewNote by mutableStateOf<String?>(null)
        private set

    /** The last "no spelling for this word" can be undone (see [Session.lastSpellingOff]); makes Undo available with no answer to take back. */
    private var spellingUndoable by mutableStateOf(false)
    /** Undo has something to take back: an answer, or a spelling card just turned off. */
    val canUndo get() = spellingUndoable || ss.history.isNotEmpty()

    val slowOn get() = device?.slow == true
    val mode get() = device?.mode ?: "all"

    val slowRate get() = ss.meta?.settings?.slowReplayRate ?: 0.7

    init {
        session.mode = mode
        device?.let { connect(it) } ?: run { screen = Screen.PAIR }
        registerNetworkCallback()
    }

    private fun connect(d: Device) {
        val a = HttpMalmunApi(d.api, d.token, "android")
        api = a
        chatClient = ChatClient(d.api, d.token)
        engine = SyncEngine(session, a, onChange = ::changed, onWordState = ::onWordState)
    }

    /** Publishes the session to Compose and writes it to disk (small file, atomic). */
    private fun changed() {
        ss = session.state
        spellingUndoable = session.lastSpellingOff != null
        runCatching { store.saveState(session.state) }
        refreshReady()
    }

    private fun say(msg: String) { toast = msg }

    // ---------------------------------------------------------------- pairing
    /** Called with a pasted token or a korean-srs://pair link. Checks the token against the Worker before saving it. */
    fun pair(text: String, apiOverride: String? = null) {
        val info = Pairing.parse(text, apiOverride)
        if (info == null) { pairError = "That isn't a Malmun token or pairing link."; screen = Screen.PAIR; return }
        pairing = true
        pairError = null
        scope.launch {
            try {
                HttpMalmunApi(info.api, info.token, "android").getSettings() // any device route proves the token works
                if (device?.api != info.api) { session.state = SessionState(); changed() } // another server: the old queue is not ours
                val d = Device(info.token, info.api, device?.slow ?: false, device?.mode ?: "all")
                store.saveDevice(d)
                device = d
                connect(d)
                screen = Screen.HOME
                onOpen()
            } catch (e: ApiError) {
                pairError = when (e.kind) {
                    ErrorKind.UNAUTHORIZED, ErrorKind.FORBIDDEN -> "The server refused this token. It may have been revoked."
                    ErrorKind.NETWORK -> "Can't reach ${info.api}."
                    else -> e.message ?: "Pairing failed."
                }
                screen = Screen.PAIR
            } finally { pairing = false }
        }
    }

    /** Forgets the token and everything queued on this phone. */
    fun unpair() {
        stopHandsFree()
        stopAudio()
        store.clear()
        session.state = SessionState()
        ss = session.state
        device = null
        api = null
        engine = null
        rev = ReviewState()
        screen = Screen.PAIR
    }

    /** A 401/403 from anywhere: the token is dead. The queue is kept so a fresh token can still send it. */
    private fun authProblem(e: ApiError) {
        if (e.isRefusedCall) { say(e.message ?: "This token isn't allowed to do that."); return } // the token works; just not for this
        stopAudio()
        pairError = if (e.kind == ErrorKind.FORBIDDEN) "This token isn't allowed to do that." else "This phone's token was revoked or is invalid. Pair it again."
        screen = Screen.PAIR
    }

    // ---------------------------------------------------------------- syncing
    /** App open: show what is saved, then send pending answers and fetch a fresh batch. */
    fun onOpen() {
        if (device == null) return
        interacted = false
        emptyChecked = false
        showCurrent()
        if (screen == Screen.HOME) loadOverview() // the home counts don't wait for the cards
        scope.launch {
            refill(initial = true)
            prefetchModes()
        }
    }

    /** Fetches the batch (and the sentence audio) of the other ways of studying, one after another, in the background. */
    private fun prefetchModes() {
        val a = api ?: return
        modesJob?.cancel()
        modesJob = scope.launch {
            for (m in listOf("all", "spelling", "listening")) {
                if (m == session.mode) continue // that one is the session's own queue
                try {
                    val b0 = a.getBatch(30, m.takeIf { it != "all" })
                    val found = altWords(b0.cards)
                    val b = b0.copy(cards = b0.cards.map { it.withAltWords(found) })
                    prefetched[m] = b to System.currentTimeMillis()
                    downloadAudio(b.cards)
                } catch (e: ApiError) { if (e.isAuth) authProblem(e); return@launch }
            }
        }
    }

    /** Sends everything pending. Never throws. */
    fun sync() {
        val e = engine ?: return
        scope.launch {
            mutex.withLock {
                try { online = e.flush().ok } catch (ex: ApiError) { authProblem(ex) }
            }
        }
    }

    /** Flush + new batch. [initial] only replaces the card on screen if the user has not started answering. */
    suspend fun refill(initial: Boolean = false, keepScreen: Boolean = false): SyncResult {
        val e = engine ?: return SyncResult(false)
        rev = rev.copy(loading = rev.card == null)
        val r = try { mutex.withLock { e.refill() } } catch (ex: ApiError) { authProblem(ex); return SyncResult(false, ex) }
        online = r.ok || (r.error?.kind != ErrorKind.NETWORK)
        if (r.ok) {
            // A card already on screen stays there (and keeps its sentence and audio); the fresh queue follows it.
            if (keepScreen) rev.card?.let { session.keepFront(it); changed() }
            // Opening the app: the card that started playing from the saved queue stays if the server still has it due,
            // instead of being replaced by the fresh queue's first card a moment later (two cards playing in a row).
            else if (initial && !interacted) rev.card?.let { if (session.keepOnScreen(it, System.currentTimeMillis())) changed() }
            if (!initial || !interacted) showCurrent(keepIfSame = true) else rev = rev.copy(loading = false)
            prefetch()
            fillAltWords()
        } else {
            rev = rev.copy(loading = false, offlineEmpty = session.state.queue.isEmpty())
            if (r.error != null && r.error.kind != ErrorKind.NETWORK) say(r.error.message ?: "Sync failed.")
        }
        return r
    }

    /** Manual pull ("Check for more"): one refill per empty queue so a server with nothing for us cannot loop. */
    fun manualRefresh() {
        emptyChecked = true
        scope.launch { refill() }
    }

    private fun registerNetworkCallback() {
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching {
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    // Connectivity regained: send the queue, and fetch cards if there is nothing to study.
                    scope.launch {
                        if (device == null) return@launch
                        if (session.state.queue.isEmpty()) refill() else { sync(); prefetch() } // back on Wi-Fi: the rest of the audio
                    }
                }
            })
        }
    }

    // ---------------------------------------------------------------- review
    /** [autoplay] false: the card is shown with its audio ready but not started (turning hands-free off must be silent). */
    fun showCurrent(keepIfSame: Boolean = false, autoplay: Boolean = true) {
        val next = session.nextCard(System.currentTimeMillis())
        // A refill or a reconnect that brings back the card already on screen leaves it (and its audio) alone.
        val cur = rev.card
        if (keepIfSame && screen == Screen.REVIEW && cur != null && next != null && sameCard(cur, next) && !rev.loading) return
        stopAudio()
        val card = next
        if (card != null) emptyChecked = false
        token++
        rev = ReviewState(card = card, offlineEmpty = rev.offlineEmpty && card == null)
        shownAt = System.currentTimeMillis()
        if (card == null && !emptyChecked && device != null && engine != null && !rev.loading) {
            manualRefresh() // queue ran dry: ask the server once for what is due now
            return
        }
        // No sound behind the home screen, and none from the review screen while hands-free listening plays the audio itself.
        if (card?.isListening == true && screen == Screen.REVIEW) startListening(card, token, autoplay && !hfActive)
        hfEngine?.onCardsChanged() // a tap moved the queue: voice control follows it
    }

    /** Spelling: grade the typed text and show the diff; Good/Again are chosen afterwards. */
    fun check(typed: String) {
        val c = rev.card ?: return
        if (rev.phase != Phase.ASK || c.kind != "spelling") return
        val t = TypeIn.normalize(typed)
        interacted = true
        dropSpellingUndo()
        rev = rev.copy(phase = Phase.ANSWERED, typed = t, correct = TypeIn.grade(t, c.prompt.ko))
    }

    fun showAnswer() {
        if (rev.phase != Phase.ASK) return
        reveal()
        // With voice control on, the button is the same as saying "english": the English sentence is spoken too.
        if (rev.card?.isListening == true) hfEngine?.command(io.github.alexknight0.koreansrs.handsfree.Command.ENGLISH)
    }

    private fun reveal() {
        if (rev.phase != Phase.ASK) return
        dropSpellingUndo()
        rev = rev.copy(phase = Phase.ANSWERED) // audio keeps playing and Play still works
    }

    /** Hide the answer again after revealing it by accident. A spelling card goes back to typing with what was typed kept
     *  (it fills the field again), so the typed answer is not lost. */
    fun hideAnswer() {
        if (rev.phase != Phase.ANSWERED || rev.card == null) return
        dropSpellingUndo()
        rev = rev.copy(phase = Phase.ASK)
    }

    /** Something else happened on the card: Undo takes back the last answer again (not the last "no spelling"). */
    private fun dropSpellingUndo() { session.clearSpellingUndo(); spellingUndoable = false }

    /** "No spelling for this word" (spelling card on screen): the card leaves the queue now, the server hears it with the next
     *  sync. Undo (right after) turns it back on. The word's listening card is not touched. */
    fun spellingOff() {
        val c = rev.card ?: return
        if (c.kind != "spelling") return
        interacted = true
        redo.clear(); undoBanner = null
        session.spellingOff(c)
        changed()
        showCurrent()
        say("Spelling is off for ${baseOf(c.lemma)}. Undo turns it back on.")
        sync()
    }

    /** When the card on screen was shown; the answer time sent with a review is measured from here. */
    private var shownAt = System.currentTimeMillis()

    fun rate(rating: Int) {
        val c = rev.card ?: return
        if (rev.phase != Phase.ANSWERED) return
        answerCard(c, rating, (System.currentTimeMillis() - shownAt).coerceIn(0, MAX_ANSWER_MS), rev.typed)
    }

    /** The answer path shared by the buttons and hands-free listening (which has no meaningful answer time: [ms] null). */
    private fun answerCard(c: Card, rating: Int, ms: Long?, typed: String = "") {
        interacted = true
        redo.clear(); undoBanner = null // a new answer: nothing to redo any more
        val now = System.currentTimeMillis()
        if (c.kind == "spelling") session.answer(c, rating, now, typed = typed, ms = ms)
        else session.answer(c, rating, now, sentenceId = c.prompt.sentenceId, ms = ms)
        changed()
        showCurrent()
        if (!topUp()) sync()
    }

    /** When the queue gets low, the next batch is fetched in the background while cards are still left, so the screen
     *  never shows "no cards" for the second a refill takes. The card on screen stays. At most once a minute, so a server
     *  with nothing more is not asked after every answer. */
    private var lastTopUp = 0L
    private var topUpRunning = false
    private fun topUp(): Boolean {
        val left = session.remaining()
        val now = System.currentTimeMillis()
        if (left == 0 || left > TOP_UP_AT || now - lastTopUp < 60_000 || topUpRunning || device == null || engine == null) return false
        topUpRunning = true
        scope.launch {
            // (flushes first, so it also sends this answer.) The minute only starts once a batch was applied or the server answered
            // with an error: a batch thrown away because of an answer given meanwhile does not use it up, so the next answer tries again.
            val r = try { refill(keepScreen = true) } finally { topUpRunning = false }
            if (r.ok || r.error != null) lastTopUp = System.currentTimeMillis()
        }
        return true
    }

    /** Answers taken back by Undo, newest last, so Redo can give them again. */
    private val redo = ArrayList<io.github.alexknight0.koreansrs.session.HistoryItem>()

    /** The banner under the header after an Undo ("Undid 삽 · Good", with Redo); null when hidden. */
    var undoBanner by mutableStateOf<String?>(null)
        private set
    val canRedo get() = redo.isNotEmpty()

    fun undo(): Boolean {
        session.undoSpellingOff()?.let { c ->
            interacted = true
            redo.clear()
            undoBanner = "Turned spelling back on for ${baseOf(c.lemma)}"
            changed()
            showCurrent()
            sync()
            return true
        }
        if (session.undo(System.currentTimeMillis()) == null) return false
        interacted = true
        session.lastUndone?.let { h ->
            redo.add(h)
            undoBanner = "Undid ${baseOf(h.card.lemma)}${when (h.rating) { 3 -> " · Good"; 1 -> " · Again"; else -> "" }}"
        }
        changed()
        showCurrent()
        sync()
        return true
    }

    /** Gives the last undone answer again (same rating, same typed text / sentence) to the card it was for. */
    fun redo() {
        val h = redo.removeLastOrNull() ?: return
        val card = session.state.queue.firstOrNull { it.id == h.card.id } ?: h.card
        session.answer(card.copy(localDue = null), h.rating.takeIf { it == 1 || it == 3 } ?: 3, System.currentTimeMillis(), typed = h.typed, sentenceId = h.sentenceId, ms = h.ms)
        undoBanner = redo.lastOrNull()?.let { p -> "Undid ${baseOf(p.card.lemma)}${when (p.rating) { 3 -> " · Good"; 1 -> " · Again"; else -> "" }}" }
        interacted = true
        changed()
        showCurrent()
        sync()
    }

    fun dismissUndoBanner() { undoBanner = null }

    fun badSentence() {
        val c = rev.card ?: return
        if (!c.isListening) return
        interacted = true
        session.badSentence(c)
        changed()
        showCurrent()
        say("Sentence removed")
        sync()
    }

    /** type: "suspend" or "known". */
    fun wordAction(type: String) {
        val c = rev.card ?: return
        interacted = true
        session.wordAction(c.lemma, type)
        changed()
        showCurrent()
        sync()
    }

    /**
     * Word popup: sets [lemma] to known / learning / unknown on the server. Online only. On success every saved card
     * showing the word is recoloured and the result (new state, optional push-back) goes to [done]. Failures go to [failed] with a message.
     */
    /** Notes for the word popup from the server's answer (e.g. "Pushed back: needs 120 days (was 60)"), per word. */
    var wordNotes by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    /** Known / Learning / Unknown from the word popup: shown at once (the sentence recolours), sent in the background
     *  with the rest of the queue, offline too. The server's answer then sets the final state and any push-back note. */
    fun setWordState(lemma: String, status: String) {
        session.queueWordState(lemma, status)
        wordNotes = wordNotes - lemma
        hideAddedPriority(lemma)
        rev.card?.let { rev = rev.copy(card = Session.withWordState(it, lemma, status)) }
        patchInfo(lemma) { it.copy(state = status, priority = if (status == "learning") it.priority else null, prioritySource = if (status == "learning") it.prioritySource else null) }
        patchVariant(lemma) { if (status == "learning") it.copy(status = "learning") else it.copy(status = status, priority = null, prioritySource = null) }
        changed()
        sync()
    }

    private fun onWordState(r: StateResult) {
        if (!r.applied) { say("Word changes are switched off on the server."); return }
        if (!session.hasPendingState(r.lemma)) { // (a newer tap is on its way: that one decides)
            session.setWordState(r.lemma, r.state)
            rev.card?.let { rev = rev.copy(card = Session.withWordState(it, r.lemma, r.state)) }
            patchInfo(r.lemma) { it.copy(state = r.state, priority = if (r.state == "learning") r.priority ?: it.priority else null, prioritySource = if (r.state == "learning") r.prioritySource ?: it.prioritySource else null) }
            if (r.state == "learning" && r.priority != null) patchVariant(r.lemma) { it.copy(priority = r.priority, prioritySource = r.prioritySource) }
        }
        // The control only after a learning answer that carries a priority (null = old vocab API, writes off, or not learning).
        if (r.state == "learning" && r.priority != null && !session.hasPendingState(r.lemma)) showAddedPriority(r.lemma, r.priority, r.prioritySource ?: "auto")
        r.delay?.takeIf { it.delayed }?.let { wordNotes = wordNotes + (r.lemma to "Pushed back: needs ${it.requiredDays} days (was ${it.previous})") }
    }

    // ----- Ask AI (a chat with Gemini about a word of a listening sentence) -----
    private var chatClient: ChatClient? = null
    private val convs = store.loadChats().associateBy { it.key }.toMutableMap()
    private val chatJobs = mutableMapOf<String, Job>()
    /** The chat on screen, or null. */
    var chat by mutableStateOf<ChatConv?>(null)
        private set

    private fun putConv(c: ChatConv) {
        convs[c.key] = c
        if (chat?.key == c.key) chat = c
        if (!c.streaming) runCatching { store.saveChats(packChats(convs.values)) }
    }

    /** Opens the chat about [lemma] in the prompt's sentence (its first place there); a chat already had is shown again. */
    fun openChat(p: Prompt, lemma: String) {
        val id = p.sentenceId ?: return
        val seg = p.segs.firstOrNull { it.lemma == lemma } ?: return
        val key = "$id:${seg.a}:$lemma"
        showChat(convs[key] ?: ChatConv(key, id, seg.a, seg.b, lemma, p.ko, p.en ?: ""))
    }

    /** Opens the chat about the whole sentence ("Ask about the whole sentence"). */
    fun openSentenceChat(p: Prompt) {
        val id = p.sentenceId ?: return
        showChat(convs["$id:all"] ?: ChatConv("$id:all", id, 0, 0, null, p.ko, p.en ?: ""))
    }

    private fun showChat(c: ChatConv) {
        val conv = c.copy(t = System.currentTimeMillis())
        convs[conv.key] = conv
        chat = conv
        if (conv.messages.isEmpty() && !conv.streaming) askChat(conv)
    }

    fun closeChat() { chat = null } // (an answer still coming in is kept for when the chat is opened again)

    fun sendChat(text: String) {
        val conv = chat ?: return
        val t = text.trim()
        if (t.isEmpty() || conv.streaming) return
        // (a saved chat from before may end with an unanswered question: drop it so the questions do not pile up)
        askChat(conv.copy(messages = conv.messages.filter { !it.error }.dropLastWhile { it.role == "user" } + ChatMsg("user", t)))
    }

    /** Asks the first question again from scratch (a new answer; follow-ups are dropped). */
    fun askAgain() {
        val conv = chat ?: return
        chatJobs.remove(conv.key)?.cancel()
        askChat(conv.copy(messages = emptyList(), streaming = false))
    }

    /** Retries after a failed answer. */
    fun retryChat() {
        val conv = chat ?: return
        if (!conv.streaming) askChat(conv.copy(messages = conv.messages.filter { !it.error }.dropLastWhile { it.role == "model" }))
    }

    fun stopChat() {
        val conv = chat ?: return
        chatJobs.remove(conv.key)?.cancel()
        val last = conv.messages.lastOrNull()
        // A partly written answer stays, marked "(stopped)": the model did say it, and it keeps the turns in order. A
        // question stopped before any text came is dropped, since it has no answer to take turns with.
        val msgs = if (last?.role == "model") conv.messages.dropLast(1) + last.copy(stopped = true) else conv.messages
        putConv(conv.copy(messages = msgs.filter { it.role != "model" || it.text.isNotBlank() }.dropLastWhile { it.role == "user" }, streaming = false))
    }

    private fun askChat(conv: ChatConv) {
        val client = chatClient ?: return
        putConv(conv.copy(streaming = true))
        val req = if (conv.whole) ChatRequest(conv.sentenceId, messages = chatTurns(conv.messages))
        else ChatRequest(conv.sentenceId, conv.start, conv.end, conv.lemma, chatTurns(conv.messages))
        chatJobs[conv.key]?.cancel()
        chatJobs[conv.key] = scope.launch {
            client.ask(req) { ev ->
                withContext(Dispatchers.Main) {
                    val c = convs[conv.key] ?: return@withContext
                    val last = c.messages.lastOrNull()
                    val writing = last?.role == "model" && c.streaming && !last.error
                    when (ev) {
                        is ChatEvent.Text -> putConv(c.copy(messages = if (writing) c.messages.dropLast(1) + last!!.copy(text = last.text + ev.text) else c.messages + ChatMsg("model", ev.text)))
                        is ChatEvent.Done -> putConv(c.copy(streaming = false))
                        is ChatEvent.Failed -> putConv(c.copy(streaming = false, messages = (if (writing) c.messages.dropLast(1) + last!!.copy(stopped = true) else c.messages) + ChatMsg("model", ev.message, error = true)))
                    }
                }
            }
        }
    }

    /** "Study N more new cards": raises today's limit on the server, then fetches a batch. Needs the network. */
    fun extraNew() {
        val a = api ?: return
        val e = engine ?: return
        scope.launch {
            try {
                if (!mutex.withLock { e.flush().ok }) throw ApiError(ErrorKind.NETWORK, 0, "")
                a.extraNew()
            } catch (ex: ApiError) {
                if (ex.isAuth) authProblem(ex) else say(if (ex.kind == ErrorKind.NETWORK) "You need to be online to add new cards." else ex.message ?: "Failed.")
                return@launch
            }
            emptyChecked = true
            // A card that is due stays on screen (the new ones follow it); one that is only waiting (the "reviewing ahead" case)
            // gives way to the first new card.
            val now = System.currentTimeMillis()
            refill(keepScreen = rev.card?.let { (it.localDue ?: it.due ?: 0L) <= now } == true)
        }
    }

    // ---------------------------------------------------------------- audio
    /** Silence that keeps the audio output awake, so Play is heard sooner (see [OutputWarmer]). */
    private val warmer = OutputWarmer()

    /** The app went to the background: no Play tap can come, so the silence stops. */
    fun onBackground() = warmer.stop()

    private fun stopAudio() {
        player?.let { runCatching { it.stop() }; runCatching { it.release() } }
        player = null
        progressJob?.cancel()
        playing = false
        progress = 0f
        holding = false
    }

    private suspend fun audioFile(card: Card): File {
        val sid = card.prompt.sentenceId ?: throw ApiError(ErrorKind.NOTFOUND, 404, "No sentence")
        audioCache.get(sid)?.let { return it }
        val a = api ?: throw ApiError(ErrorKind.NETWORK, 0, "")
        return audioCache.put(sid, a.audio(card.prompt.audioUrl ?: "/audio/$sid"), wantedAudio())
    }

    private fun wantedAudio(): Set<String> =
        (session.state.queue + session.state.history.map { it.card } + prefetched.values.flatMap { it.first.cards })
            .filter { it.isListening }.flatMap { c -> listOfNotNull(c.prompt.sentenceId) + c.prompt.alts.mapNotNull { it.sentenceId } }.toSet()

    /** Autoplays once when a listening card opens ([autoplay] false: only prepares the audio for the Play button). */
    private fun startListening(card: Card, forToken: Int, autoplay: Boolean = true) {
        rev = rev.copy(audioLoading = true)
        if (!hfActive) warmer.keep() // wake the output (and the earbuds' stream) while the audio is fetched and prepared
        scope.launch {
            val mp = try {
                val f = audioFile(card)
                withContext(Dispatchers.IO) {
                    MediaPlayer().apply {
                        setAudioAttributes(AudioAttributes.Builder().setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).setUsage(io.github.alexknight0.koreansrs.handsfree.HeadsetMic.usage()).build()) // (voice control with the headset mic: call audio)
                        setDataSource(f.path)
                        prepare()
                    }.also { p -> p.setOnCompletionListener { if (player === p) { playing = false; progress = 1f; progressJob?.cancel() }
                        // Rewind now, while nothing waits for it: seeking a finished player inside the next start() held it back ~45 ms.
                        runCatching { p.seekTo(0) } } }
                }
            } catch (e: Exception) {
                if (forToken == token) {
                    val offline = e is ApiError && e.kind == ErrorKind.NETWORK
                    rev = rev.copy(audioLoading = false, audioErr = if (offline) "Audio isn't saved on this device and you're offline." else "Couldn't load the audio.")
                }
                return@launch
            }
            if (forToken != token) { mp.release(); return@launch } // moved on to another card
            stopAudio()
            player = mp
            rev = if (!autoplay) rev.copy(audioErr = "", audioLoading = false) // ready, not started
            else if (startPlayer(mp)) rev.copy(played = true, audioErr = "", audioLoading = false) else rev.copy(audioLoading = false)
        }
    }

    private val slowSpeed get() = slowRate.toFloat().coerceIn(0.3f, 1f)

    /** Plays from the start; [slow] at the slow-replay rate (while the Play button is held). */
    private fun startPlayer(mp: MediaPlayer, slow: Boolean = false): Boolean = try {
        val speed = if (slow) slowSpeed else 1f
        mp.playbackParams = PlaybackParams().setSpeed(speed)
        if (runCatching { mp.currentPosition }.getOrDefault(1) > 50) mp.seekTo(0) // (already at the start after a rewind or a fresh prepare)
        starting = true // (at once, before the first frame of the bar loop)
        mp.start()
        if (!hfActive) warmer.keep() // keep the output awake for the replays that follow
        playing = true
        progress = 0f
        anchorSpeed = speed
        progressJob?.cancel()
        progressJob = scope.launch {
            val dur = runCatching { mp.duration }.getOrDefault(0).toFloat()
            // Where the listener actually is comes from MediaPlayer.getTimestamp() (the media time that reaches the speaker,
            // output latency included). Only timestamps the player has really measured count (anchor media time > 0).
            // BarModel (see there) turns that and the lag learnt on earlier plays into ONE continuous target: a clock that
            // starts after the learnt lag, with the measured position eased in. The bar only moves forward, at 0.5x..1.5x
            // of the playback speed, so a cold output (longer lag than the learnt one) no longer makes it jump.
            val asked = android.os.SystemClock.uptimeMillis()
            speedChanged = false
            var lagSaved = false
            val bar = BarModel(anchorSpeed, learnedLagMs)
            var last = asked
            var lastLog = 0L
            try {
            while (playing && player === mp && dur > 0) {
                val now = android.os.SystemClock.uptimeMillis()
                // Dimmed with a spinner from the tap until the bar starts moving (= the sound is heard). From the first
                // moment (Alex: a delay before it showed felt like the tap was missed).
                starting = bar.shown == 0f
                val ts = runCatching { mp.timestamp }.getOrNull()
                val measured = ts != null && ts.anchorMediaTimeUs > 0 && ts.anchorSystemNanoTime > 0
                val sinceStart = (now - asked).toFloat()
                val projected = if (measured) ts!!.anchorMediaTimeUs / 1000f + (System.nanoTime() - ts.anchorSystemNanoTime) / 1_000_000f * ts.mediaClockRate else null
                val dt = (now - last).toFloat(); last = now
                val shown = bar.step(sinceStart, dt, projected)
                // Learn the lag once the timestamps have settled, from plays at one steady speed.
                if (projected != null && sinceStart > 1200f && !speedChanged) {
                    learnedLagMs = (sinceStart - projected / ts!!.mediaClockRate.coerceAtLeast(0.1f)).coerceIn(0f, 1500f)
                    if (!lagSaved) { lagSaved = true; prefs.edit().putFloat("lag", learnedLagMs).apply() }
                }
                if (bar.target > 0f || shown > 0f) {
                    progress = (shown / dur).coerceIn(0f, 1f)
                    if (now - lastLog > 100) { lastLog = now; android.util.Log.d("MalmunBar", "t=${now - asked} target=${bar.target.toInt()} shown=${shown.toInt()} measured=$measured lag=${learnedLagMs.toInt()} speed=$anchorSpeed dur=${dur.toInt()}") }
                    // The sound is over: show Replay now (the player's own "completed" comes late).
                    if (shown >= dur) { playing = false; progress = 1f; break }
                }
                delay(16)
            }
            } finally { starting = false }
        }
        true
    } catch (e: Exception) { starting = false; false } // (start failed: no bar loop will clear it)

    private var speedChanged = false

    /** A tap on Play: from the start at normal speed. */
    fun replay(slow: Boolean = false) {
        if (rev.audioLoading) return // the autoplay is about to start: a tap now would only restart it
        val mp = player
        if (mp == null) { say(rev.audioErr.ifEmpty { "Audio isn't ready yet." }); return }
        if (startPlayer(mp, slow)) { rev = rev.copy(played = true); hfManualPlay() } else say("Couldn't play the audio.")
    }

    /** A long press on Play: the sentence plays from the start at the slow rate, all the way through; letting go does not
     *  change it (Alex: no need to keep holding). Once per press (nothing restarts while the finger stays down). */
    fun holdStart() {
        if (rev.audioLoading || holding) return
        val mp = player ?: return
        holding = true
        if (startPlayer(mp, slow = true)) { rev = rev.copy(played = true); hfManualPlay() }
    }

    /** The finger is lifted after a long press: the slow play goes on. */
    fun holdEnd() {
        holding = false
    }

    /** Choose what to study: all, spelling only or listening only. Refetches the queue for that kind (offline: filters what is saved). */
    /** A row on the home screen: study all, spelling only or listening only. A new kind refetches the queue for it
     *  (offline the saved cards are filtered); the same kind just opens the card on screen. */
    fun startMode(m: String) {
        val d = device ?: return
        if (m !in listOf("all", "spelling", "listening")) return
        if (hfActive && m == "spelling") { say("Turn off voice control first."); return }
        screen = Screen.REVIEW
        if (m == d.mode) { showCurrent(); return }
        val old = d.mode
        val n = d.copy(mode = m)
        store.saveDevice(n)
        device = n
        emptyChecked = false
        stopAudio()
        // Keep what the old mode had, for when it is chosen again.
        session.state.meta?.let { meta -> prefetched[old] = Batch(meta.now, meta.day, meta.settings, meta.counts, session.state.queue) to System.currentTimeMillis() }
        session.mode = m
        val fetched = prefetched.remove(m)?.takeIf { System.currentTimeMillis() - it.second < PREFETCH_MAX_AGE }
        val cached = fetched?.first
        if (cached != null) {
            // Instant: the batch fetched ahead (minus cards answered since), then the server's fresh one in the background.
            val answered = session.state.history.map { it.card.id }.toSet() + session.state.events.map { it.cardId }
            session.replaceBatch(cached.copy(cards = cached.cards.filter { it.id !in answered }), now = fetched.second) // (waits count from when it was fetched)
            changed()
            showCurrent()
            scope.launch { refill(keepScreen = true) }
        } else {
            rev = ReviewState(loading = true)
            scope.launch { refill() }
        }
    }

    fun toggleSlow() {
        val d = device ?: return
        val n = d.copy(slow = !d.slow)
        store.saveDevice(n)
        device = n
    }

    /** Downloads the audio of queued listening cards (3 at a time, see downloadAudio) and drops files nobody needs once the cache is over its cap. */
    private fun prefetch() {
        prefetchJob?.cancel()
        prefetchJob = scope.launch {
            withContext(Dispatchers.IO) { audioCache.trim(wantedAudio()) }
            downloadAudio(session.state.queue)
        }
    }

    /** Word data of the alt sentences of [cards] (the batch carries it only for each card's first sentence), 100 sentences
     *  per call. Whatever could not be fetched (offline) is left out: those sentences have no word popup until the next batch. */
    private suspend fun altWords(cards: List<Card>): Map<String, SentenceWords> {
        val a = api ?: return emptyMap()
        val found = mutableMapOf<String, SentenceWords>()
        try { for (ids in cards.altIdsLackingWords().chunked(100)) found += a.getSentenceWords(ids) } catch (e: ApiError) { if (e.isAuth) authProblem(e) }
        return found
    }

    private var altWordsJob: Job? = null

    /** In the background: word data for the alt sentences of the queued cards, then into the queue and the card on screen. */
    private fun fillAltWords() {
        altWordsJob?.cancel()
        altWordsJob = scope.launch {
            val found = altWords(session.state.queue + session.state.history.map { it.card })
            if (found.isEmpty()) return@launch
            session.fillAltWords(found)
            rev.card?.let { rev = rev.copy(card = it.withAltWords(found)) }
            changed()
        }
    }

    /** Mobile data (or any metered connection) only gets the next sentences of each card; Wi-Fi gets every sentence of the queue. */
    private fun wholeQueueAudio(): Boolean {
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
        return runCatching { !cm.isActiveNetworkMetered }.getOrDefault(false)
    }

    /** Downloads the sentence audio of [cards] that is not saved yet (all sentences on Wi-Fi, see [audioPlan]), 3 at a time,
     *  until the cache is full. */
    private suspend fun downloadAudio(cards: List<Card>) {
        val a = api ?: return
        val todo = ArrayDeque(withContext(Dispatchers.IO) { audioPlan(cards, wholeQueueAudio()) { audioCache.has(it) } })
        val keep = wantedAudio()
        coroutineScope {
            (1..3).map {
                async {
                    while (!audioCache.full()) {
                        val c = todo.removeFirstOrNull() ?: break
                        try { audioCache.put(c.id, a.audio(c.url), keep); refreshReady() }
                        catch (e: ApiError) { if (e.kind == ErrorKind.NETWORK || e.isAuth) break }
                    }
                }
            }.awaitAll()
        }
        refreshReady()
    }

    /** Listening cards of the queue whose sentence is saved on the phone / listening cards in the queue; null until counted. */
    var offlineReady by mutableStateOf<Pair<Int, Int>?>(null)
        private set

    private fun refreshReady() {
        val q = session.state.queue.filter { session.mode == "all" || it.kind == session.mode }
        scope.launch { offlineReady = withContext(Dispatchers.IO) { readyCount(q) { audioCache.has(it) } } }
    }

    // ---------------------------------------------------------------- hands-free listening
    // The engine (handsfree/HandsFree.kt) lives here, not in the Activity or the service, so it survives both. The service
    // supplies the Android pieces (recognizer, voice, player, focus) and keeps the process alive with the screen off.
    private val hfPrefs = HandsFreePrefs(app)
    private var hfEngine: HandsFreeEngine? = null
    private var hfPending = false // the service is starting
    private val _hfFlow = MutableStateFlow(HfState())
    /** The engine's state, for the service's notification. */
    val hfFlow: StateFlow<HfState> = _hfFlow
    /** The engine's state for Compose; `on` shows the floating voice-control indicator. */
    var hf by mutableStateOf(HfState())
        private set
    /** Voice control is on or starting: the engine plays the sentence; spelling-only mode can't be chosen. */
    private val hfActive get() = hfPending || hfEngine?.state?.value?.on == true

    /** Local settings (pause between repeats, minutes without a command), edited in Options. */
    val handsFreePrefs get() = hfPrefs

    /** Turns voice control on from the review menu (Mixed or Listening mode; needs RECORD_AUDIO, the UI asks first). The mode and the card stay. */
    fun enterHandsFree() {
        if (device == null || hfActive || mode == "spelling") { if (hfActive) screen = Screen.REVIEW; return }
        hfPending = true
        screen = Screen.REVIEW
        // The review screen's own player stays ready for the Play button; only what it is playing right now stops.
        player?.let { runCatching { it.pause() } }
        warmer.stop()
        playing = false; progressJob?.cancel()
        try {
            androidx.core.content.ContextCompat.startForegroundService(app, android.content.Intent(app, HandsFreeService::class.java).setAction(HandsFreeService.ACTION_START))
        } catch (e: Exception) { handsFreeFailed("Couldn't start voice control: ${e.message}") }
    }

    /** True while voice control runs (or is starting): the menu toggle shows it on. */
    val voiceControlOn get() = hfActive

    /** The menu toggle. [start] is the permission-asking starter from the UI. */
    fun toggleVoiceControl(start: () -> Unit) { if (hfActive) stopHandsFree() else start() }

    /** The Play button played the sentence by hand: the voice loop steps aside until it has ended, then goes on after a pause. */
    private var manualWatch: kotlinx.coroutines.Job? = null
    /** The sound on screen is the voice loop's own (not this class's MediaPlayer); `playing` and `progress` then mirror it. */
    private var hfPlaying = false
    private fun hfManualPlay() {
        hfPlaying = false // a tap's sound has replaced the loop's
        val e = hfEngine ?: return
        if (!e.manualPlayStarted()) return
        manualWatch?.cancel()
        manualWatch = scope.launch {
            var n = 0
            while (playing && n++ < 3000) delay(20) // the moment the bar shows the end: the pause counts from here
            e.manualPlayEnded()
        }
    }

    /** The voice loop plays the sentence: the Play button and the bar show it like a tap's playback. */
    private fun hfPlayback(isPlaying: Boolean, p: Float) {
        if (isPlaying) {
            if (!hfPlaying) { hfPlaying = true; manualWatch?.cancel() }
            playing = true; progress = p
            if (!rev.played) rev = rev.copy(played = true)
        } else if (hfPlaying) {
            hfPlaying = false
            playing = false; progress = p
        }
    }

    /** The service is up: build the engine on its adapters and start. */
    fun startHandsFree(a: HfAdapters) {
        if (hfEngine?.state?.value?.on == true) return
        val e = HandsFreeEngine(scope, hfHost, a.player, a.speaker, a.listener, a.focus, ::hfPlayback) { hfPrefs.settings() }
        hfEngine = e
        scope.launch {
            e.state.collect { s ->
                val was = hf.on
                if (s.phase != hf.phase || s.card?.id != hf.card?.id || s.lastCommand != hf.lastCommand || s.micProblem != hf.micProblem)
                    android.util.Log.d("MalmunHF", "state ${s.phase} card=${s.card?.id} cmd=${s.lastCommand} heard=${s.lastHeard} by=${s.stoppedBy} msg=${s.message} mic=${s.micProblem}")
                hf = s; _hfFlow.value = s
                if (s.on) hfPending = false
                if (was && !s.on) hfEnded(e)
            }
        }
        e.start()
    }

    /** Turn it off (button, notification, voice "exit"). The same card stays, with the normal controls and no sound. */
    fun stopHandsFree() {
        val e = hfEngine
        if (e != null) e.stop() else if (hfPending) hfPending = false
    }

    fun handsFreeFailed(msg: String) {
        hfPending = false
        say(msg)
    }

    // The card on screen, its answer page and its audio stay exactly as they are when voice control ends.
    private fun hfEnded(e: HandsFreeEngine) {
        if (hfEngine === e) hfEngine = null
        hfPending = false
        if (hfPlaying) { hfPlaying = false; playing = false; progress = 0f }
        manualWatch?.cancel()
        hf = HfState(); _hfFlow.value = HfState()
    }

    /** Debug builds: pretend the recognizer heard [text]. */
    fun hear(text: String) { hfEngine?.hear(text) }

    private val hfHost = object : CardHost {
        override fun currentCard(): Card? = session.nextCard(System.currentTimeMillis())
        override fun reveal() = this@Controller.reveal()
        override suspend fun audio(card: Card): AudioRef = try {
            AudioRef.File(audioFile(card).path)
        } catch (e: kotlinx.coroutines.CancellationException) { throw e
        } catch (e: ApiError) { if (e.kind == ErrorKind.NETWORK) AudioRef.Offline else AudioRef.Failed
        } catch (e: Exception) { AudioRef.Failed }
        override fun answer(card: Card, rating: Int) = answerCard(card, rating, null)
        override fun undo(): Boolean = this@Controller.undo()
        override fun skip(card: Card) { session.deferToBack(card); changed(); showCurrent() }
        override fun listeningCount() = session.state.queue.count { it.isListening }
    }

    // ---------------------------------------------------------------- stats and settings
    fun loadStats() {
        val a = api ?: return
        stats = Loaded.Loading
        scope.launch {
            stats = try { Loaded.Ok(a.getStats()) } catch (e: ApiError) { if (e.isAuth) { authProblem(e); Loaded.Loading } else Loaded.Failed(failText(e, "Stats need a connection.")) }
        }
    }

    /** Fetches the Words page. Offline (or any failure) the last copy stays, with a note; with no copy it shows the message. */
    fun loadWords() {
        val a = api ?: return
        scope.launch {
            try {
                val w = a.getWords()
                words = Loaded.Ok(w); wordsNote = null
                runCatching { withContext(Dispatchers.IO) { store.saveWords(w) } }
            } catch (e: ApiError) {
                if (e.isAuth) { authProblem(e); return@launch }
                val copy = (words as? Loaded.Ok)?.value
                // The cause in plain words (Cloudflare's daily database limit names its reset time); the last copy and its run panel stay.
                if (copy != null) wordsNote = wordsFailureNote(e, true)
                else words = Loaded.Failed(wordsFailureNote(e, false))
            }
        }
    }

    /** "Run now" on the Words page: asks the Worker to start a generation run, then reloads the page. */
    fun runSyncNow() {
        val a = api ?: return
        scope.launch {
            try {
                a.runSync()
                say("Started")
            } catch (e: ApiError) {
                if (e.isAuth) { authProblem(e); return@launch }
                say(when { e.status == 503 -> "Not set up yet"; e.status == 409 -> "Already running"; e.kind == ErrorKind.NETWORK -> "You need to be online to start a run."; else -> e.message ?: "Failed." })
            }
            loadWords()
        }
    }

    /** Words page filter: the chosen segment (null = all), the search text and the opened rows. They live here so the 4 s refresh and recomposition keep them. */
    var wordsSegment by mutableStateOf<String?>(null)
        private set
    var wordsQuery by mutableStateOf("")
        private set
    var wordsOpen by mutableStateOf<Set<String>>(emptySet())
        private set
    /** A word the list should scroll to (set by a tap on a variant / base link). */
    var wordsJump by mutableStateOf<String?>(null)
        private set

    /** Tapping a slice, legend entry or chip: picks that segment, or clears it when it is already picked. Clears the search. */
    /** Priority sort and band filter of the Words page (shown only when the Worker sends priorities). */
    var wordsSortPriority by mutableStateOf(false)
        private set
    var wordsBand by mutableStateOf<String?>(null)
        private set
    fun toggleSortPriority() { wordsSortPriority = !wordsSortPriority }
    fun pickBand(id: String?) { wordsBand = if (id == null || id == wordsBand) null else id }

    /** Priority of a word just added as learning (from the state answer), shown as a control in the word popup for a while: lemma -> (value, source). */
    var addedPriority by mutableStateOf<Map<String, Pair<Int, String>>>(emptyMap())
        private set
    private val addedPriorityJobs = mutableMapOf<String, Job>()

    private fun showAddedPriority(lemma: String, value: Int, source: String) {
        addedPriority = addedPriority + (lemma to (value to source))
        addedPriorityJobs.remove(lemma)?.cancel()
        addedPriorityJobs[lemma] = scope.launch { delay(PRIORITY_SHOWN_MS); addedPriority = addedPriority - lemma }
    }
    private fun hideAddedPriority(lemma: String) { addedPriorityJobs.remove(lemma)?.cancel(); addedPriority = addedPriority - lemma }

    /** One-tap priority change (n = null: back to automatic) from a Words row or the popup after adding. Never blocks: no busy state, no dialog.
     *  A failure shows a short message and leaves the old value. */
    fun wordPriority(lemma: String, n: Int?) {
        val a = api ?: return
        scope.launch {
            try {
                val r = if (n == null) a.resetPriority(lemma) else a.setPriority(lemma, n)
                (words as? Loaded.Ok)?.value?.let { p ->
                    val np = withPriority(p, lemma, r.priority, r.prioritySource)
                    words = Loaded.Ok(np)
                    runCatching { withContext(Dispatchers.IO) { store.saveWords(np) } }
                }
                if (lemma in addedPriority) showAddedPriority(lemma, r.priority, r.prioritySource)
                patchInfo(lemma) { it.copy(priority = r.priority, prioritySource = r.prioritySource) }
                patchVariant(lemma) { it.copy(priority = r.priority, prioritySource = r.prioritySource) }
            } catch (e: ApiError) {
                if (e.isAuth) authProblem(e)
                else say(when { e.kind == ErrorKind.NETWORK -> "You need to be online to change the priority."; e.status == 502 -> "Couldn't change the priority (the vocab API refused)."; else -> e.message ?: "Failed." })
            }
        }
    }

    // ----- Word info by lemma (spelling answers' popup, Learn this meaning) -----
    /** GET /words/:lemma/info of the words looked at (answer, typed word, a Words row): meanings, state, priority, variants. Kept for the session. */
    var wordInfo by mutableStateOf<Map<String, WordInfoFull>>(emptyMap())
        private set
    private val infoLoading = mutableSetOf<String>()

    /** Fetches [lemma]'s info (again each time: its state may have changed). Offline or failing = nothing, callers fall back to what they have. */
    fun loadWordInfo(lemma: String) {
        val a = api ?: return
        if (lemma.isBlank() || lemma.length > 60 || !infoLoading.add(lemma)) return
        scope.launch {
            try { wordInfo = wordInfo + (lemma to a.getWordInfo(lemma)) }
            catch (e: ApiError) { if (e.isAuth) authProblem(e) }
            catch (e: Exception) { /* (offline: the popup then shows what the card has) */ }
            finally { infoLoading.remove(lemma) }
        }
    }

    /** Changes the cached info of [lemma] at once (a tap shows before the server answers). */
    private fun patchInfo(lemma: String, f: (WordInfoFull) -> WordInfoFull) { wordInfo[lemma]?.let { wordInfo = wordInfo + (lemma to f(it)) } }

    /** Changes the variant with key [key] everywhere in the cached infos (its row in a base word's list and the meaning that shows it). */
    private fun patchVariant(key: String, f: (VariantRef) -> VariantRef) {
        if ('#' !in key) return
        wordInfo = wordInfo.mapValues { (_, i) ->
            if (i.variants.none { it.key == key } && i.meanings.none { it.variant?.key == key }) i
            else i.copy(variants = i.variants.map { if (it.key == key) f(it) else it }, meanings = i.meanings.map { m -> m.variant?.takeIf { it.key == key }?.let { m.copy(variant = f(it)) } ?: m })
        }
    }

    /** The state of each "Learn this meaning" tap, by "<word>|<gloss>": busy | done | failed | offline | off (see [learnMessage]). */
    var learnState by mutableStateOf<Map<String, String>>(emptyMap())
        private set
    fun learnKey(base: String, gloss: String) = "$base|$gloss"

    /** "Learn this meaning": the Worker makes the variant in the vocab API; the word's info is then read again (the meaning shows Learning and
     *  its priority). Sentences and cards come from the next sync. A failure changes nothing and shows a message; never blocks anything else. */
    fun learnMeaning(base: String, gloss: String, pos: String = "", detail: String = "") {
        val a = api ?: return
        val k = learnKey(base, gloss)
        if (learnState[k] == "busy") return
        learnState = learnState + (k to "busy")
        scope.launch {
            try {
                val r = a.learnMeaning(base, gloss, pos, detail)
                learnState = learnState + (k to if (r.applied) "done" else "off")
                if (r.applied) {
                    // Show it at once (the list is read again below for the server's view).
                    wordInfo = wordInfo.mapValues { (_, i) ->
                        if (i.lemma != base && i.base != base) i
                        else i.copy(meanings = i.meanings.map { m -> if (m.g == gloss && r.variant != null) m.copy(variant = r.variant) else m }, variants = (i.variants.filter { it.key != r.lemma } + listOfNotNull(r.variant)))
                    }
                    loadWordInfo(base)
                }
            } catch (e: ApiError) {
                if (e.isAuth) authProblem(e)
                learnState = learnState + (k to if (e.kind == ErrorKind.NETWORK) "offline" else "failed")
            }
        }
    }

    /** "Stop studying" a meaning (variant [key]): the variant goes to unknown (same queued change as the Unknown button; cards and history are kept). */
    fun stopMeaning(key: String) {
        setWordState(key, "unknown")
        learnState = learnState.filterValues { it != "done" }
    }

    fun pickSegment(seg: String?) { wordsSegment = if (seg == null || seg == wordsSegment) null else seg; wordsQuery = "" }
    fun searchWords(q: String) { wordsQuery = q }
    fun toggleWordOpen(lemma: String) { wordsOpen = if (lemma in wordsOpen) wordsOpen - lemma else wordsOpen + lemma }
    /** Clears the chip and search, opens the word's row and asks the list to scroll to it. */
    fun jumpToWord(lemma: String) { wordsSegment = null; wordsQuery = ""; wordsOpen = wordsOpen + lemma; wordsJump = lemma }
    fun clearWordsJump() { wordsJump = null }

    /** The delete confirm on screen: what the server says would be lost, or null. */
    var deleteAsk by mutableStateOf<DeleteInfo?>(null)
        private set
    var deleteBusy by mutableStateOf(false)
        private set

    /** Delete in a word's detail: asks the server what would be lost (online only) and opens the confirm dialog. */
    fun askDelete(lemma: String) {
        val a = api ?: return
        if (wordBusy != null) return
        wordBusy = lemma
        scope.launch {
            try {
                deleteAsk = a.deleteInfo(lemma)
            } catch (ex: ApiError) {
                if (ex.isAuth) authProblem(ex)
                else if (ex.kind == ErrorKind.NOTFOUND) { say("Already gone"); loadWords() }
                else say(if (ex.kind == ErrorKind.NETWORK) "You need to be online to delete words." else ex.message ?: "Failed.")
            }
            wordBusy = null
        }
    }

    fun cancelDelete() { if (!deleteBusy) deleteAsk = null }

    /** Yes in the confirm: deletes the word (and a base word's variants) everywhere; on success the queue, history and pending changes forget it. */
    fun confirmDelete() {
        val a = api ?: return
        val lemma = deleteAsk?.lemma ?: return
        if (deleteBusy) return
        deleteBusy = true
        scope.launch {
            try {
                a.deleteWord(lemma)
            } catch (ex: ApiError) {
                deleteBusy = false
                if (ex.isAuth) { authProblem(ex); return@launch }
                if (ex.kind != ErrorKind.NOTFOUND) {
                    say(if (ex.kind == ErrorKind.NETWORK) "You need to be online to delete words." else ex.message ?: "Failed.")
                    return@launch
                }
            }
            session.forgetWord(lemma)
            (words as? Loaded.Ok)?.value?.let { p ->
                val mine = { r: WordRow -> r.lemma == lemma || (!lemma.contains('#') && r.lemma.startsWith("$lemma#")) }
                val trimmed = p.copy(studying = p.studying.filterNot(mine), next = p.next.filterNot(mine), waiting = p.waiting.filterNot(mine), problems = p.problems.filterNot(mine))
                words = Loaded.Ok(trimmed)
                runCatching { withContext(Dispatchers.IO) { store.saveWords(trimmed) } }
            }
            deleteBusy = false
            deleteAsk = null
            changed()
            say("Deleted")
            loadWords()
            prefetched.clear()
            refill(keepScreen = true)
        }
    }

    /** Move a word to the front of the new-card queue (online only), then reload the page and the batch. */
    fun wordFront(lemma: String) = wordAct(lemma) { it.wordFront(lemma) }

    /** Suspend or unsuspend a word (online only), then reload the page and the batch. */
    fun wordSuspend(lemma: String, suspend: Boolean) = wordAct(lemma) { it.wordAction(lemma, if (suspend) "suspend" else "unsuspend") }

    private fun wordAct(lemma: String, call: suspend (MalmunApi) -> Unit) {
        val a = api ?: return
        if (wordBusy != null) return
        wordBusy = lemma
        scope.launch {
            try {
                call(a)
            } catch (ex: ApiError) {
                wordBusy = null
                if (ex.isAuth) authProblem(ex) else say(if (ex.kind == ErrorKind.NETWORK) "You need to be online to change a word." else ex.message ?: "Failed.")
                return@launch
            }
            wordBusy = null
            loadWords()
            // The study queue changed on the server: fetch it again, but only when nothing of ours is waiting to be sent
            // (refill flushes first and leaves the queue alone if that fails or anything is still pending).
            prefetched.clear()
            refill(keepScreen = true)
        }
    }

    /** Turns a word's spelling card off / on from the Words page (online only), then reloads the page and the queue. */
    fun wordSpellingOff(lemma: String, off: Boolean) = wordAct(lemma) { it.spellingOff(lemma, off) }

    /** True while a split fix is being saved. */
    var splitBusy by mutableStateOf(false)
        private set

    /**
     * Saves how chunks of the listening sentence on screen are split (Fix word split): one POST /split-fixes per request, online
     * only. The card on screen gets the fixed words at once; the queued and saved cards whose sentences contain a fixed chunk get
     * fresh word data from POST /sentences/words, so the fix shows there without waiting for the next batch.
     * [chunks] are the chunk texts that changed (their sentences are refreshed). [done] gets null, or the failure message.
     */
    fun saveSplitFix(requests: List<SplitFixRequest>, chunks: List<String>, done: (String?) -> Unit) {
        val a = api ?: return done("Not paired.")
        val sid = rev.card?.prompt?.sentenceId ?: return done("No sentence.")
        if (splitBusy) return
        splitBusy = true
        scope.launch {
            try {
                for (req in requests) {
                    val r = a.postSplitFix(req)
                    val fixed = r.sentences
                    session.refreshWords(fixed)
                    rev.card?.let { rev = rev.copy(card = it.withFixedWords(fixed)) }
                    changed()
                }
                val ids = session.sentenceIdsWith(chunks).filter { it != sid }
                for (part in ids.chunked(100)) {
                    val found = a.getSentenceWords(part)
                    session.refreshWords(found)
                    rev.card?.let { rev = rev.copy(card = it.withFixedWords(found)) }
                }
                changed()
                splitBusy = false
                done(null)
            } catch (ex: ApiError) {
                splitBusy = false
                if (ex.isAuth) authProblem(ex)
                done(if (ex.kind == ErrorKind.NETWORK) "You need to be online to fix a split." else ex.message ?: "Failed.")
            }
        }
    }

    fun loadSettings() {
        val a = api ?: return
        settings = Loaded.Loading
        settingsMsg = ""
        scope.launch {
            settings = try { Loaded.Ok(a.getSettings()) } catch (e: ApiError) { if (e.isAuth) { authProblem(e); Loaded.Loading } else Loaded.Failed(failText(e, "Settings need a connection.")) }
        }
    }

    fun saveSettings(s: Settings) {
        val a = api ?: return
        scope.launch {
            try {
                val saved = a.putSettings(s)
                settings = Loaded.Ok(saved)
                session.updateSettings(saved)
                changed()
                settingsMsg = "Saved."
            } catch (e: ApiError) {
                if (e.isAuth && !e.isRefusedCall) authProblem(e) else settingsMsg = failText(e, "Settings need a connection.")
            }
        }
    }

    private fun failText(e: ApiError, offline: String) = if (e.kind == ErrorKind.NETWORK) "Can't reach the server. $offline" else e.message ?: "Failed."

    fun open(s: Screen) {
        if (s != Screen.REVIEW) { stopAudio(); warmer.stop(); undoBanner = null }
        screen = s
        when (s) { Screen.HOME -> loadOverview(); Screen.STATS -> loadStats(); Screen.WORDS -> loadWords(); Screen.SETTINGS -> loadSettings(); else -> {} }
    }

    /** Sends what is pending, then fetches the home screen's counts. */
    fun loadOverview() {
        val a = api ?: return
        if (overview == null) overviewNote = "Loading…"
        scope.launch {
            try {
                engine?.let { e -> mutex.withLock { e.flush() } }
                overview = a.getOverview()
                overviewNote = null
            } catch (e: ApiError) {
                if (e.isAuth) authProblem(e) else overviewNote = if (overview == null) "Can't reach the server." else "Can't reach the server. These counts may be old."
            }
        }
    }
}

/** The same card with the same sentence: re-showing it would only restart its audio. */
fun sameCard(a: Card, b: Card) = a.id == b.id && a.reps == b.reps && a.prompt.sentenceId == b.prompt.sentenceId

/** Cards left in the queue at which the next batch is fetched in the background (see Controller.topUp). */
const val TOP_UP_AT = 8

/** A batch fetched ahead is used for at most this long; after that choosing the mode fetches a new one. */
/** Answer times are capped at a minute (as Anki does), so a card left open does not skew the stats. */
const val MAX_ANSWER_MS = 60_000L
const val PREFETCH_MAX_AGE = 10 * 60_000L
