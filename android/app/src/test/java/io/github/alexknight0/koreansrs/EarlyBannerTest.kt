package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.ui.aheadLabel
import io.github.alexknight0.koreansrs.ui.earlyBannerText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class EarlyBannerTest {
    private val now = 1_000_000L
    private fun waiting(lemma: String, ms: Long, kind: String = "spelling") =
        (if (kind == "spelling") spelling(lemma, isNew = false) else listening(lemma)).copy(state = 1, localDue = now + ms)

    @Test
    fun aCardDueLaterGivesTheBanner() {
        val c = waiting("가", 8 * 60_000)
        val t = earlyBannerText(c, listOf(c), "all", now, 10, newLeft = 0)
        assertEquals("Reviewing ahead (due in 8 min). Tap for 10 new cards.", t)
    }

    @Test
    fun aCardDueNowOrOverdueGivesNone() {
        assertNull(earlyBannerText(waiting("가", 0), emptyList(), "all", now, 10, 0))
        assertNull(earlyBannerText(waiting("가", -5_000), emptyList(), "all", now, 10, 0))
        assertNull(earlyBannerText(null, emptyList(), "all", now, 10, 0))
        assertNull(earlyBannerText(spelling("가", isNew = false).copy(due = now - 1), emptyList(), "all", now, 10, 0), "a review card that is due")
    }

    @Test
    fun newCardsLeftGiveNone() {
        val c = waiting("가", 60_000)
        assertNull(earlyBannerText(c, listOf(c, spelling("나")), "all", now, 10, 0), "a new card is in the queue")
        assertNull(earlyBannerText(c, listOf(c), "all", now, 10, newLeft = 4), "today's new cards are not used up")
    }

    @Test
    fun onlyTheCurrentModeCounts() {
        val c = waiting("가", 60_000, "listening")
        val newSpelling = spelling("나")
        assertNotNull(earlyBannerText(c, listOf(c, newSpelling), "listening", now, 10, 0), "a new SPELLING card does not help a listening session")
        assertNull(earlyBannerText(c, listOf(c, newSpelling), "all", now, 10, 0))
    }

    @Test
    fun theStepIsTheOneInTheText() {
        val c = waiting("가", 60_000)
        assertTrue(earlyBannerText(c, listOf(c), "all", now, 25, 0)!!.endsWith("Tap for 25 new cards."))
    }

    @Test
    fun wording() {
        assertEquals("30 s", aheadLabel(30_000))
        assertEquals("1 s", aheadLabel(10))
        assertEquals("1 min", aheadLabel(60_000))
        assertEquals("8 min", aheadLabel(8 * 60_000 + 20_000))
        assertEquals("2 h", aheadLabel(2 * 3_600_000L))
    }
}
