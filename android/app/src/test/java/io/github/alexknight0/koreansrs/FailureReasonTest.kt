package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.GenStage
import io.github.alexknight0.koreansrs.model.SyncRun
import io.github.alexknight0.koreansrs.net.ApiError
import io.github.alexknight0.koreansrs.net.ErrorKind
import io.github.alexknight0.koreansrs.net.apiErrorFor
import io.github.alexknight0.koreansrs.ui.genText
import io.github.alexknight0.koreansrs.ui.resetText
import io.github.alexknight0.koreansrs.ui.runErrorText
import io.github.alexknight0.koreansrs.ui.wordFailText
import io.github.alexknight0.koreansrs.ui.wordsFailureNote
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime

/** Failure reasons on the Words page: the run panel and each word say why in plain English, and a D1 limit names its reset time. */
class FailureReasonTest {
    private val utc = ZoneId.of("UTC")
    private fun at(y: Int, m: Int, d: Int, h: Int, min: Int) = ZonedDateTime.of(y, m, d, h, min, 0, 0, utc).toInstant().toEpochMilli()

    /** Every sentence the tools and the Worker can send (tools/failures.mjs REASONS, server STALE_REASON). */
    private val reasons = listOf(
        "Gemini's free daily limit reached, resumes tomorrow", "Gemini busy, will retry", "Gemini refused the request (location, key or bad request)",
        "Couldn't reach Gemini, will retry", "Text-to-speech quota used up", "Text-to-speech sign-in failed", "Text-to-speech unavailable, will retry",
        "Cloudflare database daily limit reached", "Cloudflare's daily request limit reached", "Malmun's server unreachable", "Kiwi couldn't check the sentences",
        "GitHub run failed or was cancelled: see log", "Run stopped reporting (no progress for 20 min)",
    )

    @Test
    fun everyReasonShowsOnTheRunPanelAndOnTheWord() {
        for (r in reasons) {
            val run = SyncRun(id = "r", source = "cloud", state = "failed", error = r, runUrl = "https://github.com/x/y/actions/runs/1")
            assertEquals(r, runErrorText(run))
            assertEquals("Failed: $r", wordFailText(GenStage("failed", reason = r)))
            assertEquals("Failed: $r", genText(GenStage("failed", reason = r)))
        }
    }

    @Test
    fun runPanelOnlyForFailedRunsAndWithoutAReasonPointsToTheLog() {
        assertNull(runErrorText(SyncRun(state = "running", error = "x")))
        assertNull(runErrorText(SyncRun(state = "done")))
        assertEquals("Failed: see the log", runErrorText(SyncRun(state = "failed", runUrl = "https://x/y")))
        assertEquals("Failed", runErrorText(SyncRun(state = "failed")))
        assertEquals("Failed: see the log", runErrorText(SyncRun(state = "failed", error = "  ", runUrl = "https://x/y")))
    }

    @Test
    fun wordLineOnlyForAFailedWordWithAReason() {
        assertNull(wordFailText(null)); assertNull(wordFailText(GenStage("done"))); assertNull(wordFailText(GenStage("sentences", 3, 15)))
        assertNull(wordFailText(GenStage("failed")))
    }

    @Test
    fun resetTimes() {
        val now = at(2026, 12, 26, 9, 0)
        assertEquals("10:00 am", resetText(at(2026, 12, 26, 10, 0), now, utc))
        assertEquals("11:05 pm", resetText(at(2026, 12, 26, 23, 5), now, utc))
        assertEquals("10:00 am tomorrow", resetText(at(2026, 12, 27, 10, 0), now, utc))
        assertEquals("10:00 am Tue, 29 Dec", resetText(at(2026, 12, 29, 10, 0), now, utc))
        assertEquals("8:00 pm", resetText(at(2026, 12, 26, 10, 0), now, ZoneId.of("Australia/Brisbane")))
    }

    @Test
    fun d1LimitNote() {
        val now = at(2026, 12, 26, 9, 0)
        val e = ApiError(ErrorKind.SERVER, 503, "Cloudflare's daily database limit is reached", "d1_limit", at(2026, 12, 26, 10, 0))
        assertTrue(e.isD1Limit)
        assertEquals("Cloudflare's daily database limit is reached; Malmun works again after 10:00 am. This is the last copy.", wordsFailureNote(e, true, now, utc))
        assertEquals("Cloudflare's daily database limit is reached; Malmun works again after 10:00 am.", wordsFailureNote(e, false, now, utc))
        assertEquals("Cloudflare's daily database limit is reached; Malmun works again tomorrow.", wordsFailureNote(ApiError(ErrorKind.SERVER, 503, "x", "d1_limit"), false, now, utc))
        // Brisbane (UTC+10): the reset at 00:00 UTC is 10:00 am there, tomorrow for someone whose now is 7:00 pm
        val brisbane = ZoneId.of("Australia/Brisbane")
        assertEquals("Cloudflare's daily database limit is reached; Malmun works again after 10:00 am tomorrow.", wordsFailureNote(ApiError(ErrorKind.SERVER, 503, "x", "d1_limit", at(2026, 12, 27, 0, 0)), false, at(2026, 12, 26, 9, 0), brisbane))
    }

    @Test
    fun otherFailureNotes() {
        assertEquals("Can't reach the server. This is the last copy.", wordsFailureNote(ApiError(ErrorKind.NETWORK, 0, "Can't reach the server."), true))
        assertEquals("Can't reach the server. The Words page needs a connection.", wordsFailureNote(ApiError(ErrorKind.NETWORK, 0, "x"), false))
        assertEquals("server error. This is the last copy.", wordsFailureNote(ApiError(ErrorKind.SERVER, 500, "server error"), true))
        assertFalse(wordsFailureNote(ApiError(ErrorKind.SERVER, 500, "server error"), true).contains("Cloudflare"))
    }

    @Test
    fun theWorkersErrorBodyKeepsItsCodeAndResetTime() {
        val e = apiErrorFor(503, """{"error":"Cloudflare's daily database limit is reached","code":"d1_limit","resets_at":1798329600000}""")
        assertTrue(e.isD1Limit); assertEquals(1798329600000L, e.resetsAt); assertEquals(503, e.status); assertEquals(ErrorKind.SERVER, e.kind)
        assertEquals("Cloudflare's daily database limit is reached", e.message)
        val plain = apiErrorFor(500, """{"error":"server error"}""")
        assertFalse(plain.isD1Limit); assertNull(plain.code)
        assertEquals("The server answered 502.", apiErrorFor(502, "<html>bad gateway</html>").message)
        assertEquals(ErrorKind.UNAUTHORIZED, apiErrorFor(401, """{"error":"bad token"}""").kind)
        assertNull(apiErrorFor(500, """{"error":"x","code":"Has Spaces"}""").code)
    }
}
