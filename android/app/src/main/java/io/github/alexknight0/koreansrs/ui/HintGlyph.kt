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
    for (i in Math.floor(from + (to - from) * win.first).toInt() until to) if (counts[i] >= zone * 0.9) return i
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
    // The little tick that ㅓ ㅔ ㅕ ㅖ put against their first stem can touch the consonant's columns. A short run of ink that ends at
    // the stem is the tick (or the tick plus a wall of the consonant), so the tick's length is taken off the stem's side in every row.
    if (cls != 'h' && cut.x != Int.MAX_VALUE) {
        val bw = cut.box[1] - cut.box[0]
        val maxRun = bw * 0.3; val tickLen = Math.round(bw * 0.2).toInt()
        for (y in 0 until minOf(h, cut.y)) {
            if (alpha[y * w + cut.x] <= INK || alpha[y * w + cut.x - 1] <= INK) continue
            var x = cut.x - 1
            while (x > 0 && alpha[y * w + x - 1] > INK) x--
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
 *  are where the syllable's left edge and baseline sit inside the bitmap. */
private fun initialBitmap(ch: Char, sizePx: Float, ox: Float, oy: Float, side: Int, color: Int): ImageBitmap {
    val bmp = android.graphics.Bitmap.createBitmap(side, side, android.graphics.Bitmap.Config.ARGB_8888)
    val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        textSize = sizePx; this.color = android.graphics.Color.BLACK; typeface = android.graphics.Typeface.DEFAULT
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
        val side = Math.ceil(sizePx * 1.6).toInt(); val ox = sizePx * 0.3f; val oy = sizePx * 1.2f
        slots.mapIndexed { i, s -> if (s is HintSlot.Initial) i to initialBitmap(s.glyph, sizePx, ox, oy, side, argb) else null }.filterNotNull().toMap()
    }
    val ox = sizePx * 0.3f; val oy = sizePx * 1.2f
    Row(modifier.clearAndSetSemantics { contentDescription = "Hint: ${hint.pattern}" }, horizontalArrangement = androidx.compose.foundation.layout.Arrangement.spacedBy(with(density) { gap.toDp() })) {
        slots.forEachIndexed { i, s ->
            Canvas(Modifier.width(with(density) { cell.toDp() }).height(with(density) { height.toDp() })) {
                when (s) {
                    is HintSlot.Blank -> drawRect(color, Offset(cell * 0.12f, baseline + sizePx * 0.06f), Size(cell * 0.76f, maxOf(2f, sizePx * 0.07f)))
                    is HintSlot.Initial -> drawImage(initials.getValue(i), Offset(-ox + (cell - sizePx) / 2, baseline - oy))
                    is HintSlot.Text -> drawIntoCanvas {
                        val p = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { setTextSize(sizePx); setColor(argb); setTextAlign(android.graphics.Paint.Align.CENTER) }
                        it.nativeCanvas.drawText(s.text, cell / 2, baseline, p)
                    }
                }
            }
        }
    }
}
