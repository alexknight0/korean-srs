package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.net.audioPlan
import io.github.alexknight0.koreansrs.net.readyCount
import kotlin.test.Test
import kotlin.test.assertEquals

class AudioPlanTest {
    private fun listening(id: String, vararg alts: String) = Card(id = id, lemma = id, kind = "listening",
        prompt = Prompt(sentenceId = "$id-0", alts = alts.map { Prompt(sentenceId = it, audioUrl = "/a/$it") }))
    private val spelling = Card(id = "s", lemma = "s", kind = "spelling")

    @Test
    fun wifiTakesEverySentenceOwnSentencesFirstThenByDepth() {
        val cards = listOf(listening("a", "a1", "a2", "a3"), spelling, listening("b", "b1", "b2"))
        assertEquals(listOf("a-0", "b-0", "a1", "b1", "a2", "b2", "a3"), audioPlan(cards, true) { false }.map { it.id })
    }

    @Test
    fun mobileDataStopsAtTheTwoSentencesAfterTheOwn() {
        val cards = listOf(listening("a", "a1", "a2", "a3"), listening("b", "b1"))
        assertEquals(listOf("a-0", "b-0", "a1", "b1", "a2"), audioPlan(cards, false) { false }.map { it.id })
    }

    @Test
    fun savedSentencesAreSkippedAndUrlsKept() {
        val plan = audioPlan(listOf(listening("a", "a1")), true) { it == "a-0" }
        assertEquals(listOf("a1"), plan.map { it.id })
        assertEquals("/a/a1", plan.single().url)
        assertEquals("/audio/a-0", audioPlan(listOf(listening("a")), true) { false }.single().url)
    }

    @Test
    fun readyCountsOnlyListeningCardsWithTheirOwnSentenceSaved() {
        val cards = listOf(listening("a", "a1"), listening("b"), spelling)
        assertEquals(1 to 2, readyCount(cards) { it == "a-0" })
        assertEquals(0 to 0, readyCount(listOf(spelling)) { true })
    }
}
