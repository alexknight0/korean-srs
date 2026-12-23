package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.WordsPage
import io.github.alexknight0.koreansrs.ui.arcAt
import io.github.alexknight0.koreansrs.ui.donutArcs
import io.github.alexknight0.koreansrs.ui.filterRows
import io.github.alexknight0.koreansrs.ui.flatList
import io.github.alexknight0.koreansrs.ui.matchWord
import io.github.alexknight0.koreansrs.ui.normalizeWord
import io.github.alexknight0.koreansrs.ui.searchRank
import io.github.alexknight0.koreansrs.ui.WORD_SEGMENTS
import io.github.alexknight0.koreansrs.ui.segmentCounts
import io.github.alexknight0.koreansrs.ui.segmentLabel
import io.github.alexknight0.koreansrs.ui.segmentOf
import io.github.alexknight0.koreansrs.ui.whereText
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The same cases as docs/test/words-view.test.mjs (shared/words-segments.json). */
class WordsMathTest {
    private val fx: JsonObject = MalmunJson.parseToJsonElement(
        javaClass.classLoader!!.getResourceAsStream("words-segments.json")!!.bufferedReader().readText()).jsonObject
    private val page: WordsPage = MalmunJson.decodeFromJsonElement(WordsPage.serializer(), fx["data"]!!)
    private val rows = (page.studying + page.next + page.waiting + page.problems).associateBy { it.lemma }

    @Test
    fun segmentOfEveryFixtureRow() {
        for (c in fx["segments"]!!.jsonArray) {
            val o = c.jsonObject
            val lemma = o["lemma"]!!.jsonPrimitive.content
            assertEquals(o["segment"]!!.jsonPrimitive.content, segmentOf(rows.getValue(lemma), o["group"]!!.jsonPrimitive.content), lemma)
        }
    }

    @Test
    fun countsAndFlatOrder() {
        val want = fx["counts"]!!.jsonObject.mapValues { it.value.jsonPrimitive.int }
        assertEquals(want, segmentCounts(page))
        assertEquals(fx["flat"]!!.jsonArray.map { it.jsonPrimitive.content }, flatList(page).map { it.row.lemma })
    }

    @Test
    fun searchAndFilterCases() {
        for (c in fx["search"]!!.jsonArray) {
            val o = c.jsonObject
            val seg = (o["segment"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
            val q = o["q"]!!.jsonPrimitive.content
            val got = filterRows(page, seg, q).map { it.row.lemma }
            val expect = o["expect"]
            if (expect == null || expect is JsonNull) assertEquals(page.studying.size + page.next.size + page.waiting.size + page.problems.size, got.size)
            else assertEquals((expect as JsonArray).map { it.jsonPrimitive.content }, got, o.toString())
        }
    }

    @Test
    fun koreanMatchesWithOrWithoutSpaces() {
        assertEquals("자체휴강", normalizeWord(" 자체 휴강 "))
        assertEquals("helloworld", normalizeWord("Hello  World"))
        assertTrue(matchWord(rows.getValue("자체 휴강"), "자체휴강"))
        assertTrue(matchWord(rows.getValue("자체 휴강"), "자 체휴 강"))
        assertTrue(!matchWord(rows.getValue("학습중"), "자체"))
        assertTrue(matchWord(rows.getValue("사과"), "apology"))
    }

    @Test
    fun rankOrder() {
        fun r(l: String, q: String) = searchRank(rows.getValue(l), q)
        assertEquals(0, r("사과", "사과")); assertEquals(1, r("자체 휴강", "자체")); assertEquals(2, r("자체 휴강", "휴강"))
        assertEquals(3, r("복습", "review")); assertEquals(4, r("복습", "revi")); assertEquals(5, r("복습", "zzz"))
    }

    @Test
    fun donutArcsAndHitTest() {
        val arcs = donutArcs(listOf("a" to 3, "b" to 0, "c" to 1))
        assertEquals(listOf("a", "c"), arcs.map { it.seg })
        assertTrue(Math.abs(arcs[0].end - 1.5 * Math.PI) < 1e-9 && Math.abs(arcs[1].end - 2 * Math.PI) < 1e-9)
        assertEquals("a", arcAt(arcs, 0.1)); assertEquals("c", arcAt(arcs, 1.6 * Math.PI)); assertEquals("c", arcAt(arcs, -0.1))
        assertTrue(donutArcs(listOf("a" to 0)).isEmpty())
        assertNull(arcAt(emptyList(), 1.0))
    }

    @Test
    fun creatingSegmentComesFromTheWorker() {
        assertEquals("creating", segmentOf(rows.getValue("작성중"), "waiting"))
        assertEquals("New (cards under creation)", segmentLabel("creating"))
        assertEquals(listOf("learning", "review", "next", "creating", "waiting", "problems", "suspended"), WORD_SEGMENTS.map { it.id })
    }

    @Test
    fun whereItIs() {
        val e = flatList(page).first { it.row.lemma == "대기" }
        assertEquals("New (cards not created) · S New, L New · queue position 3 · Writing sentences 4/15", whereText(e, page.now))
        val s = flatList(page).first { it.row.lemma == "학습중" }
        assertEquals("Learning · S Learning, L Review · due in 1 min", whereText(s, page.now))
    }
}
