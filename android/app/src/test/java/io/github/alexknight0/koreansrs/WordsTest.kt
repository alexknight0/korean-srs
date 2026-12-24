package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.WordCard
import io.github.alexknight0.koreansrs.model.WordRow
import io.github.alexknight0.koreansrs.model.WordSenses
import io.github.alexknight0.koreansrs.model.WordSentences
import io.github.alexknight0.koreansrs.model.WordsPage
import io.github.alexknight0.koreansrs.store.OfflineStore
import io.github.alexknight0.koreansrs.ui.cardStateLabel
import io.github.alexknight0.koreansrs.ui.changeArrow
import io.github.alexknight0.koreansrs.ui.canRevert
import io.github.alexknight0.koreansrs.ui.mergeChanges
import io.github.alexknight0.koreansrs.ui.agoText
import io.github.alexknight0.koreansrs.ui.estimateText
import io.github.alexknight0.koreansrs.ui.evidenceText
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
import kotlin.test.assertTrue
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
    fun changesAndEvidenceParseAndRead() {
        val r = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.ChangesResponse>(
            """{"changes":[{"id":5,"at":1000,"lemma":"별","from":"known","to":"learning","kind":"demotion","source":"blame","why":"Missed in 3 sentences","detail":null,"eventId":"e","undoneAt":null},
               {"id":4,"at":900,"lemma":"달","from":null,"to":"known","kind":"promotion","source":"probable","why":"w","undoneAt":950}],"more":true}""")
        assertEquals("known → learning", changeArrow(r.changes[0]))
        assertEquals("unknown → known", changeArrow(r.changes[1]))
        assertTrue(canRevert(r.changes[0]) && !canRevert(r.changes[1]))
        assertEquals(listOf(5L, 4L, 3L), mergeChanges(r.changes, listOf(r.changes[1], r.changes[1].copy(id = 3))).map { it.id })
        val now = 1_000_000_000_000L
        assertEquals("just now", agoText(now - 20_000, now))
        assertEquals("5 min ago", agoText(now - 5 * 60_000, now))
        assertEquals("3 h ago", agoText(now - 3 * 3_600_000, now))
        assertEquals("2 d ago", agoText(now - 2 * 86_400_000, now))
        val e = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.WordEvidence>(
            """{"lemma":"x","estimate":0.83,"source":"card","card":"listening","prior":0.85,"priorVia":"guess","events":[{"id":"a","at":1,"ko":"책","outcome":"blamed","share":0.4,"undone":false}]}""")
        assertEquals("83% sure you know it (from its listening card)", estimateText(e))
        assertEquals("85% sure you know it (from the base list)", estimateText(e.copy(source = "prior", estimate = 0.85)))
        assertEquals("Blamed 40%", evidenceText(e.events[0]))
        assertEquals("Understood (undone)", evidenceText(e.events[0].copy(outcome = "good", undone = true)))
    }
}
