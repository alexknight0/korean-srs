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
}

class KeepIfSameTest {
    private val now = 1_000_000L
    private fun sess(vararg c: io.github.alexknight0.koreansrs.model.Card) = Session(SessionState(queue = c.toList()))

    @Test
    fun sameIdAndRepsIsTheSameShownCard() {
        val s = sess(listening("가"))
        val shown = s.nextCard(now)
        assertTrue(s.isSameShown(shown, s.nextCard(now)))
    }

    @Test
    fun differentCardOrRepsIsNotSame() {
        val s = sess(listening("가"), listening("나"))
        val a = s.nextCard(now)!!
        assertFalse(s.isSameShown(a, s.state.queue[1]))
        assertFalse(s.isSameShown(a, a.copy(reps = a.reps + 1)))
        assertFalse(s.isSameShown(null, a))
        assertFalse(s.isSameShown(a, null))
    }

    @Test
    fun refillWithAnotherSentenceKeepsTheShownOne() {
        val shown = listening("가", sid = "old")
        val s = sess(listening("가", sid = "new"), listening("나"))
        assertTrue(s.isSameShown(shown, s.nextCard(now)))
        s.pin(shown)
        assertEquals("old", s.nextCard(now)!!.prompt.sentenceId)
        assertEquals(2, s.state.queue.size)
        assertEquals("나:listening", s.state.queue[1].id)
    }

    @Test
    fun answeredCardComingBackImmediatelyIsNotAutomaticallySame() {
        // rate()/undo() call showCurrent() without keepIfSame, so the controller always rebuilds; the decision itself
        // only treats equal reps as the same card, and a learning step bumps reps when a preview exists.
        val c = listening("가")
        val s = sess(c)
        s.answer(c, 1, now)
        assertFalse(s.isSameShown(c, s.nextCard(now)))
    }
}
