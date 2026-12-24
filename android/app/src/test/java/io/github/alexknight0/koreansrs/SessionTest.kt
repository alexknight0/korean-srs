package io.github.alexknight0.koreansrs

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
    fun answerCarriesTheTapAndMarksAndUndoKeepsThemForRedo() {
        val card = listening("가").let { it.copy(prompt = it.prompt.copy(words = mapOf("가" to io.github.alexknight0.koreansrs.model.WordInfo(state = "learning"), "책" to io.github.alexknight0.koreansrs.model.WordInfo(state = "known"), "별" to io.github.alexknight0.koreansrs.model.WordInfo(state = "known")))) }
        val s = session(card)
        s.queueWordState("별", "learning", at = 5) // queued from an earlier card
        val marks = s.marksFor(card, mapOf("책" to "unknown", "달" to "known"))
        assertEquals(listOf(io.github.alexknight0.koreansrs.model.WordMark("책", "unknown", true), io.github.alexknight0.koreansrs.model.WordMark("별", "learning", false)), marks) // 달 is not in the sentence
        val tap = io.github.alexknight0.koreansrs.model.BlameTap("word", "책")
        val ev = s.answer(card, 1, now, sentenceId = "s-가", blame = tap, marks = marks)
        assertEquals(tap, ev.blame); assertEquals(marks, ev.marks)
        assertNull(s.answer(listening("나"), 3, now, sentenceId = "s-나").marks) // no marks: not sent
        s.undo(now) // takes back the Good; the Again keeps its tap and marks in the history (for Redo)
        assertEquals(1, s.state.history.size)
        assertEquals(tap, s.state.history.single().blame); assertEquals(marks, s.state.history.single().marks)
    }

    @Test
    fun hardPreviewIsUsedWhenAnotherWordOrSpeedTookTheBlame() {
        val now0 = now
        fun dueFor(blame: io.github.alexknight0.koreansrs.model.BlameTap?, marks: List<io.github.alexknight0.koreansrs.model.WordMark> = emptyList()): Long {
            val card = listening("가").copy(preview = io.github.alexknight0.koreansrs.model.Preview(
                again = io.github.alexknight0.koreansrs.model.Step(now0 + 60_000, 1), hard = io.github.alexknight0.koreansrs.model.Step(now0 + 600_000, 1)))
            val s = session(card)
            s.answer(card, 1, now0, sentenceId = "s-가", blame = blame, marks = marks)
            return s.state.queue.single().localDue!!
        }
        assertEquals(now0 + 600_000, dueFor(io.github.alexknight0.koreansrs.model.BlameTap("word", "책")))
        assertEquals(now0 + 600_000, dueFor(io.github.alexknight0.koreansrs.model.BlameTap("speed")))
        assertEquals(now0 + 600_000, dueFor(null, listOf(io.github.alexknight0.koreansrs.model.WordMark("책", "learning", true))))
        assertEquals(now0 + 60_000, dueFor(io.github.alexknight0.koreansrs.model.BlameTap("target")))
        assertEquals(now0 + 60_000, dueFor(null))
    }
}
