package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Batch
import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.Seg
import io.github.alexknight0.koreansrs.model.SentenceWords
import io.github.alexknight0.koreansrs.model.SentenceWordsResponse
import io.github.alexknight0.koreansrs.model.WordInfo
import io.github.alexknight0.koreansrs.model.altIdsLackingWords
import io.github.alexknight0.koreansrs.model.nextSentence
import io.github.alexknight0.koreansrs.model.withAltWords
import io.github.alexknight0.koreansrs.session.Session
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The batch gives only the first sentence of a listening card its word data; the alts get it later (POST /sentences/words). */
class AltWordsTest {
    private fun alt(id: String) = Prompt(sentenceId = id, audioUrl = "/audio/$id", ko = id, en = id)
    private val first = Prompt(sentenceId = "s1", ko = "s1", segs = listOf(Seg(0, 2, "x")), words = mapOf("x" to WordInfo(en = "ex", state = "known")))
    private val card = listening("가").let { it.copy(prompt = first.copy(alts = listOf(alt("s2"), alt("s3")))) }
    private val found = mapOf("s2" to SentenceWords(listOf(Seg(0, 1, "y")), mapOf("y" to WordInfo(en = "why", state = "learning"))))

    @Test
    fun decodesTheResponse() {
        val r = MalmunJson.decodeFromString<SentenceWordsResponse>("""{"sentences":{"s2":{"segs":[[0,1,"y"]],"words":{"y":{"en":"why","hanja":[],"state":"learning"}}}}}""")
        assertEquals(found, r.sentences)
    }

    @Test
    fun fillsOnlyAltsThatLackWordsAndKeepsTheFirstSentence() {
        assertEquals(listOf("s2", "s3"), listOf(card, spelling("나")).altIdsLackingWords())
        val c = card.withAltWords(found)
        assertEquals(first.segs, c.prompt.segs)
        assertEquals("why", c.prompt.alts[0].words["y"]?.en)
        assertTrue(c.prompt.alts[1].segs.isEmpty(), "no data for s3: left as it was")
        assertEquals(listOf("s3"), listOf(c).altIdsLackingWords())
        // a returning card plays the filled sentence with its popup data
        assertEquals("y", c.nextSentence().prompt.segs.single().lemma)
    }

    @Test
    fun sessionFillsQueueAndHistoryAndPendingWordChangesWin() {
        val s = Session(newId = { "e" })
        s.replaceBatch(Batch(now = 1_000_000L, cards = listOf(card)))
        s.queueWordState("y", "known") // tapped before the data arrived
        s.fillAltWords(found)
        assertEquals("known", s.state.queue.single().prompt.alts[0].words["y"]?.state)
        assertEquals("known", s.state.queue.single().prompt.words["x"]?.state)
    }
}
