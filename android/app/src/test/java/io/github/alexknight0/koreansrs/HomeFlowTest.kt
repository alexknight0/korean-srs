package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.Overview
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class HomeFlowTest {
    @Test
    fun decodesTheOverview() {
        val o = MalmunJson.decodeFromString<Overview>("""{"now":1,"day":"2026-12-21","modes":{"all":{"new":4,"learning":1,"review":2},
          "spelling":{"new":4,"learning":0,"review":0},"listening":{"new":2,"learning":0,"review":3}},"new_limit":8,"new_left":5,
          "new_available":4,"extra_new_today":3,"introduced_today":3,"words_reviewed_today":6,"known":7,"needs_sentences":0}""")
        assertEquals(4, o.modes.all.new)
        assertEquals(3, o.modes.listening.review)
        assertEquals(8, o.newLimit)
        assertEquals(6, o.wordsReviewedToday)
        assertEquals(7, o.known)
    }

    @Test
    fun theSameCardWithTheSameSentenceIsNotReshown() {
        val a = listening("가")
        assertTrue(sameCard(a, a.copy(localDue = 5)))
        assertFalse(sameCard(a, a.copy(reps = a.reps + 1)), "answered again: a new step")
        assertFalse(sameCard(a, a.copy(prompt = a.prompt.copy(sentenceId = "other"))), "another sentence")
        assertFalse(sameCard(a, listening("나")))
    }
}
