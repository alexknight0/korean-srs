package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Seg
import io.github.alexknight0.koreansrs.ui.SplitEdit
import io.github.alexknight0.koreansrs.ui.chunksOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SplitEditTest {
    // "저는 발밑에 있어요." chunks: 저는 [0,2) 발밑에 [3,6) 있어요 [7,10) (the full stop is stripped)
    private val ko = "저는 발밑에 있어요."

    @Test
    fun chunksAreSpaceDelimitedWithEdgePunctuationStripped() {
        assertEquals(listOf("저는", "발밑에", "있어요"), chunksOf(ko).map { it.core })
        assertEquals(listOf(0 to 2, 3 to 6, 7 to 10), chunksOf(ko).map { it.start to it.end })
        assertEquals(listOf("가나"), chunksOf("“가나!”").map { it.core })
    }

    private fun edit(vararg segs: Seg) = SplitEdit(chunksOf(ko)[1], segs.toList())

    @Test
    fun startsAsKiwisSplit() {
        val e = edit(Seg(3, 4, "발"), Seg(4, 6, "밑"))
        assertEquals(listOf("발", "밑"), e.runs().map { it.lemma })
        assertFalse(e.dirty)
        assertTrue(e.untouched)
        assertEquals(listOf(Seg(3, 4, "발"), Seg(4, 6, "밑")), e.toSegs())
    }

    @Test
    fun joiningTwoWordsMakesOneWithBothLemmasPutTogether() {
        val e = edit(Seg(3, 4, "발"), Seg(4, 6, "밑"))
        e.toggle(0) // 발 | 밑에 -> 발밑에
        val runs = e.runs()
        assertEquals(1, runs.size)
        assertEquals("발밑", runs[0].lemma) // 발 + 밑 -> 발밑
        assertTrue(runs[0].edited)
        assertEquals(listOf(Seg(3, 6, "발밑")), e.toSegs())
        assertNull(e.problem())
    }

    @Test
    fun anUnchangedRunKeepsItsLemmaAndAJoinedRunCanBeRenamed() {
        val e = edit(Seg(3, 4, "발"), Seg(4, 6, "밑"))
        e.toggle(0)
        e.setLemma(e.runs()[0], "발밑바닥")
        assertEquals("발밑바닥", e.toSegs().single().lemma)
        assertTrue(e.dirty)
        e.reset()
        assertEquals(listOf("발", "밑"), e.runs().map { it.lemma })
        assertFalse(e.dirty)
    }

    @Test
    fun splittingAWordGivesTheCutPartsTheirOwnText() {
        // 밑에 is one word (밑) with its particle; cut 밑 | 에
        val e = edit(Seg(3, 4, "발"), Seg(4, 6, "밑"))
        e.toggle(1)
        assertEquals(listOf("발", "밑", "에"), e.runs().map { it.lemma })
        assertEquals(listOf(Seg(3, 4, "발"), Seg(4, 5, "밑"), Seg(5, 6, "에")), e.toSegs())
        e.setLemma(e.runs()[2], "") // 에 is no word
        assertEquals(listOf(Seg(3, 4, "발"), Seg(4, 5, "밑")), e.toSegs())
    }

    @Test
    fun charactersOfNoWordMakeNoWordAndAnEmptyChunkCannotBeSaved() {
        val e = edit()
        assertEquals(3, e.runs().size)
        assertTrue(e.runs().all { it.lemma.isBlank() })
        assertEquals("Keep at least one word.", e.problem())
        e.toggle(0)
        assertEquals("", e.runs()[0].lemma) // joined, still no word until one is typed
        e.setLemma(e.runs()[0], "발밑")
        assertNull(e.problem())
        assertEquals(listOf(Seg(3, 5, "발밑")), e.toSegs())
    }

    @Test
    fun segsAreClampedToTheChunkAndBadLemmasRefused() {
        // a seg that reaches over the full stop of the last chunk
        val e = SplitEdit(chunksOf(ko)[2], listOf(Seg(7, 11, "있다")))
        assertEquals(listOf(Seg(7, 10, "있다")), e.toSegs())
        e.toggle(0)
        e.setLemma(e.runs()[0], "a b")
        assertEquals("A word is 1 to 40 characters without spaces.", e.problem())
    }
}
