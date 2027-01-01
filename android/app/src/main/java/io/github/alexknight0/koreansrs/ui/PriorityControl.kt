package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** "Priority 7" (with a small "auto" while the value is the computed default) and ten chips 1..10 in two rows, one tap each; "Auto" puts it back
 *  to the computed default. Never a dialog and never in the way: ignoring it costs nothing. [onSet] gets 1..10, or null for Auto.
 *  [collapsible] (the word popup, where room is short): only the label row and "Change" show; Change opens the chips. [canReset] false
 *  (a separate meaning has no automatic reset): no "Auto". */
@Composable
fun PriorityControl(lemma: String, value: Int, source: String?, onSet: (Int?) -> Unit, modifier: Modifier = Modifier, collapsible: Boolean = false, canReset: Boolean = true) {
    var open by remember(lemma) { mutableStateOf(!collapsible) }
    Column(modifier.fillMaxWidth().testTag("prio-$lemma"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("Priority $value", Modifier.testTag("prio-label-$lemma"), fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium)
            if (source == "auto") Text("auto", Modifier.testTag("prio-auto-$lemma"), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Box(Modifier.weight(1f))
            if (source == "user" && canReset && open) TextButton({ onSet(null) }, Modifier.testTag("prio-reset-$lemma")) { Text("Auto") }
            if (collapsible) TextButton({ open = !open }, Modifier.testTag("prio-change-$lemma")) { Text(if (open) "Done" else "Change") }
        }
        if (open) PriorityChips(lemma, value, onSet)
    }
}

/** The ten chips 1..10 in two rows (tags `prio-<lemma>-<n>`), one tap each. */
@Composable
fun PriorityChips(lemma: String, value: Int, onSet: (Int?) -> Unit) {
    for (rowStart in listOf(1, 6)) {
        Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (n in rowStart until rowStart + 5) {
                val on = n == value
                val shape = RoundedCornerShape(10.dp)
                Box(
                    Modifier.weight(1f).height(40.dp).clip(shape).background(if (on) Pal.a2.copy(alpha = 0.25f) else Color.Transparent)
                        .border(1.dp, if (on) Pal.accentText else Pal.line, shape).clickable { onSet(n) }.testTag("prio-$lemma-$n"),
                    contentAlignment = Alignment.Center,
                ) { Text("$n", fontWeight = if (on) FontWeight.Bold else FontWeight.Normal, color = if (on) Pal.accentText else MaterialTheme.colorScheme.onSurface) }
            }
        }
    }
}

/** Sort-by-priority and the three band chips of the Words page (only when the Worker sends priorities). */
@Composable
fun PriorityBar(sort: Boolean, band: String?, onSort: () -> Unit, onBand: (String) -> Unit, enabled: Boolean) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).testTag("words-prio-bar"), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        @Composable fun chip(on: Boolean, label: String, tag: String, click: () -> Unit) {
            val shape = RoundedCornerShape(50)
            val sel = on && enabled
            Text(label, Modifier.clip(shape).background(if (sel) Pal.a2.copy(alpha = 0.25f) else Color.Transparent).border(1.dp, if (sel) Pal.accentText else Pal.line, shape)
                .clickable(onClick = click).padding(horizontal = 12.dp, vertical = 6.dp).testTag(tag), style = MaterialTheme.typography.bodyMedium, maxLines = 1)
        }
        chip(sort, "Sort by priority", "words-sort-prio", onSort)
        for (b in PRIORITY_BANDS) chip(band == b.id, b.label, "words-band-${b.id}") { onBand(b.id) }
    }
}
