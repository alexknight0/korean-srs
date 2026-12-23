package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.GenStage
import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.SyncRun
import io.github.alexknight0.koreansrs.model.WordsPage
import io.github.alexknight0.koreansrs.ui.durationText
import io.github.alexknight0.koreansrs.ui.genText
import io.github.alexknight0.koreansrs.ui.runChipText
import io.github.alexknight0.koreansrs.ui.runInfoText
import io.github.alexknight0.koreansrs.ui.runSourceText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

class SyncTextTest {
    @Test
    fun stageLines() {
        assertEquals("Queued", genText(GenStage("queued")))
        assertEquals("Writing sentences 8/15", genText(GenStage("sentences", 8, 15)))
        assertEquals("Making audio 12/15", genText(GenStage("audio", 12, 15)))
        assertEquals("Uploading", genText(GenStage("uploading")))
        assertEquals("Done", genText(GenStage("done")))
        assertEquals("Failed: Kiwi never reads the word", genText(GenStage("failed", reason = "Kiwi never reads the word")))
        assertEquals("Failed", genText(GenStage("failed")))
        assertEquals("Writing sentences", genText(GenStage("sentences")))
    }

    @Test
    fun durations() {
        assertEquals("45 s", durationText(45_000)); assertEquals("1 min 35 s", durationText(95_000)); assertEquals("2 h 5 min", durationText(7_500_000)); assertEquals("0 s", durationText(-5))
    }

    @Test
    fun runPanelText() {
        val r = SyncRun(id = "r", source = "cloud", state = "running", startedAt = 1_800_000_000_000, updatedAt = 1_800_000_050_000, planned = 5, done = 2)
        assertEquals("Running", runChipText(r)); assertEquals("Cloud", runSourceText(r)); assertEquals("No runs yet", runChipText(null))
        assertEquals("Started 08:00 am · 1 min 35 s · 2/5 words", runInfoText(r, r.startedAt + 95_000, ZoneId.of("UTC")))
        val done = r.copy(state = "done", finishedAt = r.startedAt + 60_000)
        assertTrue(runInfoText(done, r.startedAt + 999_000, ZoneId.of("UTC")).contains("1 min 0 s")) // frozen at the finish
        assertEquals("Mac", runSourceText(r.copy(source = "mac")))
    }

    @Test
    fun parsesSyncAndGenAndOlderWorkers() {
        val json = """{"now":1,"studying":[{"lemma":"삽","gen":{"stage":"audio","n":3,"total":15,"reason":null}}],"next":[{"lemma":"고르다"}],
            "sync":{"run":{"id":"r","source":"cloud","state":"running","started_at":5,"updated_at":6,"finished_at":null,"planned":4,"done":1,"run_url":"https://x/y","error":null},"running":true,"can_dispatch":false}}"""
        val p = MalmunJson.decodeFromString<WordsPage>(json)
        assertEquals(true, p.sync?.running); assertEquals(4, p.sync?.run?.planned); assertEquals("https://x/y", p.sync?.run?.runUrl)
        assertEquals(15, p.studying.single().gen?.total); assertNull(p.next.single().gen)
        val old = MalmunJson.decodeFromString<WordsPage>(resourceText("words.json"))
        assertNull(old.sync); assertNotNull(old.studying.first()); assertTrue(old.studying.all { it.gen == null })
    }

    private fun resourceText(name: String) = javaClass.classLoader!!.getResource(name)!!.readText()
}
