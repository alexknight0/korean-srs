package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.draw.clip
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.SplitFixRequest

/**
 * "Fix word split" (listening answer): every space-delimited chunk of the sentence is drawn as its characters with a
 * toggle between neighbours; characters that are joined (one tinted block) are one word, whose lemma can be edited
 * (발 + 밑 -> 발밑). Save sends the changed chunks to the Worker (online only), which applies the fix to every sentence with the
 * same chunk. "Reset to default" per chunk goes back to Kiwi's split.
 */
@Composable
fun SplitFixDialog(c: Controller, p: Prompt, onClose: () -> Unit) {
    val sid = p.sentenceId ?: return
    // One editor per chunk of 2+ characters (a single character has nothing to join).
    val edits = remember(sid, p.segs) { chunksOf(p.ko).filter { it.end - it.start >= 2 }.map { SplitEdit(it, p.segs) } }
    var tick by remember { mutableIntStateOf(0) } // bumped on every edit, so the editors (plain objects) are drawn again
    var resets by remember { mutableStateOf(setOf<String>()) } // chunks to go back to Kiwi's split
    var gen by remember { mutableIntStateOf(0) } // bumped on a reset: the typed words are forgotten
    var error by remember { mutableStateOf<String?>(null) }
    tick.let { }
    val problem = edits.firstNotNullOfOrNull { e -> if (e.dirty) e.problem()?.let { "${e.chunk.core}: $it" } else null }
    AlertDialog(
        containerColor = Pal.sheet,
        onDismissRequest = { if (!c.splitBusy) onClose() },
        title = { Text("Fix word split") },
        text = {
            tick // (read here too: the editors are plain objects, an edit bumps it)
            Column(Modifier.verticalScroll(rememberScrollState()).testTag("split-dialog"), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Text("Tap between two characters to join or split them. Joined characters are one word.", style = MaterialTheme.typography.bodySmall, color = Pal.sub)
                for (e in edits) {
                    Column(Modifier.testTag("split-chunk-${e.chunk.core}"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        ChunkRow(e, tick) { i -> e.toggle(i); resets = resets - e.chunk.core; tick++ }
                        for (run in e.runs().filter { it.edited }) {
                            LemmaField(e, run, gen) { e.setLemma(run, it); resets = resets - e.chunk.core; tick++ }
                        }
                        TextButton({ e.reset(); resets = resets + e.chunk.core; gen++; tick++ }, Modifier.testTag("split-reset")) { Text("Reset to default") }
                    }
                }
                (error ?: problem)?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("split-error")) }
            }
        },
        confirmButton = {
            TextButton({
                val reqs = ArrayList<SplitFixRequest>(); val cores = ArrayList<String>()
                for (e in edits) when {
                    e.dirty -> { reqs.add(SplitFixRequest(sid, e.toSegs())); cores.add(e.chunk.core) }
                    e.chunk.core in resets -> { reqs.add(SplitFixRequest(sid, null, at = listOf(e.chunk.start, e.chunk.end))); cores.add(e.chunk.core) }
                }
                if (reqs.isEmpty()) onClose()
                else c.saveSplitFix(reqs, cores) { err -> if (err == null) onClose() else error = err }
            }, Modifier.testTag("split-save"), enabled = problem == null && !c.splitBusy) { Text(if (c.splitBusy) "Saving…" else "Save") }
        },
        dismissButton = { TextButton(onClose, Modifier.testTag("split-cancel"), enabled = !c.splitBusy) { Text("Cancel") } },
    )
}

/** The word of a joined run, editable. Keeps its own text while typing (an IME composing Korean must not be rewritten). */
@Composable
private fun LemmaField(e: SplitEdit, run: SplitRun, gen: Int, onChange: (String) -> Unit) {
    var t by remember(e, run.a, run.b, gen) { mutableStateOf(run.lemma) }
    OutlinedTextField(t, { t = it; onChange(it.trim()) }, Modifier.fillMaxWidth().testTag("split-lemma"), singleLine = true, label = { Text("Word for ${e.text(run)}") })
}

/** The characters of one chunk in a scrolling row: a tinted block is a word (its "·" joints join characters), a "│" between blocks is a split. Tap a joint to toggle. */
@Composable
private fun ChunkRow(e: SplitEdit, @Suppress("UNUSED_PARAMETER") tick: Int, toggle: (Int) -> Unit) { // (tick: the editor is a plain object, a new value redraws)
    val tint = MaterialTheme.colorScheme.primary.copy(alpha = 0.18f)
    val plain = MaterialTheme.colorScheme.surfaceContainerHigh
    val runs = e.runs()
    Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
        runs.forEachIndexed { n, run ->
            Row(Modifier.clip(RoundedCornerShape(10.dp)).background(if (run.lemma.isNotBlank()) tint else plain), verticalAlignment = Alignment.CenterVertically) {
                for (i in run.a until run.b) {
                    Box(Modifier.height(52.dp).width(36.dp), contentAlignment = Alignment.Center) {
                        Text(e.chunk.core[i].toString(), fontSize = 24.sp, fontWeight = FontWeight.Bold)
                    }
                    if (i < run.b - 1) Box(Modifier.height(52.dp).width(14.dp).clickable { toggle(i) }.testTag("split-toggle-$i"), contentAlignment = Alignment.Center) {
                        Text("·", color = Pal.sub, fontSize = 16.sp)
                    }
                }
            }
            if (n < runs.size - 1) Box(Modifier.height(52.dp).width(18.dp).clickable { toggle(run.b - 1) }.testTag("split-toggle-${run.b - 1}"), contentAlignment = Alignment.Center) {
                Text("│", color = Pal.sub, fontSize = 18.sp)
            }
        }
    }
}
