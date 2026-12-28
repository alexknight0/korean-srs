package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Batch
import io.github.alexknight0.koreansrs.model.Preview
import io.github.alexknight0.koreansrs.model.Step
import io.github.alexknight0.koreansrs.session.Session
import io.github.alexknight0.koreansrs.session.SessionState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SessionTest {
    private val now = 1_000_000L
    private var n = 0
    private fun session(vararg cards: io.github.alexknight0.koreansrs.model.Card) =
        Session(SessionState(queue = cards.toList()), newId = { "e${++n}" })

    @Test
    fun againComesBackAfterTheLearningStep() {
        val s = session(spelling("가"), spelling("나"))
        val a = s.nextCard(now)!!
        assertEquals("가:spelling", a.id)
        s.answer(a, 1, now, typed = "x")
        // 나 is ready now; 가 waits for its step
        assertEquals("나:spelling", s.nextCard(now)!!.id)
        val back = s.state.queue.first { it.lemma == "가" }
        assertEquals(now + 60_000, back.localDue)
        assertEquals(1, back.state)
        assertFalse(back.isNew)
        assertNull(back.preview, "the next step's preview is unknown until the server answers")
        s.answer(s.nextCard(now)!!, 3, now)
        // only 가 is left, still waiting: learn-ahead shows it anyway
        assertEquals("가:spelling", s.nextCard(now)!!.id)
        // once its time has come it is simply ready
        assertEquals("가:spelling", s.nextCard(now + 60_000)!!.id)
    }

    @Test
    fun goodDropsTheCardAndRecordsTheEvent() {
        val s = session(spelling("가"), spelling("나"))
        val ev = s.answer(s.nextCard(now)!!, 3, now, typed = "가")
        assertEquals(listOf("나:spelling"), s.state.queue.map { it.id })
        assertEquals("e1", ev.id)
        assertEquals(3, ev.rating)
        assertEquals("가", ev.typed)
        assertEquals(listOf(ev), s.state.events)
        assertEquals(1, s.pendingCount)
    }

    @Test
    fun learningStepsBeyondTwentyMinutesLeaveTheQueue() {
        val far = spelling("가").copy(preview = Preview(good = Step(now + 3_600_000, 1, 1.0), again = Step(now + 25 * 60_000, 3, 1.0)))
        val s = session(far)
        s.answer(far, 1, now)
        assertTrue(s.state.queue.isEmpty())
    }

    @Test
    fun againWithoutPreviewRetriesInAMinute() {
        val c = spelling("가").copy(preview = null)
        val s = session(c)
        s.answer(c, 1, now)
        assertEquals(now + 60_000, s.state.queue.single().localDue)
        val g = session(c)
        g.answer(c, 3, now)
        assertTrue(g.state.queue.isEmpty())
    }

    @Test
    fun multiStepUndoRestoresOrder() {
        val a = spelling("가"); val b = spelling("나"); val c = spelling("다")
        val s = session(a, b, c)
        val e1 = s.answer(s.nextCard(now)!!, 3, now) // 가
        val e2 = s.answer(s.nextCard(now)!!, 1, now) // 나 (Again: waits)
        assertEquals(listOf("다:spelling", "나:spelling"), s.state.queue.map { it.id })
        val u2 = s.undo(now + 1)!!
        assertEquals("undo", u2.kind); assertEquals(e2.id, u2.undoes); assertEquals("나:spelling", u2.cardId)
        assertEquals(listOf("나:spelling", "다:spelling"), s.state.queue.map { it.id })
        assertNull(s.state.queue.first().localDue)
        s.undo(now + 2)
        assertEquals(listOf("가:spelling", "나:spelling", "다:spelling"), s.state.queue.map { it.id })
        assertFalse(s.canUndo)
        assertNull(s.undo(now + 3))
        // two answers + two undos, all queued in order
        assertEquals(listOf(e1.id, e2.id, u2.id), s.state.events.take(3).map { it.id })
        assertEquals(4, s.state.events.size)
        // the restored card is the card as it was before the answer
        assertEquals(a, s.state.queue.first())
    }

    @Test
    fun badSentenceAndWordActionsLeaveTheQueueAndAreQueued() {
        val s = session(listening("가"), spelling("가"), spelling("나"))
        s.badSentence(s.state.queue[0])
        assertEquals(listOf("가:spelling", "나:spelling"), s.state.queue.map { it.id })
        assertEquals("bad", s.state.ops.single().type)
        assertEquals("s-가", s.state.ops.single().sentenceId)
        s.wordAction("가", "known") // both cards of the lemma leave
        assertEquals(listOf("나:spelling"), s.state.queue.map { it.id })
        assertEquals(listOf("bad", "known"), s.state.ops.map { it.type })
        assertEquals(2, s.pendingCount)
    }

    @Test
    fun countsSplitNewLearningReview() {
        val s = session(spelling("가"), spelling("나", isNew = false), spelling("다", isNew = false).copy(state = 1))
        val c = s.counts()
        assertEquals(Triple(1, 1, 1), Triple(c.new, c.learning, c.review))
        assertNotNull(s.nextCard(now))
    }

    @Test
    fun modeShowsOnlyThatKindOfCard() {
        val s = session(spelling("가"), listening("나"), spelling("다"))
        assertEquals("가:spelling", s.nextCard(now)!!.id) // all: queue order
        s.mode = "listening"
        assertEquals("나:listening", s.nextCard(now)!!.id)
        assertEquals(1, s.counts().new + s.counts().learning + s.counts().review)
        s.mode = "spelling"
        assertEquals("가:spelling", s.nextCard(now)!!.id)
        assertEquals(2, s.counts().new + s.counts().learning + s.counts().review)
        s.answer(s.nextCard(now)!!, 3, now)
        s.answer(s.nextCard(now)!!, 3, now)
        assertNull(s.nextCard(now), "no spelling card left, the listening card is not offered")
        s.mode = "all"
        assertEquals("나:listening", s.nextCard(now)!!.id)
    }

    @Test
    fun aListeningCardThatComesBackPlaysTheNextSentence() {
        val base = listening("가", sid = "s1")
        val alt = { id: String -> base.prompt.copy(sentenceId = id, audioUrl = "/audio/$id", ko = "문장 $id") }
        val card = base.copy(prompt = base.prompt.copy(alts = listOf(alt("s2"), alt("s3"))))
        val s = session(card)
        val heard = mutableListOf<String?>()
        var t = now
        repeat(4) {
            val c = s.nextCard(t + 120_000)!!
            heard += c.prompt.sentenceId
            s.answer(c, 1, t, sentenceId = c.prompt.sentenceId)
            t += 120_000
        }
        assertEquals(listOf<String?>("s1", "s2", "s3", "s1"), heard.toList(), "every return plays another sentence; then they start over")
        assertEquals(2, s.state.queue.single().prompt.alts.size)
    }

    @Test
    fun answerTimeIsOnTheEventAndSurvivesUndoAndRedo() {
        val s = session(spelling("가"), spelling("나"))
        val ev = s.answer(s.nextCard(now)!!, 3, now, typed = "가", ms = 4200)
        assertEquals(4200L, ev.ms)
        assertEquals(4200L, s.state.history.last().ms)
        val undone = s.undo(now)!!
        assertNull(undone.ms, "an undo event has no answer time")
        // Redo answers again with the history item's original time.
        val h = s.lastUndone!!
        val again = s.answer(s.state.queue.first { it.id == h.card.id }, 3, now, typed = h.typed, ms = h.ms)
        assertEquals(4200L, again.ms)
        assertNull(s.answer(s.nextCard(now)!!, 3, now).ms, "no time given, none sent")
    }

    @Test
    fun forgetWordDropsCardsHistoryAnswersAndChangesOfTheWordAndItsMeaningsOnly() {
        val s = session(spelling("사과"), spelling("사과#kr1.1"), listening("사과"), spelling("사과나무"), spelling("배"))
        val answered = s.nextCard(now)!!
        s.answer(answered, 3, now)
        s.queueWordState("사과", "learning", at = 5)
        s.queueWordState("사과나무", "known", at = 6)
        s.wordAction("사과#kr1.1", "suspend")
        s.forgetWord("사과")
        assertEquals(listOf("사과나무:spelling", "배:spelling"), s.state.queue.map { it.id })
        assertTrue(s.state.history.isEmpty() && s.state.events.isEmpty())
        assertEquals(listOf("사과나무"), s.state.ops.map { it.lemma })
        // a variant key removes only itself
        val t = session(spelling("사과"), spelling("사과#kr1.1"))
        t.forgetWord("사과#kr1.1")
        assertEquals(listOf("사과:spelling"), t.state.queue.map { it.id })
    }

    @Test
    fun aQueuedWordChangeCarriesTheTimeOfTheChange() {
        val s = session(spelling("가"))
        s.queueWordState("가", "known", at = 1234)
        assertEquals(1234L, s.state.ops.single().at)
        // a state file saved before `at` existed still loads
        val old = io.github.alexknight0.koreansrs.model.MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.Op>("""{"type":"state","lemma":"가","status":"known"}""")
        assertNull(old.at)
    }

    @Test
    fun cardPlayingOnOpenStaysWhenTheFreshQueueStillHasItDue() {
        val shown = listening("나").let { it.copy(prompt = it.prompt.copy(sentenceId = "s-other")) }
        val s = session(listening("가"), listening("나"))
        assertEquals(true, s.keepOnScreen(shown, now))
        val front = s.nextCard(now)!!
        assertEquals("나:listening", front.id)
        assertEquals("s-other", front.prompt.sentenceId) // the sentence that was playing
        assertEquals(2, s.state.queue.size)
    }

    @Test
    fun cardPlayingOnOpenIsReplacedWhenAnsweredElsewhereGoneOrNotDue() {
        val shown = listening("나")
        assertEquals(false, session(listening("가")).keepOnScreen(shown, now)) // not in the fresh queue
        assertEquals(false, session(listening("가"), listening("나").copy(reps = shown.reps + 1)).keepOnScreen(shown, now)) // answered elsewhere
        assertEquals(false, session(listening("가"), listening("나").copy(localDue = now + 60_000)).keepOnScreen(shown, now)) // not due yet
        val s = session(listening("가"), listening("나"))
        s.keepOnScreen(listening("가"), now)
        assertEquals("가:listening", s.nextCard(now)!!.id)
    }

    @Test
    fun deferToBackMovesTheCardWithoutAnEvent() {
        val s = session(listening("가"), listening("나"), listening("다"))
        val a = s.nextCard(now)!!
        s.deferToBack(a)
        assertEquals("나:listening", s.nextCard(now)!!.id)
        assertEquals(listOf("나:listening", "다:listening", "가:listening"), s.state.queue.map { it.id })
        assertTrue(s.state.events.isEmpty())
        assertTrue(s.state.history.isEmpty())
    }

    @Test
    fun aBatchLearningCardNotDueYetWaitsForItsTime() {
        val waiting = spelling("가", isNew = false).copy(state = 1, due = 9_000_000L + 600_000)
        val ready = spelling("나", isNew = false)
        val s = Session()
        // the phone clock (now) is 7 minutes behind the server's (b.now): only the wait counts
        s.replaceBatch(Batch(now = 9_000_000L, cards = listOf(waiting, ready)), now = 1_000_000L)
        assertEquals(1_600_000L, s.state.queue[0].localDue)
        assertNull(s.state.queue[1].localDue)
        assertEquals("나:spelling", s.nextCard(1_000_000L)!!.id)
        s.answer(s.nextCard(1_000_000L)!!, 3, 1_000_000L)
        assertEquals("가:spelling", s.nextCard(1_000_000L)!!.id, "learn-ahead shows it when nothing else is left")
        assertEquals(1_600_000L, s.nextCard(1_000_000L)!!.localDue)
        // a learning card already due, and a review card, have no wait
        s.replaceBatch(Batch(now = 9_000_000L, cards = listOf(waiting.copy(due = 8_999_000L), ready.copy(state = 2, due = 9_500_000L))), now = 1_000_000L)
        assertTrue(s.state.queue.all { it.localDue == null })
    }

    @Test
    fun theRequeueWaitIsTheStepFromNowNotTheTimeBakedIntoTheBatch() {
        // the batch was built 5 minutes ago: its preview's due is 1 minute after that, but the step is still "in 60 s"
        val c = spelling("가", now = now, againMs = 60_000).let {
            it.copy(preview = it.preview!!.copy(again = it.preview!!.again!!.copy(inMs = 60_000)))
        }
        val s = Session(SessionState(meta = io.github.alexknight0.koreansrs.model.BatchMeta(now, "d", io.github.alexknight0.koreansrs.model.Settings(), io.github.alexknight0.koreansrs.model.Counts()), queue = listOf(c)))
        s.answer(c, 1, now + 300_000)
        assertEquals(now + 360_000, s.state.queue.single().localDue)
    }

    @Test
    fun typedTextIsCappedAtWhatTheServerAccepts() {
        val s = session(spelling("가"))
        val ev = s.answer(s.nextCard(now)!!, 3, now, typed = "x".repeat(500))
        assertEquals(200, ev.typed!!.length)
    }

    @Test
    fun dropOpRemovesThatOpNotTheFirst() {
        val s = Session()
        s.queueWordState("가", "known", at = 1)
        val first = s.nextOp()!!
        s.queueWordState("가", "learning", at = 2)
        s.dropOp(first)
        assertEquals("learning", s.nextOp()!!.status)
    }

    // ---- "No spelling for this word"
    @Test
    fun spellingOffRemovesOnlyThatCardAndQueuesTheOp() {
        val s = session(spelling("가"), listening("가"), spelling("나"))
        s.spellingOff(s.state.queue.first())
        assertEquals(listOf("가:listening", "나:spelling"), s.state.queue.map { it.id })
        assertEquals(listOf(io.github.alexknight0.koreansrs.model.Op("spelling_off", lemma = "가")), s.state.ops)
        assertTrue(s.canUndo)
        assertTrue(s.state.history.isEmpty(), "it is not an answer")
    }

    @Test
    fun undoRightAfterSpellingOffPutsTheCardBackAndDropsTheUnsentOp() {
        val s = session(spelling("가"), spelling("나"))
        val c = s.nextCard(now)!!
        s.spellingOff(c)
        assertEquals(c, s.undoSpellingOff())
        assertEquals(listOf("가:spelling", "나:spelling"), s.state.queue.map { it.id })
        assertTrue(s.state.ops.isEmpty(), "never sent: both ops vanish")
        assertFalse(s.canUndo)
    }

    @Test
    fun undoAfterTheOffWasSentQueuesSpellingOn() {
        val s = session(spelling("가"), spelling("나"))
        val c = s.nextCard(now)!!
        s.spellingOff(c)
        s.dropOp(s.nextOp()!!) // sent
        s.undoSpellingOff()
        assertEquals(listOf(io.github.alexknight0.koreansrs.model.Op("spelling_on", lemma = "가")), s.state.ops)
        assertEquals("가:spelling", s.nextCard(now)!!.id)
    }

    @Test
    fun anAnswerOrAnotherActionEndsTheSpellingUndo() {
        val s = session(spelling("가"), spelling("나"), spelling("다"), spelling("라"))
        s.spellingOff(s.nextCard(now)!!)
        s.answer(s.nextCard(now)!!, 3, now)
        assertNull(s.lastSpellingOff)
        assertNull(s.undoSpellingOff(), "Undo now takes back the answer")
        assertTrue(s.canUndo)
        s.undo(now)
        s.spellingOff(s.nextCard(now)!!)
        s.wordAction("다", "suspend")
        assertNull(s.lastSpellingOff)
        s.spellingOff(s.nextCard(now)!!)
        s.clearSpellingUndo() // (a reveal / hide)
        assertNull(s.undoSpellingOff())
    }

    @Test
    fun spellingOpsAreSentAndRefusedOnesDropped() = kotlinx.coroutines.runBlocking {
        val api = FakeApi()
        val s = session(spelling("가"), spelling("나"))
        s.spellingOff(s.nextCard(now)!!)
        s.undoSpellingOff()
        s.spellingOff(s.nextCard(now)!!)
        s.dropOp(s.nextOp()!!) // pretend the first was already sent
        s.undoSpellingOff()
        val engine = io.github.alexknight0.koreansrs.session.SyncEngine(s, api)
        assertTrue(engine.flush().ok)
        assertEquals(listOf("spelling_on:가"), api.ops)
        s.spellingOff(s.nextCard(now)!!)
        api.notFoundOps = true
        assertTrue(engine.flush().ok)
        assertTrue(s.state.ops.isEmpty(), "a word the server does not know is dropped")
    }

    @Test
    fun refreshedWordDataReplacesSegsOfTheSentenceInQueueAndAlts() {
        val alt = io.github.alexknight0.koreansrs.model.Prompt(sentenceId = "s2", ko = "발밑에", segs = listOf(io.github.alexknight0.koreansrs.model.Seg(0, 1, "발")))
        val c = listening("가").let { it.copy(prompt = it.prompt.copy(alts = listOf(alt))) }
        val s = session(c)
        val fixed = io.github.alexknight0.koreansrs.model.SentenceWords(listOf(io.github.alexknight0.koreansrs.model.Seg(0, 2, "발밑")), mapOf("발밑" to io.github.alexknight0.koreansrs.model.WordInfo(en = "ground")))
        assertEquals(listOf("s2"), s.sentenceIdsWith(listOf("발밑")))
        s.refreshWords(mapOf("s2" to fixed))
        val a = s.state.queue.single().prompt.alts.single()
        assertEquals(listOf("발밑"), a.segs.map { it.lemma })
        assertEquals(setOf("발밑"), a.words.keys)
    }
}
