package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Seg
import io.github.alexknight0.koreansrs.ui.HitBox
import io.github.alexknight0.koreansrs.ui.WordJoined
import io.github.alexknight0.koreansrs.ui.nearestWord
import io.github.alexknight0.koreansrs.ui.validSegs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class WordJoinTest {
    private val j = '\u2060'

    @Test
    fun joinsInsideChunksOnly() {
        val w = WordJoined("조심하세요 다음")
        assertEquals("조${j}심${j}하${j}세${j}요 다${j}음", w.text)
    }

    @Test
    fun offsetsRoundTrip() {
        val s = "조심하세요 다음에 봐요"
        val w = WordJoined(s)
        for (i in 0..s.length) assertEquals(i, w.toOriginal(w.toMapped(i)), "offset $i")
        // the seg 다음 (6..8) maps to the joined characters
        assertEquals("다${j}음${j}", w.text.substring(w.toMapped(6), w.toMapped(8))) // the joiner before the next char trails it
        // a tap on a joiner maps to the character after it
        assertEquals(1, w.toOriginal(1))
    }

    @Test
    fun surrogatePairsAreNotSplit() {
        val s = "a😀b"
        val w = WordJoined(s)
        assertEquals("a${j}😀${j}b", w.text)
        assertEquals(3, w.toOriginal(w.toMapped(3)))
    }

    @Test
    fun emptyAndSpaces() {
        assertEquals("", WordJoined("").text)
        assertEquals("  ", WordJoined("  ").text)
    }

    @Test
    fun insideBoxWinsOverNearer() {
        val boxes = listOf(listOf(HitBox(0f, 0f, 100f, 40f)), listOf(HitBox(110f, 0f, 130f, 40f)))
        assertEquals(0, nearestWord(boxes, 99f, 20f, 60f))
        assertEquals(1, nearestWord(boxes, 120f, 20f, 60f))
    }

    @Test
    fun smallWordGetsSlopAndNearestWins() {
        val boxes = listOf(listOf(HitBox(0f, 0f, 100f, 40f)), listOf(HitBox(110f, 0f, 130f, 40f)))
        assertEquals(1, nearestWord(boxes, 145f, 20f, 24f)) // right of the small word
        assertEquals(1, nearestWord(boxes, 106f, 20f, 24f)) // in the gap, nearer to the small word
        assertEquals(0, nearestWord(boxes, 104f, 20f, 24f))
        assertEquals(1, nearestWord(boxes, 120f, 55f, 24f)) // below the line
    }

    @Test
    fun outsideSlopIsNoWord() {
        assertNull(nearestWord(listOf(listOf(HitBox(0f, 0f, 10f, 10f))), 100f, 100f, 24f))
        assertNull(nearestWord(emptyList(), 0f, 0f, 24f))
    }

    @Test
    fun multiLineWordUsesAnyBox() {
        val boxes = listOf(listOf(HitBox(200f, 0f, 260f, 40f), HitBox(0f, 50f, 30f, 90f)))
        assertEquals(0, nearestWord(boxes, 10f, 70f, 24f))
    }

    @Test
    fun validSegsDropsOverlapsAndBadOnes() {
        val segs = listOf(Seg(3, 5, "b"), Seg(0, 2, "a"), Seg(4, 6, "c"), Seg(5, 99, "d"), Seg(2, 2, "e"))
        assertEquals(listOf("a", "b"), validSegs(segs, 10).map { it.lemma })
    }
}
