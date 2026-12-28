package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.Seg

/** Same punctuation as the Worker (server/src/split.js): stripped from both ends of a chunk. */
private val PUNCT = setOf(' ', '\t', '\n', '\r', '.', ',', '!', '?', '\'', '"', '~', '…', '·', ':', ';', '(', ')', '“', '”', '‘', '’')
private const val MAX_FIX_SEGS = 20
private const val MAX_LEMMA = 40

/** A space-delimited part of a sentence (edge punctuation stripped): [start, end) are offsets into the sentence's ko. */
data class Chunk(val start: Int, val end: Int, val core: String)

/** The chunks of [ko], as the Worker derives them: runs without whitespace, edge punctuation stripped, empty ones left out. */
fun chunksOf(ko: String): List<Chunk> {
    val out = ArrayList<Chunk>()
    var i = 0
    while (i < ko.length) {
        if (ko[i].isWhitespace()) { i++; continue }
        var j = i
        while (j < ko.length && !ko[j].isWhitespace()) j++
        var s = i; var e = j
        while (s < e && ko[s] in PUNCT) s++
        while (e > s && ko[e - 1] in PUNCT) e--
        if (e > s) out.add(Chunk(s, e, ko.substring(s, e)))
        i = j
    }
    return out
}

/** A run of joined characters of the chunk, [a, b) relative to the chunk start, with the lemma it would make (blank = not a word). */
data class SplitRun(val a: Int, val b: Int, val lemma: String, /** shown with a text field: the run is not one of the original words */ val edited: Boolean)

/**
 * Editing how one [chunk] of a listening sentence is split into words: a join/split toggle between every two
 * neighbouring characters. It starts as Kiwi's split ([segs] inside the chunk: characters of one seg are joined). Joined
 * characters are one word whose lemma is, by default, the lemmas of the words it replaces put together (발 + 밑 -> 발밑);
 * the dialog lets it be edited. Runs with a blank lemma, and untouched characters that were no word, make no word.
 */
class SplitEdit(val chunk: Chunk, segs: List<Seg>) {
    /** The chunk's own segs, relative to the chunk start, clamped to it, sorted, without overlaps. */
    private val orig: List<Seg> = run {
        val out = ArrayList<Seg>()
        var prev = 0
        for (s in segs.sortedBy { it.a }) {
            val a = maxOf(s.a - chunk.start, prev); val b = minOf(s.b - chunk.start, chunk.end - chunk.start)
            if (b > a) { out.add(Seg(a, b, s.lemma)); prev = b }
        }
        out
    }
    val length = chunk.end - chunk.start

    /** joined[i]: characters i and i+1 are in one word. */
    private fun initialJoined() = BooleanArray(maxOf(length - 1, 0)).also { j ->
        for (s in orig) for (i in s.a until s.b - 1) j[i] = true
    }
    private val joined = initialJoined()
    private val initial = initialJoined()
    private val lemmas = mutableMapOf<Pair<Int, Int>, String>() // lemma typed by hand, per run

    fun isJoined(i: Int) = joined[i]
    fun toggle(i: Int) { joined[i] = !joined[i] }

    /** Back to Kiwi's split (typed lemmas dropped too). */
    fun reset() { for (i in joined.indices) joined[i] = initial[i]; lemmas.clear() }

    /** Same split as Kiwi's (typed lemmas aside). */
    val untouched get() = joined.contentEquals(initial)

    /** Something was changed (a toggle or a typed lemma) since the dialog opened or the last reset. */
    val dirty get() = !untouched || lemmas.isNotEmpty()

    /** Typed lemma for a run ("" clears it: no word). */
    fun setLemma(run: SplitRun, lemma: String) { lemmas[run.a to run.b] = lemma }

    fun text(run: SplitRun) = chunk.core.substring(run.a, run.b)

    /** The runs, in order, with their default or typed lemma. */
    fun runs(): List<SplitRun> {
        val out = ArrayList<SplitRun>()
        var a = 0
        for (i in 0 until length) {
            if (i == length - 1 || !joined[i]) { out.add(runAt(a, i + 1)); a = i + 1 }
        }
        return out
    }

    private fun runAt(a: Int, b: Int): SplitRun {
        val exact = orig.firstOrNull { it.a == a && it.b == b }
        val over = orig.filter { it.a < b && it.b > a }
        val default = when {
            exact != null -> exact.lemma
            over.isEmpty() -> ""
            over.all { it.a >= a && it.b <= b } -> over.joinToString("") { it.lemma } // joined words: 발 + 밑 -> 발밑
            else -> chunk.core.substring(a, b) // a word was cut: its own text, to be edited
        }
        val edited = exact == null && (over.isNotEmpty() || b - a > 1)
        return SplitRun(a, b, lemmas[a to b] ?: default, edited)
    }

    /** Why the split cannot be saved, or null. */
    fun problem(): String? {
        val words = runs().filter { it.lemma.isNotBlank() }
        if (words.isEmpty()) return "Keep at least one word."
        if (words.size > MAX_FIX_SEGS) return "Too many words in one chunk."
        words.firstOrNull { it.lemma.length > MAX_LEMMA || it.lemma.any(Char::isWhitespace) }?.let { return "A word is 1 to $MAX_LEMMA characters without spaces." }
        return null
    }

    /** The segs to send: offsets into the sentence's ko, only runs that make words. The chunk's untouched words are included (a fix replaces all words of the chunk). */
    fun toSegs(): List<Seg> = runs().filter { it.lemma.isNotBlank() }.map { Seg(chunk.start + it.a, chunk.start + it.b, it.lemma.trim()) }
}
