package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.net.AudioCache
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AudioCacheTest {
    private fun cache(max: Long) = AudioCache(Files.createTempDirectory("malmun-audio").toFile(), max)

    @Test
    fun putGetAndLeastRecentlyUsedTrim() {
        val c = cache(250)
        c.put("a", ByteArray(100)).setLastModified(1_000)
        c.put("b", ByteArray(100)).setLastModified(2_000)
        assertNotNull(c.get("a")) // touching "a" makes "b" the oldest
        c.put("c", ByteArray(100), keep = setOf("c")) // 300 > 250: the oldest ("b") goes
        assertNull(c.get("b"))
        assertNotNull(c.get("a")); assertNotNull(c.get("c"))
        assertTrue(c.totalBytes() <= 250)
    }

    @Test
    fun keptIdsAreNeverDeletedAndBadIdsRefused() {
        val c = cache(10)
        c.put("a", ByteArray(100), keep = setOf("a"))
        assertEquals(100, c.totalBytes())
        assertFailsWith<IllegalArgumentException> { c.get("../evil") }
    }
}
