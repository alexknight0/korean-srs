package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Hint
import io.github.alexknight0.koreansrs.ui.HintSlot
import io.github.alexknight0.koreansrs.ui.hasFinal
import io.github.alexknight0.koreansrs.ui.hintSlots
import io.github.alexknight0.koreansrs.ui.initialMask
import io.github.alexknight0.koreansrs.ui.vowelClass
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class HintGlyphTest {
    @Test fun vowelClassAndFinal() {
        assertEquals(listOf('v', 'h', 'm', 'v', 'v', null), listOf('삽', '소', '과', '시', '서', 'A').map { vowelClass(it) })
        assertEquals(listOf(true, false), listOf('삽', '사').map { hasFinal(it) })
    }

    @Test fun slots() {
        val s = hintSlots(Hint("_ ㅅ_ 가", initials = listOf(1), glyphs = listOf("삽")))
        assertTrue(s[0] is HintSlot.Blank && (s[1] as HintSlot.Initial).glyph == '삽' && (s[2] as HintSlot.Text).text == "가")
        // an old Worker sends no glyphs: the jamo is shown as text
        assertTrue(hintSlots(Hint("ㅅ_ _", initials = listOf(0)))[0] is HintSlot.Text)
    }

    @Test fun onlyTheConsonantOfAVerticalVowelSyllableIsKept() {
        val w = 40; val h = 40; val a = IntArray(w * h)
        fun rect(x0: Int, y0: Int, x1: Int, y1: Int) { for (y in y0 until y1) for (x in x0 until x1) a[y * w + x] = 255 }
        rect(4, 8, 18, 30); rect(28, 4, 33, 36); rect(33, 18, 37, 21) // consonant, stem, tick
        val m = initialMask(a, w, h, 'v', false)
        assertTrue(m[20 * w + 10]); assertTrue(!m[20 * w + 30]); assertTrue(!m[19 * w + 35])
    }
}
