package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.alexknight0.koreansrs.model.Hint

// Draws a spelling hint such as `_ ㅅ_ _ _` where the shown consonant sits exactly where it sits in the real syllable. A Hangul
// syllable block places its initial consonant by the vowel (beside a vertical vowel, above a horizontal one, top left of a mixed
// one) and by whether there is a final, so a lone jamo character cannot be placed. Instead the whole syllable is drawn in the
// app font and everything except the initial's corner is cleared. Where to cut is read from the drawn pixels (the emptiest
// column or row near the usual place), so it follows whatever font the device uses.
// The same algorithm is implemented again on the website (docs/hint-glyph.js), so keep them identical.

private const val VERTICAL = "ㅏㅐㅑㅒㅓㅔㅕㅖㅣ"
private const val HORIZONTAL = "ㅗㅛㅜㅠㅡ"
private const val VOWELS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"

/** 'v' (beside the initial), 'h' (below it) or 'm' (both: ㅘ ㅙ ㅚ ㅝ ㅞ ㅟ ㅢ), or null when `ch` is not a Hangul syllable. */
fun vowelClass(ch: Char): Char? {
    val c = ch.code - 0xac00
    if (c !in 0 until 11172) return null
    val v = VOWELS[(c % 588) / 28]
    return if (v in VERTICAL) 'v' else if (v in HORIZONTAL) 'h' else 'm'
}

fun hasFinal(ch: Char): Boolean = (ch.code - 0xac00) % 28 != 0

// Where each cut is looked for, as fractions of the extent being cut. The cut goes through the emptiest line in the window.
private val FINAL_ROWS = 0.5 to 0.8
private val SIDE_COLS = 0.3 to 0.8
private val BELOW_ROWS = 0.3 to 0.75
private const val INK = 60

/** Index after the emptiest line in [lo, hi) of `counts` (ink per line): the middle of the first run of that minimum (or of the last
 *  run of nearly empty lines with `last`). */
private fun emptiest(counts: IntArray, from: Int, to: Int, win: Pair<Double, Double>, last: Boolean = false): Int {
    val a = maxOf(from, Math.floor(from + (to - from) * win.first).toInt())
    val b = minOf(to, Math.ceil(from + (to - from) * win.second).toInt())
    var min = Int.MAX_VALUE
    for (i in a until b) min = minOf(min, counts[i])
    // With `last`, the last empty run wins (the gap above a final consonant, not one higher up); a line with at most 2 inked pixels counts as empty.
    val limit = if (last) maxOf(min, 2) else min
    var s = if (last) b - 1 else a
    if (last) { while (counts[s] > limit) s-- } else { while (counts[s] != min) s++ }
    var e = s
    if (last) { while (s - 1 >= a && counts[s - 1] <= limit) s-- } else { while (e + 1 < b && counts[e + 1] == min) e++ }
    return (s + e) / 2 + 1 // first line that is cut away
}

/** Top row of the last horizontal bar (a row nearly as wide as the widest one) in rows [from, to). Falls back to the emptiest row. */
private fun barTop(counts: IntArray, from: Int, to: Int): Int {
    var max = 0
    for (i in from until to) max = maxOf(max, counts[i])
    var top = -1
    for (i in to - 1 downTo from) {
        if (counts[i] >= max * 0.9) top = i else if (top >= 0) break
    }
    return if (top > from) top else emptiest(counts, from, to, BELOW_ROWS)
}

/** Top row of the band holding the widest row of all: for ㅗ ㅜ ㅡ (and ㅛ ㅠ) that is the vowel's bar, whatever consonant is above it and
 *  whatever final is below (a final cannot be found by looking for an empty row when the stub of ㅜ touches it). */
private fun widestBarTop(counts: IntArray, from: Int, to: Int): Int {
    var at = from
    for (i in from until to) if (counts[i] > counts[at]) at = i
    while (at - 1 >= from && counts[at - 1] >= counts[at] * 0.9) at--
    return at
}

/** First column of the first vowel stem (a column inked nearly the whole height `zone`) at or after the window, or -1. A stem is where
 *  the vowel starts even when the small stroke beside it (the tick of ㅓ ㅔ) overlaps the consonant's columns so that no column is empty. */
private fun stemLeft(counts: IntArray, from: Int, to: Int, zone: Int, win: Pair<Double, Double>): Int {
    for (i in Math.floor(from + (to - from) * win.first).toInt() until to) if (counts[i] >= zone * 0.9) {
        var j = i
        while (j - 1 >= from && counts[j - 1] >= zone * 0.5) j-- // the stem's fainter edge column belongs to it
        return j
    }
    return -1
}

/** Where to cut a drawn syllable so that only its initial consonant is left: keep pixels with column < x and row < y (Int.MAX_VALUE =
 *  no cut that way). `box` is the ink's bounding box (x0, x1, y0, y1; x1 and y1 exclusive). */
class Cut(val x: Int, val y: Int, val box: IntArray)

fun initialCut(alpha: IntArray, w: Int, h: Int, cls: Char, final: Boolean): Cut {
    var x0 = w; var x1 = -1; var y0 = h; var y1 = -1
    for (y in 0 until h) for (x in 0 until w) if (alpha[y * w + x] > INK) { x0 = minOf(x0, x); x1 = maxOf(x1, x); y0 = minOf(y0, y); y1 = maxOf(y1, y) }
    if (x1 < 0) return Cut(Int.MAX_VALUE, Int.MAX_VALUE, intArrayOf(0, 0, 0, 0))
    x1++; y1++
    fun rowInk(xa: Int, xb: Int) = IntArray(h).also { r -> for (y in y0 until y1) for (x in xa until xb) if (alpha[y * w + x] > INK) r[y]++ }
    fun colInk(ya: Int, yb: Int) = IntArray(w).also { c -> for (x in x0 until x1) for (y in ya until yb) if (alpha[y * w + x] > INK) c[x]++ }
    val box = intArrayOf(x0, x1, y0, y1)
    if (cls == 'h') return Cut(Int.MAX_VALUE, widestBarTop(rowInk(x0, x1), y0, y1), box)
    var x = x1; var y = y1
    if (final) y = emptiest(rowInk(x0, x1), y0, y1, FINAL_ROWS, true)
    val cols = colInk(y0, y)
    val stem = stemLeft(cols, x0, x1, y - y0, SIDE_COLS)
    x = if (stem >= 0) stem else emptiest(cols, x0, x1, SIDE_COLS)
    if (cls != 'v') y = barTop(rowInk(x0, x), y0, y)
    return Cut(x, if (cls == 'v' && !final) Int.MAX_VALUE else y, box)
}

/** Which pixels of a drawn syllable (`alpha`, w×h) belong to the initial consonant. The cut (initialCut) says roughly where the
 *  initial ends, but a vowel's small stroke (the tick of ㅓ, the stub of ㅗ) can poke across it, so a connected piece of ink is kept
 *  only when most of it lies inside the cut; a piece cut in two is judged as a whole. Faint edge pixels follow the ink they touch. */
fun initialMask(alpha: IntArray, w: Int, h: Int, cls: Char, final: Boolean): BooleanArray {
    val cut = initialCut(alpha, w, h, cls, final)
    fun inside(x: Int, y: Int) = x < cut.x && y < cut.y
    val label = IntArray(w * h) { -1 }
    val total = ArrayList<Int>(); val inn = ArrayList<Int>()
    val stack = ArrayDeque<Int>()
    for (i in 0 until w * h) {
        if (alpha[i] <= INK || label[i] >= 0) continue
        val id = total.size; total.add(0); inn.add(0)
        stack.add(i); label[i] = id
        while (stack.isNotEmpty()) {
            val j = stack.removeLast(); val x = j % w; val y = j / w
            total[id] = total[id] + 1; if (inside(x, y)) inn[id] = inn[id] + 1
            for (dy in -1..1) for (dx in -1..1) {
                val nx = x + dx; val ny = y + dy
                if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue
                val k = ny * w + nx
                if (alpha[k] > INK && label[k] < 0) { label[k] = id; stack.add(k) }
            }
        }
    }
    // A piece that touches its vowel (ㄱ above the bar of ㅜ) is mostly outside too, but then it is the bulk of what is inside.
    val insideAll = inn.sum()
    val keepId = total.indices.map { inn[it] * 2 > total[it] || inn[it] * 3 > insideAll }
    val mask = BooleanArray(w * h)
    for (y in 0 until h) for (x in 0 until w) {
        val i = y * w + x
        if (alpha[i] == 0 || !inside(x, y)) continue
        var id = label[i]
        var dy = -1
        while (id < 0 && dy <= 1) { var dx = -1; while (id < 0 && dx <= 1) { val nx = x + dx; val ny = y + dy; if (nx in 0 until w && ny in 0 until h) id = label[ny * w + nx]; dx++ }; dy++ }
        if (id >= 0 && keepId[id]) mask[i] = true
    }
    fun inkAt(x: Int, y: Int) = alpha[y * w + x] > INK
    val bw = cut.box[1] - cut.box[0]; val bh = cut.box[3] - cut.box[2]
    // The vowel's bar is not always level, so a few rows of it can lie above the cut row; they are a short run of ink standing on the
    // bar with nothing above it (a consonant touching the bar makes a longer run), and the faint edge row above the bar belongs to it too.
    if (cls != 'v' && cut.y != Int.MAX_VALUE && cut.y > 0) {
        val maxUp = maxOf(3, Math.round(bh * 0.08).toInt())
        for (x in 0 until minOf(w, cut.x)) {
            val i = (cut.y - 1) * w + x
            if (mask[i] && alpha[i] <= INK && alpha[i + w] > INK) mask[i] = false
            if (!inkAt(x, cut.y)) continue
            var n = 0
            while (n < maxUp + 1 && cut.y - 1 - n >= 0 && inkAt(x, cut.y - 1 - n)) n++
            if (n in 1..maxUp) for (k in 0..n) if (cut.y - 1 - k >= 0) mask[(cut.y - 1 - k) * w + x] = false
        }
    }
    // The stub that ㅗ (and ㅘ ㅙ ㅚ ㅛ) pushes up from the middle of its bar can touch the consonant above. It is a narrow run of ink at the
    // bar's centre, going up from the bar until the run widens (the consonant's own stroke), and it is taken off.
    if (cls != 'v' && cut.y != Int.MAX_VALUE) {
        val lim = minOf(w, cut.x)
        // The bar may be slanted, so its extent is taken from the widest of its first few rows rather than from the top one.
        var bl = lim; var br = -1
        for (y in cut.y until minOf(h, cut.y + 4)) {
            var l = lim; var r = -1
            for (x in 0 until lim) if (inkAt(x, y)) { l = minOf(l, x); r = maxOf(r, x) }
            if (r - l > br - bl) { bl = l; br = r }
        }
        fun runAt(y: Int, c: Int): IntArray? {
            if (!inkAt(c, y)) return null
            var a = c; var b = c
            while (a > 0 && inkAt(a - 1, y)) a--
            while (b < w - 1 && inkAt(b + 1, y)) b++
            return intArrayOf(a, b)
        }
        if (br >= 0) {
            // Rows where a slanted bar still reaches over a stub are skipped to find the stub's own width (and cleared with it). ㅛ ㅠ have
            // two stubs, so every column of the bar is tried.
            val maxUp = maxOf(3, Math.round(bh * 0.08).toInt()); val floor = maxOf(0, cut.y - Math.round(bh * 0.6).toInt())
            var c = bl
            while (c <= br) {
                var top = cut.y - 1; var first = runAt(top, c)
                while (first != null && first[1] - first[0] + 1 > bw * 0.2 && cut.y - 1 - top < maxUp) first = runAt(--top, c)
                if (first == null || first[1] - first[0] + 1 > bw * 0.2) { c++; continue }
                val sw = first[1] - first[0] + 1; val x0 = first[0] - 1; val x1 = first[1] + 1
                for (y in cut.y - 1 downTo top + 1) for (x in x0..x1) if (x in 0 until w) mask[y * w + x] = false
                for (y in top downTo floor) {
                    val r = runAt(y, c)
                    if (r == null || r[1] - r[0] + 1 > sw * 1.6 + 1) break
                    for (x in r[0] - 1..r[1] + 1) if (x in 0 until w) mask[y * w + x] = false
                }
                c = first[1] + 2
            }
        }
    }
    // The little tick that ㅓ ㅔ ㅕ ㅖ put against their first stem can touch the consonant. A row whose ink reaches the stem is cut back to
    // how far the consonant reaches in the nearest rows above and below that do not touch the stem (the larger of the two, so the
    // consonant is never clipped). With no such row, a short run that ends at the stem is taken to be the tick and its length is removed.
    if (cls != 'h' && cut.x != Int.MAX_VALUE) {
        fun touch1(y: Int) = y in 0 until h && inkAt(cut.x, y) && inkAt(cut.x - 1, y)
        fun touch(y: Int) = touch1(y - 1) || touch1(y) || touch1(y + 1) // the faint rows next to the tick belong to it
        fun edge(y: Int): Int { for (x in cut.x - 1 downTo 0) if (mask[y * w + x]) return x; return -1 }
        val reach = Math.round(bh * 0.3).toInt(); val maxRun = bw * 0.3; val tickLen = Math.round(bw * 0.2).toInt()
        for (y in 0 until minOf(h, cut.y)) {
            if (!touch(y)) continue
            var ref = -1
            for (d in intArrayOf(-1, 1)) for (k in 1..reach) {
                val yy = y + d * k
                if (yy < 0 || yy >= h) break
                if (touch(yy)) continue
                val e = edge(yy)
                if (e >= 0) { ref = maxOf(ref, e); break }
            }
            if (ref >= 0) { for (x in ref + 1 until cut.x) mask[y * w + x] = false; continue }
            var x = cut.x - 1
            while (x > 0 && inkAt(x - 1, y)) x--
            if (cut.x - x <= maxRun) for (k in maxOf(0, maxOf(x, cut.x - tickLen) - 1) until cut.x) mask[y * w + k] = false
        }
    }
    return mask
}

/** One slot of a hint: blank, an initial consonant of `glyph` (the whole syllable it is cut from), or text shown whole. */
sealed class HintSlot {
    object Blank : HintSlot()
    class Initial(val glyph: Char) : HintSlot()
    class Text(val text: String) : HintSlot()
}

/** An initial slot without its syllable (an old Worker) falls back to the jamo as text. */
fun hintSlots(hint: Hint): List<HintSlot> = hint.pattern.split(" ").mapIndexed { i, tok ->
    if (tok == "_") return@mapIndexed HintSlot.Blank
    val k = hint.initials.indexOf(i)
    val g = if (k >= 0) hint.glyphs.getOrNull(k)?.firstOrNull() else null
    if (g != null && vowelClass(g) != null) HintSlot.Initial(g) else HintSlot.Text(tok)
}

/** The initial consonant of `ch` as drawn in the whole syllable (position and shape kept), as a bitmap of the syllable's slot. `ox`/`oy`
 *  are where the syllable's centre and baseline sit inside the bitmap. */
private fun initialBitmap(ch: Char, sizePx: Float, ox: Float, oy: Float, side: Int, color: Int): ImageBitmap {
    val bmp = android.graphics.Bitmap.createBitmap(side, side, android.graphics.Bitmap.Config.ARGB_8888)
    val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        textSize = sizePx; this.color = android.graphics.Color.BLACK; typeface = android.graphics.Typeface.DEFAULT
        textAlign = android.graphics.Paint.Align.CENTER // centred like a whole syllable in its slot, so the initial lands where that syllable's would
    }
    android.graphics.Canvas(bmp).drawText(ch.toString(), ox, oy, paint)
    val px = IntArray(side * side); bmp.getPixels(px, 0, side, 0, 0, side, side)
    val alpha = IntArray(px.size) { px[it] ushr 24 }
    val mask = initialMask(alpha, side, side, vowelClass(ch)!!, hasFinal(ch))
    // Pixels are kept (not re-rendered), so the consonant is the very one the whole syllable has; only the colour is applied.
    val rgb = color and 0xffffff
    for (i in px.indices) px[i] = if (mask[i]) (alpha[i] shl 24) or rgb else 0
    bmp.setPixels(px, 0, side, 0, 0, side, side)
    return bmp.asImageBitmap()
}

/** The hint drawn as slots one syllable wide, so the slot count is the syllable count. It is a picture only: nothing in it is text
 *  that can be read out, selected or copied, and its description is the pattern (never the syllable behind an initial). */
@Composable
fun HintRow(hint: Hint, color: Color, modifier: Modifier = Modifier, textSize: Float = 34f) {
    val density = LocalDensity.current
    val sizePx = with(density) { textSize.sp.toPx() }
    val slots = remember(hint) { hintSlots(hint) }
    val cell = sizePx * 1.05f; val gap = sizePx * 0.3f; val height = sizePx * 1.5f; val baseline = sizePx * 1.2f
    val argb = android.graphics.Color.argb(255, (color.red * 255).toInt(), (color.green * 255).toInt(), (color.blue * 255).toInt())
    val initials = remember(hint, sizePx, argb) {
        val side = Math.ceil(sizePx * 1.6).toInt(); val ox = sizePx * 0.8f; val oy = sizePx * 1.2f
        slots.mapIndexed { i, s -> if (s is HintSlot.Initial) i to initialBitmap(s.glyph, sizePx, ox, oy, side, argb) else null }.filterNotNull().toMap()
    }
    val ox = sizePx * 0.8f; val oy = sizePx * 1.2f
    Row(modifier.clearAndSetSemantics { contentDescription = "Hint: ${hint.pattern}" }, horizontalArrangement = androidx.compose.foundation.layout.Arrangement.spacedBy(with(density) { gap.toDp() })) {
        slots.forEachIndexed { i, s ->
            Canvas(Modifier.width(with(density) { cell.toDp() }).height(with(density) { height.toDp() })) {
                when (s) {
                    is HintSlot.Blank -> drawRect(color, Offset(cell * 0.12f, baseline + sizePx * 0.06f), Size(cell * 0.76f, maxOf(2f, sizePx * 0.07f)))
                    is HintSlot.Initial -> drawImage(initials.getValue(i), Offset(cell / 2 - ox, baseline - oy))
                    is HintSlot.Text -> drawIntoCanvas {
                        val p = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { setTextSize(sizePx); setColor(argb); setTextAlign(android.graphics.Paint.Align.CENTER) }
                        it.nativeCanvas.drawText(s.text, cell / 2, baseline, p)
                    }
                }
            }
        }
    }
}
