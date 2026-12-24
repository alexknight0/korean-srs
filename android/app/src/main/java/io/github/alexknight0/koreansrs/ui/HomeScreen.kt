package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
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

/** Anki-style count colours (new blue, learning red, review green), softer than Anki's. */
object CountColors {
    fun new(dark: Boolean) = if (dark) Color(0xFF8DB4E6) else Color(0xFF4A7FC1)
    fun learning(dark: Boolean) = if (dark) Color(0xFFE7A09A) else Color(0xFFC05A52)
    fun review(dark: Boolean) = if (dark) Color(0xFF97CFA4) else Color(0xFF4F9562)
}

private data class ModeRow(val key: String, val title: String, val sub: String, val icon: String, val from: Color, val to: Color)

private val MODES = listOf(
    ModeRow("all", "Mixed", "Spelling and listening", "✦", Color(0xFF4D6D8F), Color(0xFF3F8A8C)),
    ModeRow("spelling", "Spelling", "See the English, type the Korean", "가", Color(0xFFB9825A), Color(0xFFB3666C)),
    ModeRow("listening", "Listening", "Hear it, check you understood", "♪", Color(0xFF4F8A6C), Color(0xFF4B8AA0)),
    ModeRow("handsfree", "Hands-free", "Listening, controlled by your voice", "◉", Color(0xFF5A7F5E), Color(0xFF3F8A8C)),
)

/** The start screen, like Anki's deck list: today's progress, one card per way of studying with its counts, a few numbers, Words, Stats and Options. */
@Composable
fun HomeScreen(c: Controller) {
    LaunchedEffect(Unit) { c.loadOverview() }
    val ov = c.overview
    val p = Pal
    val dark = p.dark
    val startHandsFree = rememberHandsFreeStarter(c)
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 4.dp, top = 16.dp, bottom = 4.dp), verticalAlignment = Alignment.Bottom) {
            Text("Malmun", fontSize = 28.sp, fontWeight = FontWeight.ExtraBold,
                style = androidx.compose.ui.text.TextStyle(brush = Brush.horizontalGradient(if (dark) listOf(Color(0xFFF0F1F4), Color(0xFF8FB7CF)) else listOf(p.ink, Color(0xFF4D7A95)))))
            Text(" 말문", fontSize = 24.sp, fontWeight = FontWeight.SemiBold, color = p.sub, modifier = Modifier.padding(start = 6.dp))
            Spacer(Modifier.weight(1f))
            if (ov != null && ov.streakDays > 0) Text("${ov.streakDays}-day streak", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = p.sub, modifier = Modifier.testTag("home-streak"))
        }
        if (ov != null) {
            val total = ov.reviewsDoneToday + ov.remainingToday
            val frac = if (total > 0) ov.reviewsDoneToday.toFloat() / total else 1f
            Column(Modifier.fillMaxWidth().cardLook(p).padding(horizontal = 18.dp, vertical = 14.dp).testTag("home-today")) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Row {
                        Text("${ov.reviewsDoneToday} of $total", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = p.ink)
                        Text(" done today", fontSize = 14.sp, color = p.sub, modifier = Modifier.padding(top = 1.dp))
                    }
                    if (ov.remainingToday > 0) Text("~${ov.minutesLeft} min left", fontSize = 14.sp, color = p.sub)
                }
                Box(Modifier.padding(top = 10.dp).fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(p.soft)) {
                    Box(Modifier.fillMaxWidth(frac).height(6.dp).background(Brush.horizontalGradient(listOf(p.a1, p.a2, Color(0xFF7FB8A4)))))
                }
            }
        }
        if (c.hf.on) HandsFreeHomeBanner(c)
        for (m in MODES) {
            val counts = when (m.key) { "spelling" -> ov?.modes?.spelling; "listening", "handsfree" -> ov?.modes?.listening; else -> ov?.modes?.all }
            val last = c.mode == m.key
            val shape = RoundedCornerShape(20.dp)
            val bg = if (last) Modifier.background(Brush.linearGradient(listOf(Color(0x294D6D8F), Color(0x1A3F8A8C))), shape).border(1.dp, Color(0x734D7896), shape)
            else Modifier.cardLook(p, shape)
            Row(Modifier.fillMaxWidth().clip(shape).then(bg).clickable { if (m.key == "handsfree") startHandsFree() else c.startMode(m.key) }.padding(horizontal = 16.dp, vertical = 18.dp).testTag("home-${m.key}"),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Box(Modifier.size(42.dp).background(Brush.linearGradient(listOf(m.from, m.to)), RoundedCornerShape(12.dp)), contentAlignment = Alignment.Center) {
                    Text(m.icon, fontSize = 19.sp, fontWeight = FontWeight.Bold, color = Color.White)
                }
                Column(Modifier.weight(1f)) {
                    Text(m.title, fontSize = 18.sp, fontWeight = FontWeight.Bold, color = p.ink)
                    Text(m.sub, fontSize = 12.sp, color = p.sub, modifier = Modifier.padding(top = 3.dp))
                }
                CountsRow(counts, dark)
            }
        }
        c.overviewNote?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = p.sub, modifier = Modifier.testTag("home-note")) }
        if (ov != null) Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val rate = ov.retention30d.rate
            for ((v, label) in listOf(ov.known.toString() to "known words", "${ov.introducedToday}/${ov.newLimit}" to "new today", (rate?.let { "${Math.round(it * 100)}%" } ?: "–") to "retention")) {
                Column(Modifier.weight(1f).padding(vertical = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(v, fontSize = 19.sp, fontWeight = FontWeight.Bold, color = p.ink)
                    Text(label, fontSize = 12.sp, color = p.sub, textAlign = TextAlign.Center)
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((label, tag, screen) in listOf(Triple("Words", "home-words", Screen.WORDS), Triple("Stats", "home-stats", Screen.STATS), Triple("Options", "home-settings", Screen.SETTINGS))) {
                val shape = RoundedCornerShape(14.dp)
                Box(Modifier.weight(1f).clip(shape).cardLook(p, shape).clickable { c.open(screen) }.padding(13.dp).testTag(tag), contentAlignment = Alignment.Center) {
                    Text(label, fontWeight = FontWeight.SemiBold, color = p.ink)
                }
            }
        }
    }
}

@Composable
private fun CountsRow(c: ModeCounts?, dark: Boolean) {
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        for ((n, col) in listOf((c?.new) to CountColors.new(dark), (c?.learning) to CountColors.learning(dark), (c?.review) to CountColors.review(dark))) {
            Text(n?.toString() ?: "–", color = col, fontSize = 18.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.End, modifier = Modifier.widthIn(min = 16.dp))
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
