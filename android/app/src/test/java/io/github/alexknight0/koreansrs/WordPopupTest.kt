package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.Seg
import io.github.alexknight0.koreansrs.model.StateResult
import io.github.alexknight0.koreansrs.model.WordInfo
import io.github.alexknight0.koreansrs.model.segAt
import io.github.alexknight0.koreansrs.session.HistoryItem
import io.github.alexknight0.koreansrs.session.Session
import io.github.alexknight0.koreansrs.session.SessionState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WordPopupTest {
    // Real production card (FEAT-001 findings).
    private val promptJson = """{"sentenceId":"s1","ko":"나무에 핀 꽃 가시를 조심하세요.","en":"Be careful of thorns.","lemma":"가시","word":"thorn",
      "segs":[[0,3,"나무"],[4,5,"피다"],[6,7,"꽃"],[8,11,"가시"],[12,17,"조심하다"]],
      "words":{"나무":{"en":"tree","hanja":[],"state":"known"},
               "가시":{"en":"needle; visibility","hanja":[{"sp":"可視","ch":[["可","가","can"],["視","시","see"]]}],"state":"learning"}}}"""

    @Test
    fun decodesSegsAndWords() {
        val p = MalmunJson.decodeFromString<Prompt>(promptJson)
        assertEquals(Seg(0, 3, "나무"), p.segs[0])
        assertEquals(5, p.segs.size)
        assertEquals("learning", p.words["가시"]?.state)
        assertEquals("可視", p.words["가시"]?.hanja?.single()?.sp)
        assertEquals(listOf("可", "가", "can"), p.words["가시"]?.hanja?.single()?.ch?.first())
        // round trip keeps the [a,b,lemma] wire shape
        assertEquals(p, MalmunJson.decodeFromString<Prompt>(MalmunJson.encodeToString(Prompt.serializer(), p)))
    }

    @Test
    fun decodesTheListOfMeanings() {
        val p = MalmunJson.decodeFromString<Prompt>("""{"sentenceId":"s","ko":"가시","en":"x","segs":[[0,2,"가시"]],
          "words":{"가시":{"en":"needle","hanja":[],"meanings":[{"g":"needle","p":"n.","d":["A sharp point."],"h":""},{"g":"visibility","p":"n.","h":"可視"}],"state":"learning"}}}""")
        val ms = p.words["가시"]!!.meanings
        assertEquals(2, ms.size)
        assertEquals("needle", ms[0].g)
        assertEquals(listOf("A sharp point."), ms[0].d)
        assertEquals("可視", ms[1].h)
        assertTrue(ms[1].d.isEmpty())
        // an older sentence has no list: the short gloss is used
        assertTrue(MalmunJson.decodeFromString<Prompt>(promptJson).words["나무"]!!.meanings.isEmpty())
    }

    @Test
    fun oldPromptsWithoutSegsStillDecode() {
        val p = MalmunJson.decodeFromString<Prompt>("""{"sentenceId":"s","ko":"문장","en":"x"}""")
        assertTrue(p.segs.isEmpty())
        assertTrue(p.words.isEmpty())
    }

    @Test
    fun particleMapsToItsWord() {
        val segs = MalmunJson.decodeFromString<Prompt>(promptJson).segs
        assertEquals("나무", segAt(segs, 0)?.lemma)
        assertEquals("나무", segAt(segs, 2)?.lemma) // the particle 에
        assertNull(segAt(segs, 3)) // the space
        assertEquals("가시", segAt(segs, 10)?.lemma)
        assertNull(segAt(segs, 17))
    }

    @Test
    fun stateResultDecodesWithAndWithoutDelay() {
        val a = MalmunJson.decodeFromString<StateResult>("""{"lemma":"달","status":"learning","applied":true,"state":"learning","delay":{"required_days":120,"previous":60,"delayed":true}}""")
        assertEquals(120, a.delay?.requiredDays)
        assertEquals(60, a.delay?.previous)
        val b = MalmunJson.decodeFromString<StateResult>("""{"lemma":"달","status":"known","applied":true,"state":"known","delay":null}""")
        assertNull(b.delay)
        val c = MalmunJson.decodeFromString<StateResult>("""{"lemma":"달","status":"known","applied":false,"dry":true,"state":"unknown","delay":null}""")
        assertEquals(false, c.applied)
    }

    @Test
    fun stateUpdateReachesEverySavedCard() {
        fun card(id: String) = listening(id).let { it.copy(prompt = it.prompt.copy(words = mapOf("가시" to WordInfo("thorn", state = "unknown"), "꽃" to WordInfo("flower", state = "known")))) }
        val s = Session(SessionState(queue = listOf(card("a")), history = listOf(HistoryItem("e1", card("b")))))
        s.setWordState("가시", "learning")
        assertEquals("learning", s.state.queue[0].prompt.words["가시"]?.state)
        assertEquals("learning", s.state.history[0].card.prompt.words["가시"]?.state)
        assertEquals("known", s.state.queue[0].prompt.words["꽃"]?.state)
        // a card without that word is unchanged
        val plain: Card = listening("c")
        assertEquals(plain, Session.withWordState(plain, "가시", "learning"))
    }

    @Test
    fun aWordChangeIsShownAtOnceAndQueuedOncePerWord() {
        val card = listening("a").let { it.copy(prompt = it.prompt.copy(words = mapOf("가시" to WordInfo("thorn", state = "unknown")))) }
        val s = Session(SessionState(queue = listOf(card)))
        s.queueWordState("가시", "learning")
        assertEquals("learning", s.state.queue[0].prompt.words["가시"]?.state, "shown at once, before any answer from the server")
        s.queueWordState("가시", "known")
        assertEquals(listOf(io.github.alexknight0.koreansrs.model.Op("state", lemma = "가시", status = "known")), s.state.ops.map { it.copy(at = null) }, "one pending change per word, the newest")
        assertTrue(s.hasPendingState("가시"))
        s.dropOp(s.nextOp()!!)
        assertEquals(false, s.hasPendingState("가시"))
    }
}
