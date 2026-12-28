package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Batch
import io.github.alexknight0.koreansrs.model.Event
import io.github.alexknight0.koreansrs.model.ExtraNewResponse
import io.github.alexknight0.koreansrs.model.ReviewsResponse
import io.github.alexknight0.koreansrs.model.Settings
import io.github.alexknight0.koreansrs.model.Stats
import io.github.alexknight0.koreansrs.net.ApiError
import io.github.alexknight0.koreansrs.net.ErrorKind
import io.github.alexknight0.koreansrs.net.MalmunApi
import io.github.alexknight0.koreansrs.session.Session
import io.github.alexknight0.koreansrs.session.SyncEngine
import io.github.alexknight0.koreansrs.store.Device
import io.github.alexknight0.koreansrs.store.OfflineStore
import kotlinx.coroutines.runBlocking
import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** A server stand-in that dedups by event id like the Worker and can be made to fail. */
class FakeApi : MalmunApi {
    val received = LinkedHashMap<String, Int>() // event id -> times seen
    val applied = mutableSetOf<String>()
    var failOnCall: Int? = null // 1-based postReviews call that throws a network error
    var calls = 0
    var failAuth = false
    val ops = mutableListOf<String>()
    var notFoundOps = false
    var badOps = false // every word/sentence action is answered 400
    var badEventIds = setOf<String>() // a request holding one of these ids is answered 400 as a whole
    var batch = Batch(now = 1, day = "2026-01-01", cards = listOf(spelling("새")))

    override suspend fun postReviews(events: List<Event>): ReviewsResponse {
        calls++
        if (failAuth) throw ApiError(ErrorKind.UNAUTHORIZED, 401, "no")
        if (calls == failOnCall) throw ApiError(ErrorKind.NETWORK, 0, "offline")
        if (events.any { it.id in badEventIds }) throw ApiError(ErrorKind.BAD, 400, "typed is too long")
        val ap = mutableListOf<String>(); val dup = mutableListOf<String>()
        for (e in events) {
            received.merge(e.id, 1, Int::plus)
            if (applied.add(e.id)) ap.add(e.id) else dup.add(e.id)
        }
        return ReviewsResponse(applied = ap, duplicate = dup)
    }
    var duringBatch: (() -> Unit)? = null // runs while the batch is "on its way" (an answer given meanwhile)
    override suspend fun getBatch(limit: Int, kind: String?) = batch.also { duringBatch?.invoke() }
    override suspend fun getOverview() = io.github.alexknight0.koreansrs.model.Overview()
    override suspend fun extraNew(n: Int?) = ExtraNewResponse()
    override suspend fun wordAction(lemma: String, action: String) {
        if (notFoundOps) throw ApiError(ErrorKind.NOTFOUND, 404, "unknown")
        ops.add("$action:$lemma")
    }
    override suspend fun spellingOff(lemma: String, off: Boolean) {
        if (notFoundOps) throw ApiError(ErrorKind.NOTFOUND, 404, "no such word")
        ops.add("${if (off) "spelling_off" else "spelling_on"}:$lemma")
    }
    val splitFixes = mutableListOf<io.github.alexknight0.koreansrs.model.SplitFixRequest>()
    override suspend fun postSplitFix(req: io.github.alexknight0.koreansrs.model.SplitFixRequest): io.github.alexknight0.koreansrs.model.SplitFixResponse {
        splitFixes.add(req)
        return io.github.alexknight0.koreansrs.model.SplitFixResponse()
    }
    val wordStates = mutableListOf<String>()
    val stateAts = mutableListOf<Long?>()
    var deleteInfoResult = io.github.alexknight0.koreansrs.model.DeleteInfo(lemma = "x")
    override suspend fun deleteInfo(lemma: String) = deleteInfoResult.copy(lemma = lemma)
    override suspend fun deleteWord(lemma: String) { ops.add("delete:$lemma") }
    override suspend fun setWordState(lemma: String, status: String, at: Long?): io.github.alexknight0.koreansrs.model.StateResult {
        if (badOps) throw ApiError(ErrorKind.BAD, 400, "lemma too long")
        stateAts.add(at)
        wordStates.add("$status:$lemma")
        return io.github.alexknight0.koreansrs.model.StateResult(lemma, status, true, status)
    }
    var sentenceWords = mapOf<String, io.github.alexknight0.koreansrs.model.SentenceWords>()
    override suspend fun getSentenceWords(ids: List<String>) = sentenceWords.filterKeys { it in ids }
    override suspend fun markBad(sentenceId: String) { if (badOps) throw ApiError(ErrorKind.BAD, 400, "bad id"); if (notFoundOps) throw ApiError(ErrorKind.NOTFOUND, 404, "unknown"); ops.add("bad:$sentenceId") }
    override suspend fun getSettings() = Settings()
    override suspend fun putSettings(s: Settings) = s
    override suspend fun getStats() = Stats()
    var wordsPage = io.github.alexknight0.koreansrs.model.WordsPage()
    override suspend fun getWords() = wordsPage
    override suspend fun wordFront(lemma: String) { ops.add("front:$lemma") }
    override suspend fun runSync() { ops.add("runsync") }
    override suspend fun audio(path: String) = ByteArray(0)
}

class OfflineStoreTest {
    private val now = 1_000_000L
    private fun tmp(): File = Files.createTempDirectory("malmun-test").toFile()
    private var n = 0
    private fun answered(count: Int): Session {
        val s = Session(newId = { "ev${++n}" })
        s.replaceBatch(Batch(now = now, cards = (1..count).map { spelling("w$it") }))
        repeat(count) { s.answer(s.nextCard(now)!!, 3, now + it, typed = "w") }
        return s
    }

    @Test
    fun queueSurvivesProcessDeath() {
        val dir = tmp()
        val s = answered(3)
        s.badSentence(listening("x")) // queue the bad op too
        s.wordAction("y", "suspend")
        OfflineStore(dir).saveState(s.state)
        OfflineStore(dir).saveDevice(Device("mlm_secrettokenvalue", "https://example.test", slow = true))
        // a brand new store over the same folder = the app after the process was killed
        val reopened = OfflineStore(dir)
        assertEquals(s.state, reopened.loadState())
        assertEquals(3, reopened.loadState().events.size)
        assertEquals(Device("mlm_secrettokenvalue", "https://example.test", true), reopened.loadDevice())
        assertTrue(dir.listFiles()!!.none { it.name.endsWith(".tmp") }, "no temp file is left behind by an atomic write")
    }

    @Test
    fun missingOrCorruptFilesMeanEmpty() {
        val dir = tmp()
        val st = OfflineStore(dir)
        assertNull(st.loadDevice())
        assertTrue(st.loadState().events.isEmpty())
        File(dir, "state.json").writeText("{ not json")
        File(dir, "device.json").writeText("")
        assertTrue(st.loadState().events.isEmpty())
        assertNull(st.loadDevice())
        st.saveDevice(Device("t", "https://a.test"))
        st.clear()
        assertNull(st.loadDevice())
    }

    @Test
    fun flushRemovesOnlyAcknowledgedEventsAndResendIsIdempotent() = runBlocking {
        val s = answered(5)
        val ids = s.state.events.map { it.id }
        val api = FakeApi().apply { failOnCall = 2 } // chunk 1 (2 events) is acknowledged, chunk 2 hits a network error
        val engine = SyncEngine(s, api, chunk = 2)
        val r = engine.flush()
        assertFalse(r.ok)
        assertEquals(ErrorKind.NETWORK, r.error!!.kind)
        assertEquals(ids.take(2).toSet(), api.applied)
        assertEquals(ids.drop(2), s.state.events.map { it.id }, "only the two acknowledged events were removed")
        // the app retries later; the server sees at most one apply per id even if an event is sent again
        val again = engine.flush()
        assertTrue(again.ok)
        assertTrue(s.state.events.isEmpty())
        assertEquals(5, api.applied.size)
        assertTrue(api.received.values.all { it == 1 }, "no event was sent twice here")
        // sending the same events again (e.g. the response was lost) is reported as duplicate and changes nothing
        val dup = api.postReviews(listOf(Event("ev-x", "a:spelling", 1, rating = 3)))
        api.postReviews(listOf(Event("ev-x", "a:spelling", 1, rating = 3)))
        assertEquals(listOf("ev-x"), dup.applied)
        assertEquals(5 + 1, api.applied.size)
    }

    @Test
    fun opsAreSentAfterEventsAndNotFoundOpsAreDropped() = runBlocking {
        val s = answered(1)
        s.wordAction("가", "known")
        s.badSentence(listening("나"))
        val api = FakeApi()
        assertTrue(SyncEngine(s, api).flush().ok)
        assertEquals(listOf("known:가", "bad:s-나"), api.ops)
        assertEquals(0, s.pendingCount)
        s.wordAction("다", "suspend")
        api.notFoundOps = true
        assertTrue(SyncEngine(s, api).flush().ok, "a word the server does not know is dropped, not retried forever")
        assertEquals(0, s.pendingCount)
    }

    @Test
    fun authErrorsAreThrownAndKeepTheQueue() {
        val s = answered(2)
        val api = FakeApi().apply { failAuth = true }
        assertFailsWith<ApiError> { runBlocking { SyncEngine(s, api).flush() } }
        assertEquals(2, s.state.events.size)
    }

    @Test
    fun refillOnlyReplacesTheQueueOnceEverythingWasSent() = runBlocking {
        val s = answered(2)
        val api = FakeApi().apply { failOnCall = 1 }
        val engine = SyncEngine(s, api)
        assertFalse(engine.refill().ok)
        assertEquals(2, s.state.events.size)
        assertTrue(s.state.queue.isEmpty(), "the unsent answers' queue is not overwritten by a stale batch")
        assertTrue(engine.refill().ok)
        assertEquals(listOf("새:spelling"), s.state.queue.map { it.id })
        assertEquals("2026-01-01", s.state.meta!!.day)
    }

    @Test
    fun anAnswerGivenWhileTheBatchIsOnItsWayKeepsTheQueue() = runBlocking {
        val s = Session(newId = { "ev${++n}" })
        s.replaceBatch(Batch(now = now, cards = listOf(spelling("a"), spelling("b"))))
        // an answer lands during every fetch: no batch is trusted
        val api = FakeApi().apply { duringBatch = { s.nextCard(now)?.let { s.answer(it, 3, now, typed = "a") } } }
        val r = SyncEngine(s, api).refill()
        assertFalse(r.ok, "a stale batch could bring the answered card back")
        assertNull(r.error, "no error: the caller must not use up the top-up minute")
        assertTrue(s.state.queue.isEmpty())
    }

    @Test
    fun aDiscardedStaleBatchIsFetchedAgainAfterSendingTheAnswer() = runBlocking {
        val s = Session(newId = { "ev${++n}" })
        s.replaceBatch(Batch(now = now, cards = listOf(spelling("a"), spelling("b"))))
        var once = true
        val api = FakeApi().apply { duringBatch = { if (once) { once = false; s.answer(s.nextCard(now)!!, 3, now, typed = "a") } } }
        assertTrue(SyncEngine(s, api).refill().ok)
        assertEquals(1, api.applied.size, "the answer was sent before the second fetch")
        assertEquals(listOf("새:spelling"), s.state.queue.map { it.id })
    }

    @Test
    fun anEventTheServerRefusesOnItsOwnIsDroppedAndTheRestIsSent() = runBlocking {
        val s = answered(4)
        val bad = s.state.events[1].id
        val api = FakeApi().apply { badEventIds = setOf(bad) }
        assertTrue(SyncEngine(s, api).flush().ok)
        assertEquals(0, s.pendingCount)
        assertEquals(3, api.applied.size)
        assertFalse(bad in api.applied)
        assertEquals(1, s.state.rejected)
    }

    @Test
    fun aLoneRefusedEventAndARefusedOpAreDropped() = runBlocking {
        val s = answered(1)
        s.wordAction("가", "known"); s.queueWordState("나", "known"); s.badSentence(listening("x"))
        val api = FakeApi().apply { badEventIds = setOf(s.state.events[0].id); badOps = true }
        assertTrue(SyncEngine(s, api).flush().ok, "nothing stays stuck behind a 400")
        assertEquals(0, s.pendingCount)
    }

    @Test
    fun aNewerTapOnTheSameWordSurvivesTheOlderOneBeingSent() = runBlocking {
        val s = Session()
        s.queueWordState("가", "known", at = 1)
        val api = object : MalmunApi by FakeApi() {
            override suspend fun setWordState(lemma: String, status: String, at: Long?): io.github.alexknight0.koreansrs.model.StateResult {
                if (status == "known") s.queueWordState("가", "learning", at = 2) // tapped again while that one is on its way
                return io.github.alexknight0.koreansrs.model.StateResult(lemma, status, true, status)
            }
        }
        assertTrue(SyncEngine(s, api).flush().ok)
        assertEquals(0, s.pendingCount, "the second tap was sent too, not dropped in place of the first")
    }

    @Test
    fun aQueuedWordChangeIsSentWithItsTime() {
        val s = Session(io.github.alexknight0.koreansrs.session.SessionState())
        s.queueWordState("가", "known", at = 777)
        val api = FakeApi()
        assertTrue(runBlocking { SyncEngine(s, api).flush() }.ok)
        assertEquals(listOf<Long?>(777L), api.stateAts)
    }
}
