package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.WordCard
import io.github.alexknight0.koreansrs.model.WordRow
import io.github.alexknight0.koreansrs.model.WordSenses
import io.github.alexknight0.koreansrs.model.WordSentences
import io.github.alexknight0.koreansrs.model.WordsPage
import io.github.alexknight0.koreansrs.store.OfflineStore
import io.github.alexknight0.koreansrs.ui.cardStateLabel
import io.github.alexknight0.koreansrs.ui.dueText
import io.github.alexknight0.koreansrs.ui.etaText
import io.github.alexknight0.koreansrs.ui.issueText
import io.github.alexknight0.koreansrs.ui.queueText
import io.github.alexknight0.koreansrs.ui.shareNote
import io.github.alexknight0.koreansrs.ui.sentenceText
import kotlinx.coroutines.runBlocking
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class WordsTest {
    @Test
    fun senseSharesAreParsedAndShownBesideTheCount() {
        val s = MalmunJson.decodeFromString<WordSenses>(
            """{"items":[{"gloss":"fairy","n":6,"audio":6,"share":95},{"gloss":"restaurant","n":1,"audio":1,"share":5},{"gloss":"old","n":2,"audio":2}],"unassigned":{"n":0,"audio":0}}""")
        assertEquals(listOf<Int?>(95, 5, null), s.items.map { it.share })
        assertEquals(" · 95% of use", shareNote(95))
        assertEquals(" · 5% of use, no new sentences", shareNote(5))
        assertEquals(" · 10% of use", shareNote(10))
        assertEquals("", shareNote(null))
    }

    @Test
    fun cardStateNames() {
        assertEquals(listOf("New", "Learning", "Review", "Relearning"), (0..3).map { cardStateLabel(it) })
    }

    @Test
    fun dueTextIsRelativeToNow() {
        fun due(ms: Long?) = WordCard("spelling", 2, ms)
        val now = 1_000_000_000L
        assertEquals("not started", dueText(due(null), now))
        assertEquals("due now", dueText(due(now - 5), now))
        assertEquals("in 25 min", dueText(due(now + 25 * 60_000), now))
        assertEquals("in 1 min", dueText(due(now + 10_000), now))
        assertEquals("in 5 h", dueText(due(now + 5 * 3_600_000L), now))
        assertEquals("in 3 d", dueText(due(now + 3 * 86_400_000L + 1000), now))
    }

    @Test
    fun etaAndQueueText() {
        assertEquals("", etaText(null, null))
        assertEquals("today", etaText(0, "2026-12-24"))
        assertEquals("tomorrow", etaText(1, "2026-12-25"))
        assertEquals("in 4 days (2026-12-28)", etaText(4, "2026-12-28"))
        assertEquals("#3 in the new-card queue, tomorrow", queueText(WordRow("삽", queuePosition = 3, etaDays = 1, etaDay = "x")))
        assertEquals("#3 in the new-card queue", queueText(WordRow("삽", queuePosition = 3)))
        assertEquals("", queueText(WordRow("삽")))
    }

    @Test
    fun issueAndSentenceText() {
        assertEquals("", issueText(null))
        assertEquals("Suspended", issueText("suspended"))
        assertEquals("Too few valid sentences (needs 3)", issueText("few_sentences"))
        assertEquals("1 sentence with audio", sentenceText(WordRow("a", sentences = WordSentences(servable = 1, withAudio = 1))))
        assertEquals("14 sentences with audio, 2 without audio, 1 bad", sentenceText(WordRow("a", sentences = WordSentences(14, 14, 2, 1))))
    }

    @Test
    fun theLastCopyIsSavedOnThePhoneAndForgottenOnUnpair() {
        val dir = Files.createTempDirectory("words").toFile()
        val store = OfflineStore(dir)
        assertNull(store.loadWords())
        val page = WordsPage(day = "2026-12-24", studying = listOf(WordRow("삽", english = "shovel", cards = listOf(WordCard("spelling", 1, 5L)))))
        store.saveWords(page)
        assertEquals(page, OfflineStore(dir).loadWords())
        store.clear()
        assertNull(store.loadWords())
    }

    @Test
    fun theApiMethodsAreCalledAndTheFakeReturnsThePage() = runBlocking {
        val api = FakeApi()
        api.wordsPage = MalmunJson.decodeFromString("""{"day":"d","counts":{"next":1},"next":[{"lemma":"삽","queue_position":1}]}""")
        assertEquals("삽", api.getWords().next.single().lemma)
        api.wordFront("삽")
        assertEquals(listOf("front:삽"), api.ops)
    }

    @Test
    fun spellingOffFieldsAreParsed() {
        val r = MalmunJson.decodeFromString<WordRow>("""{"lemma":"삽","spelling_off":true,"cards":[{"kind":"spelling","state":2,"suspended":true},{"kind":"listening","state":0}]}""")
        assertEquals(true, r.spellingOff)
        assertEquals(listOf(true, false), r.cards.map { it.suspended })
        val old = MalmunJson.decodeFromString<WordRow>("""{"lemma":"삽","cards":[{"kind":"spelling","state":2}]}""")
        assertEquals(false, old.spellingOff); assertEquals(false, old.cards.single().suspended)
    }
}
