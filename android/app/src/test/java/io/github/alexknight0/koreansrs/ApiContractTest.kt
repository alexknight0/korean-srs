package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Batch
import io.github.alexknight0.koreansrs.model.Event
import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.ReviewsResponse
import io.github.alexknight0.koreansrs.model.Settings
import io.github.alexknight0.koreansrs.model.SettingsResponse
import io.github.alexknight0.koreansrs.model.Stats
import io.github.alexknight0.koreansrs.model.WordsPage
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The JSON files in src/test/resources are real responses recorded from the local Worker (server/test/fixture.mjs), see shared/api-contract.md. */
class ApiContractTest {
    @Test
    fun parsesBatch() {
        val b = MalmunJson.decodeFromString<Batch>(resource("batch.json"))
        assertEquals(6, b.cards.size)
        assertEquals(3, b.counts.newLimit) // fixture: new_per_day 3
        val sp = b.cards.first { it.kind == "spelling" }
        assertEquals("${sp.lemma}:spelling", sp.id)
        assertNotNull(sp.prompt.english); assertTrue(sp.prompt.ko.isNotEmpty())
        assertNotNull(sp.preview!!.good); assertNotNull(sp.preview!!.again)
        assertTrue(b.cards.any { it.prompt.hint?.pattern?.isNotEmpty() == true } || b.cards.all { it.prompt.hint == null }, "hint parses or is null")
        val li = b.cards.first { it.isListening }
        assertEquals("/audio/${li.prompt.sentenceId}", li.prompt.audioUrl)
        assertTrue(li.prompt.ko.isNotEmpty() && li.prompt.en!!.isNotEmpty() && li.prompt.lemma == li.lemma)
        assertNull(li.localDue, "localDue is local only")
        assertEquals(4, b.settings.dayStartHour) // fixture keeps the default 04:00
        assertEquals(listOf("1m", "10m"), b.settings.learningSteps)
        assertEquals(0.7, b.settings.slowReplayRate)
    }

    @Test
    fun parsesReviewsResponse() {
        val r = MalmunJson.decodeFromString<ReviewsResponse>(resource("reviews.json"))
        assertEquals(listOf("fx-1"), r.applied)
        assertEquals("fx-2", r.rejected.single().id)
        assertEquals("unknown card", r.rejected.single().reason)
        assertEquals(setOf("fx-1", "fx-2"), r.acknowledged)
        val c = r.cards.single()
        assertEquals(2, c.state); assertNotNull(c.due); assertNotNull(c.preview!!.good)
        val dup = MalmunJson.decodeFromString<ReviewsResponse>(resource("reviews-dup.json"))
        assertEquals(listOf("fx-1"), dup.duplicate)
        assertTrue(dup.applied.isEmpty())
    }

    @Test
    fun aRejectedEventWithoutAnIdParses() {
        val r = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.ReviewsResponse>("""{"rejected":[{"id":null,"reason":"bad event"}]}""")
        assertEquals(null, r.rejected.single().id)
        assertEquals(emptySet(), r.acknowledged)
    }

    @Test
    fun aForbiddenAnswerOutsideSyncIsARefusedCallNotADeadToken() {
        val body = """{"error":"a device token cannot do this"}"""
        assertTrue(io.github.alexknight0.koreansrs.net.apiErrorFor(403, body, "/settings").isRefusedCall)
        assertTrue(!io.github.alexknight0.koreansrs.net.apiErrorFor(403, body, "/sync/batch?limit=30").isRefusedCall)
        assertTrue(!io.github.alexknight0.koreansrs.net.apiErrorFor(401, body, "/settings").isRefusedCall)
    }

    @Test
    fun parsesSettingsAndStats() {
        val s = MalmunJson.decodeFromString<SettingsResponse>(resource("settings.json")).settings
        assertEquals(3, s.newPerDay)
        assertEquals(3, s.extraNewStep)
        assertEquals(21.0, s.knownThreshold)
        val st = MalmunJson.decodeFromString<Stats>(resource("stats.json"))
        assertEquals(30, st.reviewsPerDay.size)
        assertTrue(st.totals.words >= 10)
        assertEquals(0.75, st.retention.spelling.rate)
        assertEquals(null, st.retention.listening.rate)
        assertEquals("사과", st.mostAgain.single().lemma)
        assertEquals(1, st.mostAgain.single().listening)
        assertEquals("Australia/Brisbane", st.tz)
        assertEquals(4, st.dayStartHour)
        assertNotNull(st.timeRecordedSince)
        assertEquals(8, st.today.spelling.reviews)
        assertEquals(listOf(3, 1), st.daily.single().spelling.learning)
        assertEquals(listOf(2, 0), st.trueRetention.spelling["week"]!!.young)
        assertEquals(366, st.futureDue.spelling.size)
        assertEquals(3, st.cardCounts.listening.young)
        assertEquals(16, st.intervals.edges.size)
        assertEquals(10, st.memory.difficulty.spelling.size)
        assertEquals(4, st.memory.avg.spelling.n)
        assertEquals(24, st.hourly.spelling.reviews.size)
        // an old response without the new fields still decodes
        assertEquals(0, MalmunJson.decodeFromString<Stats>("""{"now":1}""").daily.size)
    }

    @Test
    fun parsesWords() {
        val w = MalmunJson.decodeFromString<WordsPage>(resource("words.json"))
        assertEquals(3, w.newPerDay)
        assertEquals(3, w.counts.studying)
        assertEquals(w.counts.studying, w.studying.size)
        assertEquals(w.counts.problems, w.problems.size)
        val first = w.studying.first()
        assertEquals("고르다", first.lemma)
        assertEquals(listOf("spelling", "listening"), first.cards.map { it.kind })
        assertEquals(2, first.cards[0].state); assertNotNull(first.cards[0].due)
        assertNull(first.cards[1].due)
        assertEquals(3, first.sentences.servable)
        assertNull(first.queuePosition)
        assertTrue(w.problems.all { it.issue != null })
    }

    @Test
    fun variantFieldsParseAndOldDataWithoutThemStillLoads() {
        val key = "사과#kr15830.1"
        val page = MalmunJson.decodeFromString<WordsPage>("""{"next":[{"lemma":"$key","english":"apology","base":"사과","sense_gloss":"apology","cards":[]},{"lemma":"사과","english":"apple"}]}""")
        assertEquals("사과", page.next[0].base); assertEquals("apology", page.next[0].senseGloss)
        assertNull(page.next[1].base); assertNull(page.next[1].senseGloss)
        val p = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.Prompt>(
            """{"ko":"사과","lemma":"$key","sense":"apology","segs":[[0,2,"$key"]],"words":{"$key":{"en":"apology","base":"사과","state":"learning"}},"alts":[{"ko":"x","sense":"apology"}]}""")
        assertEquals("apology", p.sense); assertEquals("사과", p.words[key]?.base); assertEquals("apology", p.alts[0].sense)
        val old = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.Prompt>("""{"ko":"사과","lemma":"사과","words":{"사과":{"en":"apple"}}}""")
        assertNull(old.sense); assertNull(old.words["사과"]?.base)
        assertEquals("사과", io.github.alexknight0.koreansrs.model.baseOf(key)); assertEquals("사과", io.github.alexknight0.koreansrs.model.baseOf("사과"))
    }

    @Test
    fun retentionTextRoundsAndShowsADashWithoutReviews() {
        assertEquals("75%", io.github.alexknight0.koreansrs.ui.retentionText(io.github.alexknight0.koreansrs.model.Retention(4, 3, 0.75)))
        assertEquals("–", io.github.alexknight0.koreansrs.ui.retentionText(io.github.alexknight0.koreansrs.model.Retention()))
    }

    @Test
    fun settingsEncodeWithTheContractKeys() {
        val o = Json.parseToJsonElement(MalmunJson.encodeToString(Settings.serializer(), Settings())).jsonObject
        assertEquals(
            setOf("learning_steps", "new_per_day", "extra_new_step", "desired_retention", "known_threshold", "revert_threshold",
                "day_start_hour", "timezone", "slow_replay_rate", "partial_hints"),
            o.keys,
        )
    }

    @Test
    fun eventsEncodeLikeTheContract() {
        val review = Json.parseToJsonElement(MalmunJson.encodeToString(Event.serializer(), Event("u1", "삽:spelling", 5L, rating = 3, typed = "삽"))).jsonObject
        assertEquals(setOf("id", "cardId", "at", "rating", "typed"), review.keys, "no nulls, no kind for a normal review")
        val timed = Json.parseToJsonElement(MalmunJson.encodeToString(Event.serializer(), Event("u0", "삽:spelling", 5L, rating = 3, ms = 1500))).jsonObject
        assertEquals("1500", timed["ms"].toString())
        val undo = Json.parseToJsonElement(MalmunJson.encodeToString(Event.serializer(), Event("u2", "삽:spelling", 6L, kind = "undo", undoes = "u1"))).jsonObject
        assertEquals(setOf("id", "cardId", "at", "kind", "undoes"), undo.keys)
        val listen: JsonObject = Json.parseToJsonElement(MalmunJson.encodeToString(Event.serializer(), Event("u3", "삽:listening", 7L, rating = 1, sentenceId = "sa1"))).jsonObject
        assertEquals("sa1", listen["sentenceId"]!!.toString().trim('"'))
    }

    @Test
    fun parsesDeleteInfoAndLinesNameTheLoss() {
        val info = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.DeleteInfo>(resource("delete-info.json"))
        assertEquals("사과", info.lemma); assertEquals(6, info.cards); assertEquals(31, info.reviews); assertEquals(12, info.sentences); assertEquals(12, info.audio)
        assertTrue(info.inVocab); assertEquals(listOf("apology"), info.variants.map { it.gloss })
        val text = io.github.alexknight0.koreansrs.ui.deleteLines(info)
        assertEquals("You will lose 6 cards, 31 reviews, 12 sentences with audio, and the review history and stats for it.", text[0])
        assertTrue(text.any { it.contains("apology") } && text.any { it.contains("removed from your vocabulary") } && text.last().contains("can't be undone"))
        val empty = io.github.alexknight0.koreansrs.ui.deleteLines(MalmunJson.decodeFromString("""{"lemma":"x"}"""))
        assertEquals("It has no cards or reviews in Malmun yet.", empty[0])
        assertEquals(2, empty.size)
    }

    @Test
    fun splitFixRequestAndResponseMatchTheContract() {
        val req = io.github.alexknight0.koreansrs.model.SplitFixRequest("p1", listOf(io.github.alexknight0.koreansrs.model.Seg(0, 2, "발밑"), io.github.alexknight0.koreansrs.model.Seg(2, 3, "에")))
        assertEquals("""{"sentenceId":"p1","segs":[[0,2,"발밑"],[2,3,"에"]]}""", MalmunJson.encodeToString(io.github.alexknight0.koreansrs.model.SplitFixRequest.serializer(), req))
        val reset = io.github.alexknight0.koreansrs.model.SplitFixRequest("p1", null, at = listOf(0, 3))
        assertEquals("""{"sentenceId":"p1","at":[0,3]}""", MalmunJson.encodeToString(io.github.alexknight0.koreansrs.model.SplitFixRequest.serializer(), reset))
        val r = MalmunJson.decodeFromString<io.github.alexknight0.koreansrs.model.SplitFixResponse>(
            """{"chunk":"발밑에","chunks":["발밑에"],"sentences":{"p1":{"segs":[[0,2,"발밑"],[2,3,"에"]],"words":{"발밑":{"en":"ground","state":"unknown"}}}}}""")
        assertEquals("발밑에", r.chunk)
        assertEquals(listOf("발밑", "에"), r.sentences.getValue("p1").segs.map { it.lemma })
        assertEquals("ground", r.sentences.getValue("p1").words.getValue("발밑").en)
    }
}
