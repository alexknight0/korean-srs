package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.PriorityResult
import io.github.alexknight0.koreansrs.model.StateResult
import io.github.alexknight0.koreansrs.model.WordsPage
import io.github.alexknight0.koreansrs.ui.PRIORITY_BANDS
import io.github.alexknight0.koreansrs.ui.filterRows
import io.github.alexknight0.koreansrs.ui.hasPriorities
import io.github.alexknight0.koreansrs.ui.withPriority
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Learning-word priority: wire format, Words page sort / bands (same rules as docs/words-view.js) and the local update after a change. */
class PriorityTest {
    private val fx = MalmunJson.parseToJsonElement(javaClass.classLoader!!.getResourceAsStream("words-segments.json")!!.bufferedReader().readText()).jsonObject
    private val page: WordsPage = MalmunJson.decodeFromJsonElement(WordsPage.serializer(), fx["data"]!!)
    private fun lemmas(p: WordsPage, band: String? = null, sort: Boolean = false, q: String = "") = filterRows(p, null, q, band, sort).map { it.row.lemma }
    private fun withAll(prios: Map<String, Int>): WordsPage {
        var p = page
        for ((l, n) in prios) p = withPriority(p, l, n, "auto")
        return p
    }

    @Test
    fun wireFormatAndOldWorker() {
        val s = MalmunJson.decodeFromString<StateResult>("""{"lemma":"별","status":"learning","applied":true,"state":"learning","delay":null,"priority":5,"priority_source":"auto"}""")
        assertEquals(5, s.priority); assertEquals("auto", s.prioritySource)
        assertNull(MalmunJson.decodeFromString<StateResult>("""{"lemma":"별","status":"learning","state":"learning"}""").priority)
        val r = MalmunJson.decodeFromString<PriorityResult>("""{"lemma":"별","priority":8,"priority_source":"user","applied":true}""")
        assertEquals(8, r.priority); assertEquals("user", r.prioritySource)
        assertFalse(hasPriorities(page), "no learn_priority in the fixture: the feature is hidden")
    }

    @Test
    fun sortBandsAndSearch() {
        val plain = lemmas(page)
        val p = withAll(mapOf("사과" to 10, "복습" to 8, "학습중" to 5, "자체 휴강" to 1))
        assertTrue(hasPriorities(p))
        assertEquals(plain, lemmas(p), "no sort = today's order")
        assertEquals(listOf("사과", "복습"), lemmas(p, sort = true).take(2), "highest first")
        assertEquals("학습중", lemmas(p, sort = true)[2])
        assertEquals(plain.size, lemmas(p, sort = true).size)
        assertEquals(setOf("사과", "복습"), lemmas(p, band = "high").toSet())
        assertEquals(listOf("학습중"), lemmas(p, band = "mid"))
        assertEquals(listOf("자체 휴강"), lemmas(p, band = "low"))
        assertEquals(3, PRIORITY_BANDS.size)
        assertEquals(lemmas(p, q = "학습"), lemmas(p, band = "high", sort = true, q = "학습"), "a search ignores band and sort")
    }

    @Test
    fun withPriorityChangesOnlyThatRow() {
        val p = withAll(mapOf("사과" to 3))
        val q = withPriority(p, "사과", 9, "user")
        val row = (q.studying + q.next + q.waiting + q.problems).first { it.lemma == "사과" }
        assertEquals(9, row.learnPriority); assertEquals("user", row.prioritySource)
        assertEquals(1, (q.studying + q.next + q.waiting + q.problems).count { it.learnPriority != null })
    }
}
