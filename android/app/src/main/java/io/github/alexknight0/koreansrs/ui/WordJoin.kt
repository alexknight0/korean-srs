package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.Seg

const val WORD_JOINER = '\u2060'

/**
 * [text] is the original sentence with a U+2060 WORD JOINER between the characters of every space-separated chunk, so
 * Android only breaks lines at spaces. Offsets of the original sentence (what the segs use) map with [toMapped];
 * offsets of the drawn text map back with [toOriginal].
 */
class WordJoined(val original: String) {
    val text: String
    private val map = IntArray(original.length + 1) // original offset -> mapped offset
    private val back: IntArray // mapped offset -> original offset

    init {
        val sb = StringBuilder()
        val b = ArrayList<Int>()
        var i = 0
        while (i < original.length) {
            val cp = original.codePointAt(i)
            val n = Character.charCount(cp)
            // joiner goes before this char when it and the previous one both belong to the same chunk
            if (i > 0 && !original[i - 1].isWhitespace() && !Character.isWhitespace(cp)) { sb.append(WORD_JOINER); b.add(i) }
            for (k in 0 until n) { map[i + k] = sb.length; sb.append(original[i + k]); b.add(i + k) }
            i += n
        }
        map[original.length] = sb.length
        b.add(original.length)
        text = sb.toString()
        back = b.toIntArray()
    }

    fun toMapped(offset: Int) = map[offset.coerceIn(0, original.length)]
    fun toOriginal(offset: Int) = back[offset.coerceIn(0, text.length)]
}

/** Axis-aligned box in pixels. */
data class HitBox(val l: Float, val t: Float, val r: Float, val b: Float)

private fun HitBox.distanceTo(x: Float, y: Float): Float {
    val dx = maxOf(l - x, 0f, x - r)
    val dy = maxOf(t - y, 0f, y - b)
    return Math.hypot(dx.toDouble(), dy.toDouble()).toFloat()
}

/**
 * Index of the word whose boxes are nearest to the tap ([x],[y]), or null when none is within [slop] pixels.
 * A tap inside a box has distance 0 and wins; between two near words the nearer one wins (the first on a tie).
 */
fun nearestWord(boxes: List<List<HitBox>>, x: Float, y: Float, slop: Float): Int? {
    var best: Int? = null
    var bestD = Float.MAX_VALUE
    for ((i, bs) in boxes.withIndex()) {
        val d = bs.minOfOrNull { it.distanceTo(x, y) } ?: continue
        if (d <= slop && d < bestD) { best = i; bestD = d }
    }
    return best
}

/** Segs usable for drawing: in order, inside the sentence, non-empty. */
fun validSegs(segs: List<Seg>, length: Int) = segs.sortedBy { it.a }.fold(ArrayList<Seg>()) { acc, s ->
    if (s.a >= s.b || s.b > length || s.a < (acc.lastOrNull()?.b ?: 0)) acc else acc.apply { add(s) }
}
