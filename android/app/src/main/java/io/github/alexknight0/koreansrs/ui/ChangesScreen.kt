package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Screen
import io.github.alexknight0.koreansrs.model.ChangeEntry

/** Every automatic status change (demotions and promotions) with why, newest first; filters; Revert per row. Reached from the Words page. */
@Composable
fun ChangesScreen(c: Controller) {
    var asking by remember { mutableStateOf<ChangeEntry?>(null) }
    val now = System.currentTimeMillis()
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton({ c.open(Screen.WORDS) }, Modifier.testTag("back")) { Text("‹ Words") }
            Text("Changes", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, textAlign = androidx.compose.ui.text.style.TextAlign.End)
        }
        LazyColumn(Modifier.fillMaxSize().testTag("changes-list"), contentPadding = androidx.compose.foundation.layout.PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item(key = "top") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Words Malmun moved between known and learning by itself, and why. Revert puts the old status back.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((id, label) in CHANGE_FILTERS) {
                            val on = c.changesKind == id
                            val shape = RoundedCornerShape(50)
                            Text(label, Modifier.clip(shape).background(if (on) Pal.a2.copy(alpha = 0.25f) else Color.Transparent).border(1.dp, if (on) Pal.accentText else Pal.line, shape)
                                .clickable { c.pickChangesKind(id) }.padding(horizontal = 12.dp, vertical = 6.dp).testTag("changes-chip-$id"), style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                    c.changesError?.let { Text(it, Modifier.testTag("changes-error"), color = MaterialTheme.colorScheme.error) }
                }
            }
            if (c.changes.isEmpty()) item(key = "empty") {
                Text(if (c.changesLoading) "Loading…" else "Nothing yet.", Modifier.padding(8.dp).testTag("changes-empty"), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            items(c.changes, key = { it.id }) { ch -> ChangeRow(ch, now) { asking = ch } }
            if (c.changesMore) item(key = "more") {
                OutlinedButton({ c.loadChanges(false) }, Modifier.fillMaxWidth().testTag("changes-more"), enabled = !c.changesLoading) { Text("Show older") }
            }
        }
    }
    asking?.let { ch ->
        val name = ch.lemma.substringBefore('#')
        AlertDialog(
            onDismissRequest = { asking = null },
            modifier = Modifier.testTag("revert-confirm"),
            title = { Text("Set $name back to ${ch.from ?: "unknown"}?") },
            confirmButton = { TextButton({ c.revertChange(ch.id); asking = null }, Modifier.testTag("revert-confirm-yes")) { Text("Revert", fontWeight = FontWeight.Bold) } },
            dismissButton = { TextButton({ asking = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun ChangeRow(ch: ChangeEntry, now: Long, onRevert: () -> Unit) {
    val dark = androidx.compose.foundation.isSystemInDarkTheme()
    val demotion = ch.kind == "demotion"
    val tint = if (demotion) CountColors.learning(dark) else CountColors.review(dark)
    Card(
        Modifier.fillMaxWidth().testTag("change-${ch.id}"),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = Color.Transparent),
        border = BorderStroke(1.dp, Pal.line),
    ) {
        Column(
            Modifier.background(Brush.linearGradient(listOf(tint.copy(alpha = if (ch.undoneAt != null) 0.06f else 0.16f), Pal.card))).padding(horizontal = 12.dp, vertical = 9.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(ch.lemma.substringBefore('#'), fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text(changeArrow(ch), color = tint, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium)
                Text(agoText(ch.at, now), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = androidx.compose.ui.text.style.TextAlign.End)
            }
            Text(ch.why, Modifier.testTag("change-why-${ch.id}"), style = MaterialTheme.typography.bodyMedium)
            if (ch.undoneAt != null) Text("Reverted", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (canRevert(ch)) OutlinedButton(onRevert, Modifier.testTag("change-revert-${ch.id}")) { Text("Revert") }
        }
    }
}
