package io.github.alexknight0.koreansrs.handsfree

import io.github.alexknight0.koreansrs.model.Card
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

// Hands-free listening: the Korean sentence repeats (with a pause) until the user says a command. This file is plain
// Kotlin with no Android types, so the whole state machine is tested with fakes (HandsFreeEngineTest).

/** What the speech recognizer reports; always delivered on the main thread. */
sealed interface Heard {
    data class Text(val alternatives: List<String>, val partial: Boolean) : Heard
    /** Recognition trouble (no English speech pack, microphone busy, ...). [fatal]: it will not recover by itself. */
    data class Problem(val message: String, val fatal: Boolean) : Heard
}

/** Continuous listening for commands: the adapter restarts the platform recognizer itself after each result or timeout. */
interface CommandListener {
    fun start(onHeard: (Heard) -> Unit)
    /** Stop hearing (while the app speaks, or audio focus is lost); anything half-heard is thrown away. */
    fun mute()
    /** Hear again, with a fresh recognizer session. */
    fun resume()
    /** Release the recognizer. */
    fun stop()
}

interface EnglishSpeaker {
    /** Speaks [text] and returns when it is done; false when there is no voice or it failed. */
    suspend fun speak(text: String): Boolean
    fun cancel()
}

sealed interface AudioRef {
    data class File(val path: String) : AudioRef
    /** Not saved on the phone and there is no network. */
    data object Offline : AudioRef
    data object Failed : AudioRef
}

enum class PlayResult { Done, Failed }

interface KoreanPlayer {
    /** Plays the sentence once; returns when it ends. [onProgress] gets how far along it is (0..1) while it plays. */
    suspend fun play(audio: AudioRef, onProgress: (Float) -> Unit = {}): PlayResult
    fun cancel()
}

enum class FocusEvent { LostTransient, Lost, Gained }

interface FocusGate {
    /** Takes audio focus; false when it was refused (e.g. a call is going on). A later grant arrives as [FocusEvent.Gained]. */
    fun request(onEvent: (FocusEvent) -> Unit): Boolean
    fun abandon()
}

/** The study queue, as the engine needs it (implemented by the Controller, which answers through the Session). */
interface CardHost {
    /** The card the Session shows now (listening or, in Mixed mode, spelling); null when the queue is empty. */
    fun currentCard(): Card?
    /** Shows the answer page of the card on screen (what the Show answer button does); nothing when it is already shown. */
    fun reveal()
    /** The sentence audio: from the cache, else downloaded. */
    suspend fun audio(card: Card): AudioRef
    /** Good (3) or Again (1), exactly like tapping the button. */
    fun answer(card: Card, rating: Int)
    /** Takes the last answer back; false when there is nothing to undo. */
    fun undo(): Boolean
    /** Moves a card (without audio) to the back of the queue, without answering it. */
    fun skip(card: Card)
    /** Listening cards in the queue. */
    fun listeningCount(): Int
}

data class HfSettings(val pauseMs: Long = 4_000, val idleTimeoutMs: Long = 180_000) {
    companion object {
        /** From the Options fields: pause in seconds (1..30) and minutes without a command (1..60). */
        fun fromUser(pauseSec: Double, timeoutMin: Double) = HfSettings(
            (pauseSec.coerceIn(1.0, 30.0) * 1000).toLong(), (timeoutMin.coerceIn(1.0, 60.0) * 60_000).toLong())
    }
}

/** SPELLING: the card on screen is a spelling card (Mixed mode); voice control waits, silent, until a listening card comes. */
enum class HfPhase { OFF, LOADING, PLAYING, GAP, STOPPED, ENGLISH, FOCUS_PAUSED, DONE, SPELLING }
enum class StoppedBy { STOP, TIMEOUT }

data class HfState(
    val on: Boolean = false,
    val phase: HfPhase = HfPhase.OFF,
    val card: Card? = null,
    val stoppedBy: StoppedBy? = null,
    val lastHeard: String? = null,
    val lastCommand: Command? = null,
    val message: String? = null,
    val micProblem: String? = null,
)

class HandsFreeEngine(
    private val scope: CoroutineScope,
    private val host: CardHost,
    private val player: KoreanPlayer,
    private val speaker: EnglishSpeaker,
    private val listener: CommandListener,
    private val focus: FocusGate,
    /** The loop's own sentence audio: (playing, progress 0..1). `(false, 1f)` = it ended, `(false, 0f)` = it was cut off or failed. */
    private val onPlayback: (Boolean, Float) -> Unit = { _, _ -> },
    private val settings: () -> HfSettings = { HfSettings() },
) {
    private val _state = MutableStateFlow(HfState())
    val state: StateFlow<HfState> = _state

    private var job: Job? = null
    private var idleJob: Job? = null
    private var idleExpired = false
    /** The Korean is repeating (or about to), as opposed to stopped by "stop" / the timeout. */
    private var repeating = false
    /** What is said now (a confirmation, English) is the app's own voice: nothing heard counts. */
    private var deaf = false
    private var focusPaused = false     // audio focus is gone (transient: listener muted; permanent: listener stays on)
    private var focusLostForGood = false
    private var resumeAfterFocus = false
    private var before: HfState? = null // the state to go back to after focus returns / English / nothing-to-undo
    private var doneSpoken = false
    /** The engine itself is changing the queue (answer, undo, skip, reveal): the Controller's change notice is not a tap. */
    private var inHost = false
    /** The user played the sentence with the Play button: the loop waits for it to end ([manualPlayEnded]). */
    private var yielded = false

    private inline fun <T> hostCall(f: () -> T): T { inHost = true; try { return f() } finally { inHost = false } }

    private fun set(f: HfState.() -> HfState) { _state.value = _state.value.f() }
    private val on get() = _state.value.on
    private val pauseMs get() = settings().pauseMs

    // ---------------------------------------------------------------- on / off
    fun start() {
        if (on) return
        _state.value = HfState(on = true, phase = HfPhase.LOADING)
        listener.start(::onHeard)
        if (!focus.request(::onFocus)) {
            // Refused (a call): wait for the grant.
            focusPaused = true; resumeAfterFocus = true
            listener.mute()
            set { copy(phase = HfPhase.FOCUS_PAUSED, card = host.currentCard()) }
            return
        }
        startLoop(host.currentCard())
    }

    /** Turn the mode off (button, notification, "exit"). */
    fun stop() {
        if (!on) return
        halt()
        listener.stop()
        focus.abandon()
        focusPaused = false; focusLostForGood = false; deaf = false; repeating = false
        _state.value = HfState()
    }

    /**
     * The Controller calls this whenever the card on screen may have changed. Taps (Good, Again, Undo, Redo...) move the
     * queue just like voice commands do, so the loop follows: a different card (or the same one answered again) starts the
     * loop on it, and whatever the engine was saying about the old one is dropped. An idle mode (no cards) tries again.
     */
    fun onCardsChanged() {
        if (!on || inHost || focusPaused) return
        val next = host.currentCard()
        val cur = _state.value.card
        if (_state.value.phase == HfPhase.DONE) { if (!deaf && next != null) startLoop(next); return }
        if (next != null && cur != null && next.id == cur.id && next.reps == cur.reps) return
        halt()
        startLoop(next)
    }

    /**
     * The Play button was tapped (or held): the loop steps aside so the two sounds don't overlap, keeping its place.
     * Returns true when it did; the caller then calls [manualPlayEnded] once the sentence has finished.
     */
    fun manualPlayStarted(): Boolean {
        if (!on || deaf || focusPaused || !repeating) return false
        if (_state.value.phase !in listOf(HfPhase.PLAYING, HfPhase.GAP, HfPhase.LOADING)) return false
        job?.cancel(); job = null
        idleJob?.cancel(); idleJob = null
        player.cancel()
        yielded = true
        set { copy(phase = HfPhase.GAP) }
        return true
    }

    /** The sentence played by hand has ended: the loop goes on, one pause after this moment (the end of the last playback). */
    fun manualPlayEnded() {
        if (!on || !yielded) return
        startLoop(host.currentCard(), gapFirst = true)
    }

    /** A tap that means the same as a spoken command (Show answer = "english"). */
    fun command(cmd: Command) { if (on) act(cmd) }

    /** Debug / tests: as if the recognizer heard [text]. */
    fun hear(text: String) = onHeard(Heard.Text(listOf(text), false))

    // ---------------------------------------------------------------- the loop
    /** Stops everything that is playing or speaking, and the idle timer. */
    private fun halt() {
        job?.cancel(); job = null
        idleJob?.cancel(); idleJob = null
        player.cancel()
        speaker.cancel()
        onPlayback(false, 0f)
    }

    private fun startLoop(first: Card?, gapFirst: Boolean = false) {
        job?.cancel(); job = null; player.cancel()
        yielded = false
        deaf = false
        repeating = true
        doneSpoken = false
        if (focusLostForGood) {
            if (!focus.request(::onFocus)) { enterFocusPause(); return }
            focusLostForGood = false; focusPaused = false
            listener.resume()
        }
        if (first != null && !first.isListening) { waitForListening(first); return }
        startIdle()
        set { copy(phase = HfPhase.LOADING, stoppedBy = null, message = null) }
        job = scope.launch { loop(first, gapFirst) }
    }

    /** A spelling card is on screen: nothing to repeat and no commands (except exit) until a listening card comes. */
    private fun waitForListening(card: Card) {
        repeating = false
        idleJob?.cancel(); idleJob = null
        set { copy(card = card, phase = HfPhase.SPELLING, stoppedBy = null, message = null) }
    }

    private fun startIdle() {
        idleExpired = false
        idleJob?.cancel()
        idleJob = scope.launch {
            delay(settings().idleTimeoutMs)
            idleExpired = true
            // In the pause: stop now. Playing or loading: the loop notices when the sentence has ended.
            if (_state.value.phase == HfPhase.GAP) { job?.cancel(); job = scope.launch { timeout() } }
        }
    }

    private suspend fun loop(first: Card?, gapFirst: Boolean) {
        var cur = first
        var gap = gapFirst
        var skips = 0
        while (true) {
            val card = cur ?: return done("No more listening cards")
            set { copy(card = card, phase = HfPhase.LOADING) }
            val audio = host.audio(card)
            if (audio is AudioRef.Offline || audio is AudioRef.Failed) {
                hostCall { host.skip(card) }
                if (++skips >= host.listeningCount().coerceAtLeast(1)) return done("No listening audio is available offline")
                set { copy(message = "Skipped a card: its audio isn't saved offline") }
                say("Skipping, audio isn't saved offline")
                cur = host.currentCard()
                if (cur != null && !cur.isListening) return waitForListening(cur)
                continue
            }
            while (true) {
                if (idleExpired) return timeout()
                if (gap) { set { copy(phase = HfPhase.GAP) }; delay(pauseMs); gap = false; continue }
                set { copy(phase = HfPhase.PLAYING) }
                onPlayback(true, 0f)
                val result = player.play(audio) { onPlayback(true, it) }
                onPlayback(false, if (result == PlayResult.Done) 1f else 0f)
                if (result == PlayResult.Failed) {
                    hostCall { host.skip(card) }
                    if (++skips >= host.listeningCount().coerceAtLeast(1)) return done("No listening audio is available offline")
                    say("Skipping, audio failed")
                    cur = host.currentCard()
                    if (cur != null && !cur.isListening) return waitForListening(cur)
                    break
                }
                skips = 0
                if (idleExpired) return timeout()
                gap = true
            }
        }
    }

    private suspend fun timeout() {
        repeating = false
        idleJob?.cancel()
        set { copy(phase = HfPhase.STOPPED, stoppedBy = StoppedBy.TIMEOUT, message = "No command heard, stopped repeating") }
        say("No command heard. Stopped repeating. Say repeat to go on.")
    }

    private suspend fun done(msg: String) {
        repeating = false
        idleJob?.cancel()
        set { copy(phase = HfPhase.DONE, message = msg) }
        if (!doneSpoken) { doneSpoken = true; say(msg) }
    }

    /** The app's own voice: the recognizer is muted while it speaks (and a moment after), so it never hears itself. */
    private suspend fun say(text: String) {
        deaf = true
        listener.mute()
        try {
            speaker.speak(text)
            delay(SETTLE_MS)
        } finally {
            deaf = false
            // Also when cancelled (a tap moved to another card meanwhile): the recognizer must not stay muted.
            if (!focusPaused || focusLostForGood) listener.resume()
        }
    }

    // ---------------------------------------------------------------- commands
    private fun onHeard(h: Heard) {
        if (!on) return
        when (h) {
            is Heard.Problem -> set { copy(micProblem = h.message) }
            is Heard.Text -> {
                if (deaf || focusPaused && !focusLostForGood) return
                set { copy(lastHeard = h.alternatives.firstOrNull() ?: lastHeard, micProblem = null) }
                parseCommand(h.alternatives)?.let { act(it) }
            }
        }
    }

    private fun act(cmd: Command) {
        val s = _state.value
        val card = s.card
        if ((cmd == Command.GOOD || cmd == Command.AGAIN) && card == null) return
        // A spelling card is answered by typing: only "exit" means anything there.
        if (s.phase == HfPhase.SPELLING && cmd != Command.EXIT) return
        val wasRepeating = repeating
        deaf = true // until the confirmation is over, nothing heard counts (the final result of this very command, for one)
        halt()
        set { copy(lastCommand = cmd) }
        // What to go back to when a command only interrupts (English, nothing to undo).
        val back = s.copy(lastCommand = cmd)
        job = scope.launch {
            when (cmd) {
                Command.STOP -> {
                    repeating = false
                    set { copy(phase = HfPhase.STOPPED, stoppedBy = StoppedBy.STOP, message = null) }
                    say("Stopped")
                }
                Command.REPEAT -> {
                    say("Repeating")
                    startLoop(card ?: host.currentCard())
                }
                Command.ENGLISH -> {
                    hostCall { host.reveal() } // the answer page appears, as with the Show answer button
                    set { copy(phase = HfPhase.ENGLISH) }
                    val en = card?.prompt?.en
                    say(if (en.isNullOrBlank()) "No English for this card" else en)
                    if (wasRepeating) startLoop(card, gapFirst = true) else set { back.copy(lastHeard = lastHeard, lastCommand = cmd) }
                }
                Command.GOOD, Command.AGAIN -> {
                    say(if (cmd == Command.GOOD) "Good" else "Again")
                    hostCall { host.answer(card!!, if (cmd == Command.GOOD) 3 else 1) }
                    startLoop(host.currentCard())
                }
                Command.UNDO -> {
                    if (hostCall { host.undo() }) {
                        say("Undone")
                        startLoop(host.currentCard())
                    } else {
                        say("Nothing to undo")
                        if (wasRepeating) startLoop(card, gapFirst = false) else set { back.copy(lastHeard = lastHeard, lastCommand = cmd) }
                    }
                }
                Command.EXIT -> {
                    say("Listening mode off")
                    stop()
                }
            }
        }
    }

    // ---------------------------------------------------------------- audio focus
    private fun enterFocusPause() {
        before = _state.value.takeIf { it.phase != HfPhase.FOCUS_PAUSED } ?: before
        focusPaused = true
        set { copy(phase = HfPhase.FOCUS_PAUSED) }
    }

    private fun onFocus(e: FocusEvent) {
        if (!on) return
        when (e) {
            FocusEvent.LostTransient, FocusEvent.Lost -> {
                if (focusPaused) { if (e == FocusEvent.Lost) focusLostForGood = true; return }
                resumeAfterFocus = repeating
                halt()
                deaf = false
                repeating = false
                if (e == FocusEvent.LostTransient) listener.mute() else focusLostForGood = true // for good: still listening for "repeat"
                enterFocusPause()
            }
            FocusEvent.Gained -> {
                if (!focusPaused) return
                focusPaused = false; focusLostForGood = false
                listener.resume()
                if (resumeAfterFocus) startLoop(host.currentCard())
                else set { (before ?: this).copy(lastHeard = lastHeard, micProblem = micProblem) }
            }
        }
    }

    companion object {
        /** After the app has spoken, the recognizer stays off this long (the speaker's tail must not be heard). */
        const val SETTLE_MS = 300L
    }
}
