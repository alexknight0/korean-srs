package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Loaded
import io.github.alexknight0.koreansrs.Screen
import io.github.alexknight0.koreansrs.model.Stats

@Composable
fun StatsScreen(c: Controller) {
    LaunchedEffect(Unit) { if (c.screen == Screen.STATS && c.stats is Loaded.Loading) c.loadStats() }
    Column(Modifier.fillMaxSize()) { BackRow(c, "Stats")
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        when (val s = c.stats) {
            Loaded.Loading -> Text("Loading…")
            is Loaded.Failed -> Text(s.message, color = MaterialTheme.colorScheme.error)
            is Loaded.Ok -> StatsBody(s.value)
        }
    }
    }
}

@Composable
private fun Tile(label: String, value: Int, modifier: Modifier) {
    Card(modifier) { Column(Modifier.padding(12.dp)) { Text(value.toString(), style = MaterialTheme.typography.headlineMedium); Text(label, style = MaterialTheme.typography.bodySmall) } }
}

@Composable
private fun StatsBody(s: Stats) {
    Column(Modifier.testTag("tiles"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (row in listOf(
            listOf("Due now" to s.due.now, "Due today" to s.due.today),
            listOf("Known words" to s.known, "Learning words" to s.learning),
            listOf("Words in Malmun" to s.totals.words, "Need sentences" to s.needsSentences),
        )) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { for ((l, v) in row) Tile(l, v, Modifier.weight(1f)) }
    }
    Text("Reviews per day (30 days)", style = MaterialTheme.typography.titleMedium)
    val max = maxOf(1, s.reviewsPerDay.maxOfOrNull { it.reviews } ?: 1)
    Row(Modifier.fillMaxWidth().height(100.dp).testTag("bars"), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.Bottom) {
        s.reviewsPerDay.forEachIndexed { i, d ->
            val last = i == s.reviewsPerDay.lastIndex
            Box(Modifier.weight(1f).fillMaxHeight(maxOf(0.01f, d.reviews.toFloat() / max))
                .background(if (last) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.primary))
        }
    }
    Text("Sentences ready for learning words", style = MaterialTheme.typography.titleMedium)
    if (s.sentencePool.isEmpty()) Text("No learning words have sentences yet.")
    else for (p in s.sentencePool) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) { Text(p.lemma); Text(p.sentences.toString()) }
}
