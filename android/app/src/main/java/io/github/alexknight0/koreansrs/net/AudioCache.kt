package io.github.alexknight0.koreansrs.net

import java.io.File

/**
 * Sentence audio on disk, one file per sentence id, least-recently-used files deleted when the folder passes [maxBytes].
 * Opening a file counts as using it (its modified time is refreshed).
 */
class AudioCache(private val dir: File, val maxBytes: Long = 300L * 1024 * 1024) {
    init { dir.mkdirs() }

    /** Sentence ids are `[A-Za-z0-9_-]{1,80}` by contract; anything else is refused so an id can never escape [dir]. */
    private fun file(id: String): File {
        require(Regex("[A-Za-z0-9_-]{1,80}").matches(id)) { "bad sentence id" }
        return File(dir, "$id.mp3")
    }

    fun get(id: String): File? = file(id).takeIf { it.isFile && it.length() > 0 }?.also { it.setLastModified(System.currentTimeMillis()) }

    /** True when the sentence is saved; unlike [get] this does not count as using it. */
    fun has(id: String): Boolean = file(id).let { it.isFile && it.length() > 0 }

    /** Writes through a temp file so a half-written download is never played. */
    fun put(id: String, bytes: ByteArray, keep: Set<String> = emptySet()): File {
        val f = file(id)
        val tmp = File(dir, "$id.part")
        tmp.writeBytes(bytes)
        if (!tmp.renameTo(f)) { f.delete(); tmp.renameTo(f) }
        trim(keep + id)
        return f
    }

    /** Deletes the oldest files until the folder fits in [maxBytes]; ids in [keep] are never deleted. */
    fun trim(keep: Set<String> = emptySet()) {
        val files = dir.listFiles { f -> f.name.endsWith(".mp3") }?.sortedBy { it.lastModified() } ?: return
        var total = files.sumOf { it.length() }
        for (f in files) {
            if (total <= maxBytes) break
            if (f.name.removeSuffix(".mp3") in keep) continue
            total -= f.length()
            f.delete()
        }
    }

    /** True once the folder holds [maxBytes]: nothing more is downloaded ahead (files in use are never deleted to make room). */
    fun full(): Boolean = totalBytes() >= maxBytes

    fun totalBytes(): Long = dir.listFiles()?.sumOf { it.length() } ?: 0L
}
