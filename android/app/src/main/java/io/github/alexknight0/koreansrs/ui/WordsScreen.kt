package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.TextButton
import io.github.alexknight0.koreansrs.model.DeleteInfo
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalUriHandler
import io.github.alexknight0.koreansrs.model.SyncInfo
import kotlinx.coroutines.delay
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Loaded
import io.github.alexknight0.koreansrs.model.WordCard
import io.github.alexknight0.koreansrs.model.WordRow
import io.github.alexknight0.koreansrs.model.WordsPage

/** "New", "Learning", "Review" or "Relearning" for a card state number of GET /words. */
fun cardStateLabel(state: Int): String = when (state) { 0 -> "New"; 1 -> "Learning"; 2 -> "Review"; 3 -> "Relearning"; else -> "?" }

/** When a card is next due, relative to [now] (ms): "not started", "due now", "in 25 min", "in 5 h", "in 3 d". */
fun dueText(card: WordCard, now: Long): String {
    val due = card.due ?: return "not started"
    val ms = due - now
    return when {
        ms <= 0 -> "due now"
        ms < 3_600_000 -> "in ${maxOf(1, ms / 60_000)} min"
        ms < 86_400_000 -> "in ${ms / 3_600_000} h"
        else -> "in ${ms / 86_400_000} d"
    }
}

/** The rough day a queued word comes up: "today", "tomorrow", "in 3 days (2026-12-27)"; empty when the server has no estimate. */
fun etaText(etaDays: Int?, etaDay: String?): String = when {
    etaDays == null -> ""
    etaDays <= 0 -> "today"
    etaDays == 1 -> "tomorrow"
    else -> "in $etaDays days" + (etaDay?.let { " ($it)" } ?: "")
}

/** The reason a word is in Problems / Waiting, or the badge on a studied word. */
fun issueText(issue: String?): String = when (issue) {
    "suspended" -> "Suspended"
    "no_cards" -> "No cards yet (run malmun-sync)"
    "no_sentences" -> "No sentences yet"
    "few_sentences" -> "Too few valid sentences (needs 3)"
    "sentences_failed" -> "Sentence generation failed"
    else -> ""
}

/** "14 sentences" / "1 sentence", plus what is wrong with some: "2 without audio, 1 bad". */
fun sentenceText(w: WordRow): String {
    val s = w.sentences
    val head = "${s.withAudio} ${if (s.withAudio == 1) "sentence" else "sentences"} with audio"
    val extra = listOfNotNull(s.withoutAudio.takeIf { it > 0 }?.let { "$it without audio" }, s.bad.takeIf { it > 0 }?.let { "$it bad" })
    return if (extra.isEmpty()) head else "$head, ${extra.joinToString(", ")}"
}

/** Where a word in Up next / Waiting stands: "#4 in the queue, today". */
fun queueText(w: WordRow): String {
    val pos = w.queuePosition ?: return ""
    val eta = etaText(w.etaDays, w.etaDay)
    return "#$pos in the new-card queue" + if (eta.isNotEmpty()) ", $eta" else ""
}

private fun kindLabel(kind: String) = kind.replaceFirstChar { it.uppercase() }

/** The lines of the delete confirm: what will be lost (same wording as the website). */
fun deleteLines(info: DeleteInfo): List<String> {
    fun n(count: Int, one: String, many: String = one + "s") = "$count ${if (count == 1) one else many}"
    val parts = listOfNotNull(
        info.cards.takeIf { it > 0 }?.let { n(it, "card") },
        info.reviews.takeIf { it > 0 }?.let { n(it, "review") },
        info.sentences.takeIf { it > 0 }?.let { n(it, "sentence") + if (info.audio > 0) " with audio" else "" },
    )
    return buildList {
        add(if (parts.isEmpty()) "It has no cards or reviews in Malmun yet." else "You will lose ${parts.joinToString(", ")}, and the review history and stats for it.")
        if (info.variants.isNotEmpty()) add("Its separate ${if (info.variants.size == 1) "meaning goes" else "meanings go"} too: ${info.variants.joinToString(", ") { it.gloss ?: it.key }}.")
        if (info.inVocab) add("It is also removed from your vocabulary, so Smarter Subtitles and the dictionary stop marking it.")
        add("This can't be undone.")
    }
}

/** Words the vocab API has as learning, in four groups. Tap a word for Move to front / Suspend. */
@Composable
fun WordsScreen(c: Controller) {
    var open by rememberSaveable { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxSize()) {
        BackRow(c, "Words")
        c.wordsNote?.let { Text(it, Modifier.padding(horizontal = 16.dp).testTag("words-note"), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
        when (val w = c.words) {
            Loaded.Loading -> Text("Loading…", Modifier.padding(16.dp))
            is Loaded.Failed -> Text(w.message, Modifier.padding(16.dp).testTag("words-error"), color = MaterialTheme.colorScheme.error)
            is Loaded.Ok -> WordsBody(c, w.value, open) { open = if (open == it) null else it }
        }
    }
    c.deleteAsk?.let { info ->
        val name = info.base ?: info.lemma
        AlertDialog(
            onDismissRequest = { c.cancelDelete() },
            modifier = Modifier.testTag("delete-confirm"),
            title = { Text("Delete “$name”${if (info.base != null) " (separate meaning: ${info.senseGloss ?: info.english})" else ""}?") },
            text = { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) { for (l in deleteLines(info)) Text(l, style = MaterialTheme.typography.bodyMedium) } },
            confirmButton = { TextButton({ c.confirmDelete() }, Modifier.testTag("delete-confirm-yes"), enabled = !c.deleteBusy) { Text("Delete", color = MaterialTheme.colorScheme.error, fontWeight = FontWeight.Bold) } },
            dismissButton = { TextButton({ c.cancelDelete() }, Modifier.testTag("delete-confirm-no"), enabled = !c.deleteBusy) { Text("Cancel") } },
        )
    }
}

@Composable
private fun WordsBody(c: Controller, p: WordsPage, open: String?, toggle: (String) -> Unit) {
    val sections = listOf(
        Triple("Studying now", p.studying, "Cards started: each card's state and when it is next due."),
        Triple("Up next", p.next, "Waiting for a new-card slot (${p.newLeft} left today, ${p.newPerDay} a day). The day is an estimate."),
        Triple("Waiting for sentences", p.waiting, "No cards or no sentences yet."),
        Triple("Problems", p.problems, "Suspended, or sentences failed / too few."),
    )
    // Auto refresh while a run is running; this screen leaves the composition when the user goes elsewhere, which stops it.
    val running = p.sync?.running == true
    LaunchedEffect(running) { while (running) { delay(4000); c.loadWords() } }
    LazyColumn(Modifier.fillMaxSize().testTag("words-list"), contentPadding = androidx.compose.foundation.layout.PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        p.sync?.let { s -> item(key = "run") { RunPanel(c, s, p.now) } }
        item { Text("${p.counts.learningInVocab} words are marked learning.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        for ((title, list, sub) in sections) {
            item(key = "h-$title") {
                Column(Modifier.padding(top = 8.dp).testTag("words-h-$title")) {
                    Text("$title (${list.size})", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    Text(sub, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (list.isEmpty()) Text("None.", style = MaterialTheme.typography.bodySmall)
                }
            }
            items(list, key = { "$title-${it.lemma}" }) { w -> WordItem(c, w, p.now, open == w.lemma) { toggle(w.lemma) } }
        }
    }
}

/** The newest generation run: state, source, start, duration, done/planned, Log link, error, Run now. */
@Composable
private fun RunPanel(c: Controller, s: SyncInfo, now: Long) {
    val r = s.run
    val uri = LocalUriHandler.current
    val dark = isSystemInDarkTheme()
    val chipColor = when (r?.state) { "running" -> Pal.accentText; "done" -> CountColors.review(dark); "failed" -> MaterialTheme.colorScheme.error; else -> MaterialTheme.colorScheme.onSurfaceVariant }
    Card(
        Modifier.fillMaxWidth().testTag("words-run"),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(containerColor = Color.Transparent),
        border = androidx.compose.foundation.BorderStroke(1.dp, Pal.line),
    ) {
        Column(
            Modifier.background(androidx.compose.ui.graphics.Brush.linearGradient(listOf(Pal.a2.copy(alpha = 0.22f), Pal.card))).padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(runChipText(r), Modifier.testTag("words-run-state"), color = chipColor, fontWeight = FontWeight.Bold)
                if (r != null) Text(runSourceText(r), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                r?.runUrl?.let { url -> Text("Log", Modifier.clickable { uri.openUri(url) }.testTag("words-run-log"), color = Pal.accentText, style = MaterialTheme.typography.bodyMedium) }
                Spacer(Modifier.weight(1f))
                Button({ c.runSyncNow() }, Modifier.testTag("words-run-now"), enabled = !s.running) { Text("Run now") }
            }
            if (r != null) Text(runInfoText(r, now), Modifier.testTag("words-run-info"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (r?.state == "failed" && !r.error.isNullOrBlank()) Text(r.error, Modifier.testTag("words-run-error"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
    }
}

@Composable
private fun WordItem(c: Controller, w: WordRow, now: Long, expanded: Boolean, onTap: () -> Unit) {
    val dark = isSystemInDarkTheme()
    val busy = c.wordBusy == w.lemma
    Card(
        Modifier.fillMaxWidth().testTag("word-row-${w.lemma}").clickable(onClick = onTap),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(containerColor = Pal.card),
        border = androidx.compose.foundation.BorderStroke(1.dp, Pal.line),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(w.base ?: w.lemma, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                if (w.english.isNotBlank()) Text(w.english, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
            }
            Text(sentenceText(w), style = MaterialTheme.typography.bodySmall)
            if (w.base != null) Text("separate meaning: ${w.senseGloss ?: w.english}", Modifier.testTag("word-sense-${w.lemma}"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            for (card in w.cards) {
                val col = when (card.state) { 0 -> CountColors.new(dark); 2 -> CountColors.review(dark); else -> CountColors.learning(dark) }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("${kindLabel(card.kind)}:", style = MaterialTheme.typography.bodyMedium)
                    Text(cardStateLabel(card.state), color = col, fontWeight = FontWeight.Bold, style = MaterialTheme.typography.bodyMedium)
                    Text("· ${dueText(card, now)}", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            w.gen?.let { g -> Text(genText(g), Modifier.testTag("word-gen-${w.lemma}"), style = MaterialTheme.typography.bodyMedium, color = if (g.stage == "failed") MaterialTheme.colorScheme.error else Pal.accentText) }
            queueText(w).takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = CountColors.new(dark)) }
            issueText(w.issue).takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error) }
            if (expanded) {
                val suspended = w.state == "suspended"
                Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (w.inMalmun && !suspended) Button({ c.wordFront(w.lemma) }, Modifier.weight(1f).testTag("word-front"), enabled = !busy) { Text("Move to front") }
                    if (w.inMalmun) OutlinedButton({ c.wordSuspend(w.lemma, !suspended) }, Modifier.weight(1f).testTag("word-suspend"), enabled = !busy) { Text(if (suspended) "Unsuspend" else "Suspend") }
                    if (!w.inMalmun) Text("Not in Malmun yet: run malmun-sync to make its cards.", style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                }
                val offline = c.online == false || c.wordsNote?.startsWith("Can't reach") == true
                OutlinedButton({ c.askDelete(w.lemma) }, Modifier.fillMaxWidth().testTag("word-delete-${w.lemma}"), enabled = !busy && !offline,
                    border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.error)) {
                    Text("Delete", color = MaterialTheme.colorScheme.error)
                }
                if (offline) Text("Deleting needs a connection.", Modifier.testTag("word-delete-offline"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}
