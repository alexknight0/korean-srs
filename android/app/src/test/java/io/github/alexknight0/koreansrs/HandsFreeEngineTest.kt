package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.handsfree.AudioRef
import io.github.alexknight0.koreansrs.handsfree.CardHost
import io.github.alexknight0.koreansrs.handsfree.Command
import io.github.alexknight0.koreansrs.handsfree.CommandListener
import io.github.alexknight0.koreansrs.handsfree.EnglishSpeaker
import io.github.alexknight0.koreansrs.handsfree.FocusEvent
import io.github.alexknight0.koreansrs.handsfree.FocusGate
import io.github.alexknight0.koreansrs.handsfree.HandsFreeEngine
import io.github.alexknight0.koreansrs.handsfree.Heard
import io.github.alexknight0.koreansrs.handsfree.HfPhase
import io.github.alexknight0.koreansrs.handsfree.HfSettings
import io.github.alexknight0.koreansrs.handsfree.KoreanPlayer
import io.github.alexknight0.koreansrs.handsfree.PlayResult
import io.github.alexknight0.koreansrs.handsfree.StoppedBy
import io.github.alexknight0.koreansrs.model.Card
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class HandsFreeEngineTest {
    private class Fakes(val scope: TestScope, var pause: Long = 4_000, var idle: Long = 180_000) {
        val log = mutableListOf<String>()
        val plays = mutableListOf<Pair<Long, String>>()   // (virtual time, card id)
        val spoken = mutableListOf<String>()
        var onHeard: ((Heard) -> Unit)? = null
        var muted = false
        var listenerStopped = false
        var focusAbandoned = false
        var focusGranted = true
        var focusCb: ((FocusEvent) -> Unit)? = null
        var playMs = 1_000L
        var speakMs = 500L
        val cards = mutableListOf<Card>()
        val answers = mutableListOf<Pair<String, Int>>()
        val answered = mutableListOf<Card>()
        val skipped = mutableListOf<String>()
        val offline = mutableSetOf<String>()
        var current: String = ""
        var reveals = 0
        /** A tap on Good/Again/...: the queue moves by itself and the Controller tells the engine. */
        fun tapAnswer(e: HandsFreeEngine) { answered += cards.removeAt(0); e.onCardsChanged() }

        val host = object : CardHost {
            override fun currentCard() = cards.firstOrNull()
            override fun reveal() { reveals++ }
            override suspend fun audio(card: Card) = if (card.id in offline) AudioRef.Offline else AudioRef.File("/x/${card.id}")
            override fun answer(card: Card, rating: Int) { answers += card.id to rating; cards.removeAll { it.id == card.id }; answered += card }
            override fun undo(): Boolean { val c = answered.removeLastOrNull() ?: return false; cards.add(0, c); answers.removeLast(); log += "undo"; return true }
            override fun skip(card: Card) { skipped += card.id; cards.removeAll { it.id == card.id }; cards.add(card) }
            override fun listeningCount() = cards.size
        }
        val player = object : KoreanPlayer {
            override suspend fun play(audio: AudioRef, onProgress: (Float) -> Unit): PlayResult {
                plays += scope.currentTime to (audio as AudioRef.File).path.substringAfterLast('/')
                current = "playing"
                try {
                    // progress every 100 ms of the sentence, like the Android player's ticker
                    var t = 0L
                    while (t < playMs) { val step = minOf(100L, playMs - t); delay(step); t += step; if (t < playMs) onProgress(t.toFloat() / playMs) }
                } finally { current = "" }
                return PlayResult.Done
            }
            override fun cancel() { log += "player.cancel" }
        }
        val speaker = object : EnglishSpeaker {
            override suspend fun speak(text: String): Boolean {
                spoken += text
                delay(speakMs)
                return true
            }
            override fun cancel() { log += "speaker.cancel" }
        }
        val listener = object : CommandListener {
            override fun start(onHeard: (Heard) -> Unit) { this@Fakes.onHeard = onHeard }
            override fun mute() { muted = true }
            override fun resume() { muted = false }
            override fun stop() { listenerStopped = true }
        }
        val focus = object : FocusGate {
            override fun request(onEvent: (FocusEvent) -> Unit): Boolean { focusCb = onEvent; return focusGranted }
            override fun abandon() { focusAbandoned = true }
        }
        /** What the review screen would show: (virtual time, playing, progress), one entry per change. */
        val shown = mutableListOf<Triple<Long, Boolean, Float>>()
        fun engine() = HandsFreeEngine(scope.backgroundScope, host, player, speaker, listener, focus, { p, f -> shown += Triple(scope.currentTime, p, f) }) { HfSettings(pause, idle) }
        fun say(text: String, partial: Boolean = false) = onHeard!!(Heard.Text(listOf(text), partial))
        fun say(vararg alts: String) = onHeard!!(Heard.Text(alts.toList(), false))
    }

    private fun TestScope.fakes(n: Int = 3, pause: Long = 4_000, idle: Long = 180_000) =
        Fakes(this, pause, idle).also { f -> repeat(n) { f.cards += listening("w$it") } }

    private suspend fun TestScope.at(t: Long) { advanceTimeBy(t - currentTime); runCurrent() }

    @Test fun koreanRepeatsWithAFourSecondPause() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent()
        at(15_000)
        // 1 s of Korean, 4 s of pause, again
        assertEquals(listOf(0L, 5_000L, 10_000L, 15_000L), f.plays.map { it.first })
        assertTrue(f.plays.all { it.second == "w0:listening" })
        assertEquals(HfPhase.PLAYING, e.state.value.phase)
        e.stop()
    }

    @Test fun pauseSettingIsUsed() = runTest {
        val f = fakes(pause = 6_000); val e = f.engine()
        e.start(); runCurrent(); at(14_000)
        assertEquals(listOf(0L, 7_000L, 14_000L), f.plays.map { it.first })
        e.stop()
    }

    @Test fun stopEndsTheRepeatingButStillListens() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        f.say("stop"); runCurrent()
        at(20_000)
        assertEquals(1, f.plays.size)
        assertEquals(HfPhase.STOPPED, e.state.value.phase)
        assertEquals(StoppedBy.STOP, e.state.value.stoppedBy)
        assertEquals(listOf("Stopped"), f.spoken)
        assertFalse(f.muted)
        f.say("good"); at(21_500)
        assertEquals(listOf("w0:listening" to 3), f.answers)
        assertEquals("w1:listening", f.plays.last().second)
        e.stop()
    }

    @Test fun partialStopActsAtOnce() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("stop", partial = true); runCurrent()
        assertEquals(HfPhase.STOPPED, e.state.value.phase)
        // the final result of the same utterance is not a second command
        f.say("stop"); at(5_000)
        assertEquals(listOf("Stopped"), f.spoken)
        e.stop()
    }

    @Test fun repeatAfterStopAndWhilePlaying() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("stop"); at(2_000)
        f.say("repeat"); at(3_000)
        assertEquals(HfPhase.PLAYING, e.state.value.phase)
        val n = f.plays.size
        assertEquals(2, n)
        f.say("repeat"); at(4_000) // while playing: restarts the Korean now
        assertEquals(n + 1, f.plays.size)
        assertTrue(f.spoken.containsAll(listOf("Stopped", "Repeating")))
        e.stop()
    }

    @Test fun englishSpeaksTheSentenceThenRepeatingResumes() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("english"); runCurrent()
        assertEquals(HfPhase.ENGLISH, e.state.value.phase)
        assertEquals(listOf("sentence w0"), f.spoken)
        assertTrue("player.cancel" in f.log)
        at(500 + 500 + 300) // spoken + settle
        assertEquals(HfPhase.GAP, e.state.value.phase)
        at(1_300 + 4_000)
        assertEquals(2, f.plays.size)
        e.stop()
    }

    @Test fun englishWhileStoppedStaysStopped() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("stop"); at(2_000)
        f.say("english"); at(5_000)
        assertEquals("sentence w0", f.spoken.last())
        assertEquals(HfPhase.STOPPED, e.state.value.phase)
        assertEquals(1, f.plays.size)
        e.stop()
    }

    @Test fun blankEnglishSaysSo() = runTest {
        val f = fakes(1); f.cards[0] = f.cards[0].copy(prompt = f.cards[0].prompt.copy(en = ""))
        val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("english"); runCurrent()
        assertEquals("No English for this card", f.spoken.last())
        e.stop()
    }

    @Test fun goodAndAgainAnswerOnceAndStartTheNextCard() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("good"); at(500 + 500 + 300 + 10)
        assertEquals(listOf("w0:listening" to 3), f.answers)
        assertEquals("Good", f.spoken.last())
        assertEquals("w1:listening", f.plays.last().second)
        assertEquals("w1:listening", e.state.value.card?.id)
        f.say("wrong"); at(5_300)
        f.say("again"); at(6_000) // heard while "Again" is being confirmed: dropped
        assertEquals(listOf("w0:listening" to 3, "w1:listening" to 1), f.answers) // "again" again was dropped while confirming
        at(8_000)
        f.say("fail"); at(10_000)
        assertEquals("w2:listening" to 1, f.answers.last())
        e.stop()
    }

    @Test fun goodWhileStoppedStartsTheNextCardRepeating() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("stop"); at(2_000)
        f.say("again"); at(3_000)
        assertEquals(listOf("w0:listening" to 1), f.answers)
        assertEquals(HfPhase.PLAYING, e.state.value.phase)
        e.stop()
    }

    @Test fun undoPlaysTheRestoredCard() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("good"); at(3_000)
        assertEquals("w1:listening", e.state.value.card?.id)
        f.say("undo"); at(6_000)
        assertEquals("w0:listening", f.plays.last().second)
        assertTrue(f.answers.isEmpty())
        assertEquals("Undone", f.spoken.last())
        e.stop()
    }

    @Test fun nothingToUndoSaysSoAndCarriesOn() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("undo"); at(1_000)
        assertEquals("Nothing to undo", f.spoken.last())
        at(3_000)
        assertEquals(2, f.plays.size) // the Korean started again
        assertEquals("w0:listening", f.plays.last().second)
        e.stop()
    }

    @Test fun idleTimeoutStopsRepeatingAndSaysSo() = runTest {
        val f = fakes(idle = 20_000); val e = f.engine()
        e.start(); runCurrent(); at(25_000)
        assertEquals(HfPhase.STOPPED, e.state.value.phase)
        assertEquals(StoppedBy.TIMEOUT, e.state.value.stoppedBy)
        assertTrue(f.spoken.last().startsWith("No command heard"))
        val n = f.plays.size
        at(60_000)
        assertEquals(n, f.plays.size)
        f.say("good"); at(62_000) // commands still work
        assertEquals(listOf("w0:listening" to 3), f.answers)
        e.stop()
    }

    @Test fun timeoutWaitsForTheSentenceToEnd() = runTest {
        run {
            val f = fakes(idle = 10_500); val e = f.engine()
            e.start(); runCurrent(); at(10_700) // Korean started at 10 s: still playing when the timer fires
            assertEquals(HfPhase.PLAYING, e.state.value.phase)
            at(11_100)
            assertEquals(HfPhase.STOPPED, e.state.value.phase)
            assertEquals(3, f.plays.size)
            e.stop()
        }
    }

    @Test fun aCommandResetsTheTimer() = runTest {
        val f = fakes(idle = 20_000); val e = f.engine()
        e.start(); runCurrent(); at(15_000)
        f.say("english"); at(16_500) // accepted at 15 s: timer restarts
        at(30_000)
        assertNotEquals(HfPhase.STOPPED, e.state.value.phase)
        at(40_000)
        assertEquals(StoppedBy.TIMEOUT, e.state.value.stoppedBy)
        e.stop()
    }

    private fun assertNotEquals(a: Any?, b: Any?) = assertFalse(a == b)

    @Test fun whatTheAppSaysItselfIsNotHeard() = runTest {
        val f = fakes(); f.cards[0] = f.cards[0].copy(prompt = f.cards[0].prompt.copy(en = "That is a good one"))
        val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("english"); runCurrent()
        assertTrue(f.muted)
        f.say("that is a good one"); f.say("good"); runCurrent() // even if the recognizer delivered it
        at(1_500)
        assertTrue(f.answers.isEmpty())
        assertFalse(f.muted)
        e.stop()
    }

    @Test fun koreanPlaybackKeepsTheRecognizerOn() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        assertFalse(f.muted)
        f.say("bla bla"); runCurrent()   // gibberish heard during Korean is no command
        assertEquals(1, f.plays.size)
        assertEquals("bla bla", e.state.value.lastHeard)
        e.stop()
    }

    @Test fun transientFocusLossPausesAndGainResumesFromTheStart() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.focusCb!!(FocusEvent.LostTransient); runCurrent()
        assertEquals(HfPhase.FOCUS_PAUSED, e.state.value.phase)
        assertTrue(f.muted)
        f.say("good"); runCurrent() // ignored while paused
        assertTrue(f.answers.isEmpty())
        at(20_000)
        assertEquals(1, f.plays.size)
        f.focusCb!!(FocusEvent.Gained); runCurrent()
        assertFalse(f.muted)
        assertEquals(2, f.plays.size)
        assertEquals(20_000L, f.plays.last().first)
        e.stop()
    }

    @Test fun permanentFocusLossKeepsListeningAndRepeatResumes() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.focusCb!!(FocusEvent.Lost); runCurrent()
        assertEquals(HfPhase.FOCUS_PAUSED, e.state.value.phase)
        assertFalse(f.muted)
        at(10_000)
        assertEquals(1, f.plays.size)
        f.say("repeat"); at(11_000)
        assertEquals(HfPhase.PLAYING, e.state.value.phase)
        assertEquals(2, f.plays.size)
        e.stop()
    }

    @Test fun focusRefusedAtStartWaitsForTheGrant() = runTest {
        val f = fakes(); f.focusGranted = false; val e = f.engine()
        e.start(); runCurrent()
        assertEquals(HfPhase.FOCUS_PAUSED, e.state.value.phase)
        assertTrue(f.plays.isEmpty())
        f.focusCb!!(FocusEvent.Gained); runCurrent()
        assertEquals(1, f.plays.size)
        e.stop()
    }

    @Test fun cardsWithoutAudioAreSkipped() = runTest {
        val f = fakes(); f.offline += "w0:listening"; val e = f.engine()
        e.start(); runCurrent(); at(1_000)
        assertEquals(listOf("w0:listening"), f.skipped)
        assertTrue(f.spoken.first().startsWith("Skipping"))
        assertEquals("w1:listening", f.plays.single().second)
        e.stop()
    }

    @Test fun allCardsOfflineEndsInDoneWithoutLooping() = runTest {
        val f = fakes(2); f.offline += listOf("w0:listening", "w1:listening"); val e = f.engine()
        e.start(); runCurrent(); at(10_000)
        assertEquals(HfPhase.DONE, e.state.value.phase)
        assertEquals(2, f.skipped.size)
        assertTrue(f.plays.isEmpty())
        assertNotNull(e.state.value.message)
        f.say("exit"); at(12_000)
        assertFalse(e.state.value.on)
    }

    @Test fun emptyQueueIsDoneAndNewCardsStartIt() = runTest {
        val f = fakes(0); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        assertEquals(HfPhase.DONE, e.state.value.phase)
        assertEquals(listOf("No more listening cards"), f.spoken)
        f.cards += listening("neu")
        e.onCardsChanged(); runCurrent()
        assertEquals(1, f.plays.size)
        e.stop()
    }

    @Test fun exitTurnsEverythingOffWithoutAnswering() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("exit"); runCurrent()
        at(2_000)
        assertFalse(e.state.value.on)
        assertEquals(HfPhase.OFF, e.state.value.phase)
        assertTrue(f.listenerStopped); assertTrue(f.focusAbandoned)
        assertTrue(f.answers.isEmpty())
        assertEquals("Listening mode off", f.spoken.last())
        val n = f.plays.size
        at(30_000)
        assertEquals(n, f.plays.size)
    }

    @Test fun stoppingMidCardCancelsEverythingAndHandsBackTheCard() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        e.stop(); runCurrent()
        assertFalse(e.state.value.on)
        assertTrue("player.cancel" in f.log && "speaker.cancel" in f.log)
        assertTrue(f.listenerStopped); assertTrue(f.focusAbandoned)
        assertTrue(f.answers.isEmpty())
        at(30_000)
        assertEquals(1, f.plays.size)
        assertEquals(3, f.cards.size)
    }

    @Test fun fatalRecognizerProblemKeepsTheKoreanLoopRunning() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.onHeard!!(Heard.Problem("The English speech pack isn't installed", true)); runCurrent()
        assertEquals("The English speech pack isn't installed", e.state.value.micProblem)
        at(11_000)
        assertEquals(3, f.plays.size)
        e.stop()
    }

    // ---------------------------------------------------------------- voice control inside the review screen: taps and voice share the card

    @Test fun tappingGoodMovesTheLoopToTheNextCard() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        f.tapAnswer(e); runCurrent()
        assertEquals("w1:listening", e.state.value.card?.id)
        assertEquals("w1:listening", f.plays.last().second)
        assertEquals(2_000L, f.plays.last().first)
        assertTrue(f.answers.isEmpty()) // the engine answered nothing: the tap did
        at(7_000)
        assertEquals("w1:listening", f.plays.last().second)
        e.stop()
    }

    @Test fun tapWhileStoppedRestartsTheLoopOnTheNewCard() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("stop"); at(2_000)
        f.tapAnswer(e); at(2_500)
        assertEquals(HfPhase.PLAYING, e.state.value.phase)
        assertEquals("w1:listening", f.plays.last().second)
        assertFalse(f.muted)
        e.stop()
    }

    @Test fun tapDuringTheSpokenConfirmationDoesNotAnswerTwice() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("good"); at(700)        // "Good" is being spoken
        f.tapAnswer(e); runCurrent()  // the user tapped Good meanwhile
        at(5_000)
        assertTrue(f.answers.isEmpty())
        assertEquals(1, f.answered.size)
        assertEquals("w1:listening", f.plays.last().second)
        assertFalse(f.muted)
        e.stop()
    }

    @Test fun aChangeNoticeForTheSameCardChangesNothing() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        e.onCardsChanged(); runCurrent()
        at(5_000)
        assertEquals(listOf(0L, 5_000L), f.plays.map { it.first })
        e.stop()
    }

    @Test fun tappingTheLastCardEndsInDone() = runTest {
        val f = fakes(1); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        f.tapAnswer(e); at(4_000)
        assertEquals(HfPhase.DONE, e.state.value.phase)
        e.stop()
    }

    @Test fun englishRevealsTheAnswerAndSpeaksIt() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("english"); runCurrent()
        assertEquals(1, f.reveals)
        assertEquals(listOf("sentence w0"), f.spoken)
        e.stop()
    }

    @Test fun tappingShowAnswerIsTheSameAsSayingEnglish() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        e.command(Command.ENGLISH); runCurrent()   // what Controller.showAnswer() does after revealing
        assertEquals(listOf("sentence w0"), f.spoken)
        assertEquals(HfPhase.ENGLISH, e.state.value.phase)
        at(6_000)
        assertTrue(f.plays.size >= 2) // the repeating goes on afterwards
        e.stop()
    }

    @Test fun goodAndAgainWorkWithoutRevealingTheAnswer() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("good"); at(2_000)
        f.say("again"); at(4_000)
        assertEquals(listOf("w0:listening" to 3, "w1:listening" to 1), f.answers)
        assertEquals(0, f.reveals)
        e.stop()
    }

    @Test fun spellingCardKeepsVoiceControlIdleAndSilent() = runTest {
        val f = Fakes(this); f.cards += spelling("sp"); f.cards += listening("w1")
        val e = f.engine()
        e.start(); runCurrent(); at(20_000)
        assertEquals(HfPhase.SPELLING, e.state.value.phase)
        assertEquals("sp", e.state.value.card?.lemma)
        assertTrue(f.plays.isEmpty())
        f.say("good"); f.say("again"); f.say("english"); f.say("repeat"); f.say("undo"); runCurrent()
        assertTrue(f.answers.isEmpty() && f.spoken.isEmpty() && f.skipped.isEmpty() && f.reveals == 0)
        assertTrue(e.state.value.on)
        // the spelling card is answered by hand: the loop starts on the listening card behind it
        f.tapAnswer(e); runCurrent()
        assertEquals("w1:listening", f.plays.last().second)
        e.stop()
    }

    @Test fun exitStillWorksOnASpellingCard() = runTest {
        val f = Fakes(this); f.cards += spelling("sp")
        val e = f.engine()
        e.start(); runCurrent()
        f.say("exit"); at(2_000)
        assertFalse(e.state.value.on)
        assertTrue(f.answers.isEmpty())
    }

    @Test fun aListeningAnswerFollowedBySpellingGoesIdle() = runTest {
        val f = Fakes(this); f.cards += listening("w0"); f.cards += spelling("sp")
        val e = f.engine()
        e.start(); runCurrent(); at(500)
        f.say("good"); at(3_000)
        assertEquals(HfPhase.SPELLING, e.state.value.phase)
        assertEquals(1, f.plays.size)
        f.tapAnswer(e); at(4_000)
        assertEquals(HfPhase.DONE, e.state.value.phase)
        e.stop()
    }

    @Test fun playingByHandPausesTheLoopThenItGoesOnAfterAPause() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        assertTrue(e.manualPlayStarted())
        at(9_000)
        assertEquals(1, f.plays.size) // nothing of its own while the user plays by hand
        e.manualPlayEnded(); at(12_000)
        assertEquals(1, f.plays.size)
        at(13_100)
        assertEquals(2, f.plays.size)
        e.stop()
    }

    @Test fun playingByHandWhileStoppedDoesNotRestartTheLoop() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("stop"); at(2_000)
        assertFalse(e.manualPlayStarted())
        e.manualPlayEnded(); at(20_000)
        assertEquals(1, f.plays.size)
        e.stop()
    }

    @Test fun anAnswerTapAfterManualPlayIgnoresTheOldWait() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(2_000)
        assertTrue(e.manualPlayStarted())
        f.tapAnswer(e); at(3_000)
        assertEquals("w1:listening", f.plays.last().second)
        e.manualPlayEnded(); at(3_100) // late notice for the old card: no second loop
        assertEquals(2, f.plays.size)
        e.stop()
    }

    @Test fun theLoopReportsItsPlaybackProgress() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(1_000)
        val first = f.shown.filter { it.first <= 1_000 }
        assertEquals(Triple(0L, true, 0f), first.first())
        assertTrue(first.any { it.second && it.third == 0.5f && it.first == 500L })
        assertEquals(Triple(1_000L, false, 1f), first.last()) // the end is reported when the sentence ends
        val mid = f.shown.size
        at(4_900)
        assertEquals(mid, f.shown.size) // nothing in the pause
        at(5_500)
        assertEquals(Triple(5_000L, true, 0f), f.shown[mid]) // the next play starts from the beginning
        e.stop()
    }

    @Test fun aCommandCutsTheReportedPlaybackOff() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(400)
        f.say("stop"); runCurrent()
        assertEquals(Triple(400L, false, 0f), f.shown.last())
        e.stop()
    }

    @Test fun aTapStepsInWithoutTheLoopReportingAnything() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(400)
        val n = f.shown.size
        assertTrue(e.manualPlayStarted()) // the Controller shows the tap's own playback; the loop reports nothing more
        at(3_000)
        assertEquals(n, f.shown.size)
        e.stop()
    }

    @Test fun theReplayComesOnePauseAfterTheLastPlaybackEndedWhetherLoopOrTap() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent()
        at(2_000)                                   // loop played 0..1000, pause until 5000
        assertTrue(e.manualPlayStarted())           // tap at 2000, sound lasts 1500 ms
        at(3_500); e.manualPlayEnded()
        at(7_499); assertEquals(1, f.plays.size)
        at(7_500); assertEquals(listOf(0L, 7_500L), f.plays.map { it.first }) // 3500 + 4000
        at(8_500)                                    // loop's own playback ended at 8500
        at(12_499); assertEquals(2, f.plays.size)
        at(12_500); assertEquals(listOf(0L, 7_500L, 12_500L), f.plays.map { it.first }) // 8500 + 4000
        e.stop()
    }

    @Test fun aTapDuringThePauseResetsTheTimerAndASecondTapDuringATapResetsAgain() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent()
        at(4_000)                                   // 3 s into the pause
        assertTrue(e.manualPlayStarted())
        at(4_500)
        assertTrue(e.manualPlayStarted())           // tapped again while the first tap still plays
        at(6_000); e.manualPlayEnded()              // the second playback ends
        at(9_999); assertEquals(1, f.plays.size)    // the old 5000 ms replay never happens
        at(10_000); assertEquals(listOf(0L, 10_000L), f.plays.map { it.first })
        e.stop()
    }

    @Test fun aTapAfterStopPlaysOnceAndDoesNotRestartTheLoop() = runTest {
        val f = fakes(); val e = f.engine()
        e.start(); runCurrent(); at(100)
        f.say("stop"); at(2_000)
        assertFalse(e.manualPlayStarted())          // the loop stays stopped; the tap's sound is just played
        e.manualPlayEnded(); at(30_000)
        assertEquals(1, f.plays.size)
        assertEquals(HfPhase.STOPPED, e.state.value.phase)
        e.stop()
    }

    @Test fun settingsClampAndConvert() {
        assertEquals(HfSettings(4_000, 180_000), HfSettings.fromUser(4.0, 3.0))
        assertEquals(HfSettings(1_000, 60_000), HfSettings.fromUser(0.0, 0.0))
        assertEquals(HfSettings(30_000, 3_600_000), HfSettings.fromUser(99.0, 999.0))
    }
}
