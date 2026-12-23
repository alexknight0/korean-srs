package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Screen
import io.github.alexknight0.koreansrs.model.ModeCounts

/** Anki-style count colours: new blue, learning red, review green. */
object CountColors {
    fun new(dark: Boolean) = if (dark) Color(0xFF64B5F6) else Color(0xFF1565C0)
    fun learning(dark: Boolean) = if (dark) Color(0xFFEF9A9A) else Color(0xFFC62828)
    fun review(dark: Boolean) = if (dark) Color(0xFF81C784) else Color(0xFF2E7D32)
}

private val MODES = listOf(
    Triple("all", "Mixed", "Spelling and listening cards together"),
    Triple("spelling", "Spelling", "See the English, type the Korean"),
    Triple("listening", "Listening", "Hear sentences, check you understood"),
)

/** The start screen, like Anki's deck list: one row per way of studying with its counts, today's numbers, Stats and Options. */
@Composable
fun HomeScreen(c: Controller) {
    LaunchedEffect(Unit) { c.loadOverview() }
    val ov = c.overview
    val dark = isSystemInDarkTheme()
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Malmun 말문", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 4.dp, bottom = 4.dp))
        for ((key, title, sub) in MODES) {
            val counts = when (key) { "spelling" -> ov?.modes?.spelling; "listening" -> ov?.modes?.listening; else -> ov?.modes?.all }
            val last = c.mode == key
            val colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh)
            val border = if (last) BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.6f)) else null
            Card({ c.startMode(key) }, Modifier.fillMaxWidth().testTag("home-$key"), shape = RoundedCornerShape(16.dp), colors = colors, border = border) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 18.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(title, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                        Text(sub, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    CountsRow(counts, dark)
                }
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Text("New", color = CountColors.new(dark), style = MaterialTheme.typography.labelMedium)
            Text(" · ", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text("Learning", color = CountColors.learning(dark), style = MaterialTheme.typography.labelMedium)
            Text(" · ", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text("Review", color = CountColors.review(dark), style = MaterialTheme.typography.labelMedium)
        }
        c.overviewNote?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("home-note")) }
        if (ov != null) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((v, label) in listOf(ov.wordsReviewedToday.toString() to "reviewed today", ov.known.toString() to "known words", "${ov.introducedToday}/${ov.newLimit}" to "new today")) {
                OutlinedCard(Modifier.weight(1f)) {
                    Column(Modifier.fillMaxWidth().padding(vertical = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(v, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                        Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
                    }
                }
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton({ c.open(Screen.WORDS) }, Modifier.weight(1f).testTag("home-words")) { Text("Words") }
            OutlinedButton({ c.open(Screen.STATS) }, Modifier.weight(1f).testTag("home-stats")) { Text("Stats") }
            OutlinedButton({ c.open(Screen.SETTINGS) }, Modifier.weight(1f).testTag("home-settings")) { Text("Options") }
        }
    }
}

@Composable
private fun CountsRow(c: ModeCounts?, dark: Boolean) {
    Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
        for ((n, col) in listOf((c?.new) to CountColors.new(dark), (c?.learning) to CountColors.learning(dark), (c?.review) to CountColors.review(dark))) {
            Text(n?.toString() ?: "–", color = col, fontSize = 19.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.End, modifier = Modifier.widthIn(min = 18.dp))
        }
    }
}

/** A small "‹ Home" row for the screens below home (Back does the same). */
@Composable
fun BackRow(c: Controller, title: String) {
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        androidx.compose.material3.TextButton({ c.open(Screen.HOME) }, Modifier.testTag("back")) { Text("‹ Home") }
        Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f), textAlign = TextAlign.End)
    }
}
