package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.background
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp

/** Colours of the card types and card counts (same hues as the website's --t-* variables). */
object TypeColors {
    fun of(name: String, dark: Boolean): Color = when (name) {
        "learning" -> if (dark) Color(0xFF8DB4E6) else Color(0xFF4A7FC1)
        "young" -> if (dark) Color(0xFF97CFA4) else Color(0xFF6BB383)
        "mature" -> if (dark) Color(0xFF4FAE98) else Color(0xFF2F7F6A)
        "relearning" -> if (dark) Color(0xFFE7A09A) else Color(0xFFC05A52)
        "new" -> if (dark) Color(0xFF9AA7E6) else Color(0xFF7B8FD6)
        else -> if (dark) Color(0xFF6D7280) else Color(0xFFA3A8B3) // suspended
    }
}

/** Stacked bars: each column is a list of segment values, bottom segment first. */
@Composable
fun StackedBars(columns: List<List<Float>>, colors: List<Color>, modifier: Modifier = Modifier, height: Int = 110, tag: String? = null) {
    val max = (columns.maxOfOrNull { it.sum() } ?: 0f).coerceAtLeast(1e-6f)
    val grid = Pal.line
    Canvas(modifier.fillMaxWidth().height(height.dp).let { if (tag != null) it.testTag(tag) else it }) {
        val n = columns.size.coerceAtLeast(1)
        val gap = 2.dp.toPx().coerceAtMost(size.width / n / 3)
        val w = (size.width - gap * (n - 1)) / n
        drawLine(grid, Offset(0f, size.height), Offset(size.width, size.height), 1.dp.toPx())
        columns.forEachIndexed { i, col ->
            var y = size.height
            val x = i * (w + gap)
            col.forEachIndexed { j, v ->
                if (v <= 0f) return@forEachIndexed
                val h = v / max * (size.height - 2.dp.toPx())
                val top = y - h
                drawRoundRect(
                    Brush.verticalGradient(listOf(colors[j].copy(alpha = 0.95f), colors[j].copy(alpha = 0.7f)), startY = top, endY = y),
                    Offset(x, top), Size(w, h), CornerRadius(w.coerceAtMost(3.dp.toPx())),
                )
                y = top
            }
        }
    }
}

/** Single-series bars (histograms, future due). */
@Composable
fun SimpleBars(values: List<Int>, color: Color, modifier: Modifier = Modifier, height: Int = 100) =
    StackedBars(values.map { listOf(it.toFloat()) }, listOf(color), modifier, height)

/** Small captions under a chart: label at the start, middle and end. */
@Composable
fun ChartAxis(left: String, mid: String? = null, right: String, modifier: Modifier = Modifier) {
    val small = MaterialTheme.typography.bodySmall
    val c = Pal.sub
    Row(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(left, style = small, color = c)
        if (mid != null) Text(mid, style = small, color = c)
        Text(right, style = small, color = c)
    }
}

/** Colour dots with names under a chart. */
@Composable
fun Legend(items: List<Pair<String, Color>>) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        for ((name, c) in items) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Box(Modifier.size(8.dp).background(c, CircleShape))
            Text(name, style = MaterialTheme.typography.bodySmall, color = Pal.sub)
        }
    }
}

/** A year of days as a calendar heatmap, one column per week (Monday first). [levels] is oldest first and ends today. */
@Composable
fun Heatmap(levels: List<Int>, firstWeekday: Int, modifier: Modifier = Modifier) {
    val base = Pal.a1
    val dark = Pal.dark
    val empty = if (dark) Color(0x14FFFFFF) else Color(0x143C465A)
    val weeks = (levels.size + firstWeekday + 6) / 7
    Canvas(modifier.fillMaxWidth().aspectRatio(weeks / 7f).testTag("heatmap")) {
        val gap = 2.dp.toPx()
        val cell = (size.width - gap * (weeks - 1)) / weeks
        levels.forEachIndexed { i, l ->
            val idx = i + firstWeekday
            val col = idx / 7; val row = idx % 7
            val color = if (l == 0) empty else base.copy(alpha = 0.25f + 0.19f * l)
            drawRoundRect(color, Offset(col * (cell + gap), row * (cell + gap)), Size(cell, cell), CornerRadius(cell / 4))
        }
    }
}

/** A ring split into [parts] (value, colour); a grey ring when everything is zero. */
@Composable
fun Donut(parts: List<Pair<Int, Color>>, modifier: Modifier = Modifier) {
    val total = parts.sumOf { it.first }
    val track = Pal.line
    Canvas(modifier.size(120.dp).testTag("donut")) {
        val stroke = 18.dp.toPx()
        val d = size.minDimension - stroke
        val tl = Offset(stroke / 2, stroke / 2)
        if (total == 0) { drawArc(track, 0f, 360f, false, tl, Size(d, d), style = Stroke(stroke)); return@Canvas }
        var start = -90f
        for ((v, c) in parts) {
            if (v <= 0) continue
            val sweep = v.toFloat() / total * 360f
            val gapDeg = if (parts.count { it.first > 0 } > 1) 1.5f else 0f
            drawArc(c, start + gapDeg / 2, (sweep - gapDeg).coerceAtLeast(0.5f), false, tl, Size(d, d), style = Stroke(stroke, cap = StrokeCap.Butt))
            start += sweep
        }
    }
}
