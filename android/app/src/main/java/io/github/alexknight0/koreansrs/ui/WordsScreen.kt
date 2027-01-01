package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.clickable
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.OutlinedTextField
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalUriHandler
import io.github.alexknight0.koreansrs.model.SyncInfo
import kotlinx.coroutines.delay
import androidx.compose.runtime.Composable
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

/** Where a word in New (cards created / under creation / not created) stands: "#4 in the queue, today". */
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

/** Words the vocab API has as learning: a donut and chips on top, a search box, one compact list. Tap a word for its detail. */
@Composable
fun WordsScreen(c: Controller) {
    Column(Modifier.fillMaxSize()) {
        BackRow(c, "Words")
        c.wordsNote?.let { Text(it, Modifier.padding(horizontal = 16.dp).testTag("words-note"), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
        when (val w = c.words) {
            Loaded.Loading -> Text("Loading…", Modifier.padding(16.dp))
            is Loaded.Failed -> Text(w.message, Modifier.padding(16.dp).testTag("words-error"), color = MaterialTheme.colorScheme.error)
            is Loaded.Ok -> WordsBody(c, w.value)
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

/** The short text at the end of a row: the nearest due ("3d", "now"), the queue place or a reason. */
fun shortWhere(w: WordRow, now: Long): String {
    if (w.issue == "suspended") return "paused"
    val due = w.cards.filter { it.state != 0 }.mapNotNull { it.due }
    if (due.isNotEmpty()) {
        val ms = due.min() - now
        return when {
            ms <= 0 -> "now"
            ms < 3_600_000 -> "${maxOf(1, (ms + 30_000) / 60_000)}m"
            ms < 86_400_000 -> "${(ms + 1_800_000) / 3_600_000}h"
            else -> "${(ms + 43_200_000) / 86_400_000}d"
        }
    }
    if (w.issue == "no_cards") return "no cards"
    return w.queuePosition?.let { "#$it" } ?: ""
}

/** How often the Words screen refreshes while a run is running. */
private const val WORDS_POLL_MS = 10_000L

@Composable
private fun WordsBody(c: Controller, p: WordsPage) {
    val dark = isSystemInDarkTheme()
    val counts = segmentCounts(p)
    val searching = c.wordsQuery.isNotBlank()
    val prios = hasPriorities(p)
    val rows = filterRows(p, c.wordsSegment, c.wordsQuery, if (prios) c.wordsBand else null, prios && c.wordsSortPriority)
    val listState = rememberLazyListState()
    // Auto refresh while a run is running and the app is in the foreground (each refresh reads D1: the free plan's daily read budget);
    // this screen leaves the composition when the user goes elsewhere, which stops it.
    val running = p.sync?.running == true
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(running, lifecycleOwner) {
        if (running) lifecycleOwner.repeatOnLifecycle(Lifecycle.State.RESUMED) { while (true) { delay(WORDS_POLL_MS); c.loadWords() } }
    }
    val jump = c.wordsJump
    LaunchedEffect(jump, rows.size) {
        if (jump == null) return@LaunchedEffect
        val i = rows.indexOfFirst { it.row.lemma == jump }
        if (i >= 0) { listState.animateScrollToItem(i + 1); c.clearWordsJump() }
    }
    LazyColumn(Modifier.fillMaxSize().testTag("words-list"), state = listState,
        contentPadding = androidx.compose.foundation.layout.PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        item(key = "top") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${p.counts.learningInVocab} learning in your vocab · ${p.newLeft} new cards left today", Modifier.testTag("words-summary"),
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                p.sync?.let { s -> RunPanel(c, s, p.now) }
                WordsSummary(c, counts, dark)
                WordsChips(c, counts, searching, dark)
                if (prios) PriorityBar(c.wordsSortPriority, c.wordsBand, { c.toggleSortPriority() }, { c.pickBand(it) }, !searching)
                OutlinedTextField(
                    value = c.wordsQuery, onValueChange = { c.searchWords(it) }, singleLine = true,
                    modifier = Modifier.fillMaxWidth().testTag("words-search"),
                    placeholder = { Text("Search a word, meaning or English") },
                    trailingIcon = { if (c.wordsQuery.isNotEmpty()) TextButton({ c.searchWords("") }, Modifier.testTag("words-search-clear")) { Text("✕") } },
                    shape = RoundedCornerShape(14.dp),
                )
                val seg = c.wordsSegment
                Text(
                    when { searching -> "${rows.size} ${if (rows.size == 1) "match" else "matches"} for “${c.wordsQuery.trim()}”"; seg != null -> "${rows.size} ${segmentLabel(seg).lowercase()}"; else -> "${rows.size} words" },
                    Modifier.testTag("words-count"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        if (rows.isEmpty()) item(key = "empty") {
            Text(if (searching) "No word matches “${c.wordsQuery.trim()}”. It may not be learning in your vocab yet." else "Nothing here.", Modifier.padding(8.dp).testTag("words-empty"), color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        items(rows, key = { it.row.lemma }) { e -> WordItem(c, p, e, p.now, e.row.lemma in c.wordsOpen, searching, prios) { c.toggleWordOpen(e.row.lemma) } }
    }
}

/** The donut (tap a slice to filter) with its legend (tap an entry to filter). */
@Composable
private fun WordsSummary(c: Controller, counts: Map<String, Int>, dark: Boolean) {
    val total = counts.getValue("total")
    val sel = c.wordsSegment.takeIf { c.wordsQuery.isBlank() }
    val arcs = donutArcs(WORD_SEGMENTS.map { it.id to counts.getValue(it.id) })
    val track = Pal.line
    val ink = MaterialTheme.colorScheme.onSurface
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        Modifier.fillMaxWidth().cardLook(Pal, RoundedCornerShape(16.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.size(124.dp), contentAlignment = Alignment.Center) {
            Canvas(Modifier.fillMaxSize().testTag("words-donut").pointerInput(arcs) {
                detectTapGestures { pos ->
                    val cx = size.width / 2f; val cy = size.height / 2f
                    val dx = pos.x - cx; val dy = pos.y - cy
                    val dist = Math.hypot(dx.toDouble(), dy.toDouble())
                    if (dist < size.width * 0.5 * 0.42 || dist > size.width * 0.5 * 1.05) return@detectTapGestures
                    arcAt(arcs, Math.atan2(dx.toDouble(), -dy.toDouble()))?.let { c.pickSegment(it) }
                }
            }) {
                val stroke = 20.dp.toPx()
                val d = size.minDimension - stroke
                val tl = Offset(stroke / 2, stroke / 2)
                if (arcs.isEmpty()) drawArc(track, 0f, 360f, false, tl, Size(d, d), style = Stroke(stroke))
                for (a in arcs) {
                    val gap = if (arcs.size > 1) 1.5f else 0f
                    val start = -90f + Math.toDegrees(a.start).toFloat() + gap / 2
                    val sweep = (Math.toDegrees(a.end - a.start).toFloat() - gap).coerceAtLeast(0.5f)
                    val col = SegColors.of(a.seg, dark).copy(alpha = if (sel != null && sel != a.seg) 0.28f else 1f)
                    drawArc(col, start, sweep, false, tl, Size(d, d), style = Stroke(stroke, cap = StrokeCap.Butt))
                }
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text("${sel?.let { counts.getValue(it) } ?: total}", Modifier.testTag("words-donut-total"), fontSize = 24.sp, fontWeight = FontWeight.Bold, color = ink)
                Text(sel?.let { segmentLabel(it).lowercase() } ?: "words", fontSize = 11.sp, color = sub)
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            for (sg in WORD_SEGMENTS) {
                val on = sel == sg.id
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(if (on) Pal.a2.copy(alpha = 0.22f) else Color.Transparent)
                        .clickable { c.pickSegment(sg.id) }.padding(horizontal = 6.dp, vertical = 5.dp).testTag("words-legend-${sg.id}"),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(Modifier.size(10.dp).clip(CircleShape).background(SegColors.of(sg.id, dark)))
                    Text(sg.label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                    Text("${counts.getValue(sg.id)}", fontWeight = FontWeight.Bold, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}

/** Filter chips in one scrolling row: All plus a chip per segment ("New (cards not created)" = learning in the vocab but waiting for cards or sentences). */
@Composable
private fun WordsChips(c: Controller, counts: Map<String, Int>, searching: Boolean, dark: Boolean) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((id, label) in listOf("all" to "All") + WORD_SEGMENTS.map { it.id to it.label }) {
            val on = !searching && (if (id == "all") c.wordsSegment == null else c.wordsSegment == id)
            val shape = RoundedCornerShape(50)
            Row(
                Modifier.clip(shape).background(if (on) Pal.a2.copy(alpha = 0.25f) else Color.Transparent).border(1.dp, if (on) Pal.accentText else Pal.line, shape)
                    .clickable { if (id == "all") c.pickSegment(null) else c.pickSegment(id) }.padding(horizontal = 12.dp, vertical = 6.dp).testTag("words-chip-$id"),
                horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                if (id != "all") Box(Modifier.size(8.dp).clip(CircleShape).background(SegColors.of(id, dark)))
                Text(label, style = MaterialTheme.typography.bodyMedium, maxLines = 1)
                Text("${counts.getValue(if (id == "all") "total" else id)}", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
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
            if (r != null) runErrorText(r)?.let { Text(it, Modifier.testTag("words-run-error"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
private fun CardBadge(card: WordCard, dark: Boolean) {
    // A card turned off by hand ("spelling off") shows as "S off" in grey.
    if (card.suspended) { SpellingOffBadge(card.kind); return }
    val col = when (card.state) { 0 -> CountColors.new(dark); 2 -> CountColors.review(dark); else -> CountColors.learning(dark) }
    val short = when (card.state) { 1 -> " Lrn"; 2 -> " Rev"; 3 -> " Rel"; else -> "" }
    Text("${if (card.kind == "spelling") "S" else "L"}$short", Modifier.border(1.dp, col, RoundedCornerShape(5.dp)).padding(horizontal = 4.dp, vertical = 1.dp),
        color = col, fontSize = 11.sp, fontWeight = FontWeight.Bold, maxLines = 1)
}

/** "S off": the word's spelling card is turned off (only its listening card is practised). */
@Composable
private fun SpellingOffBadge(kind: String = "spelling") {
    val col = MaterialTheme.colorScheme.onSurfaceVariant
    Text("${if (kind == "spelling") "S" else "L"} off", Modifier.border(1.dp, col, RoundedCornerShape(5.dp)).padding(horizontal = 4.dp, vertical = 1.dp).testTag("badge-spelling-off"),
        color = col, fontSize = 11.sp, fontWeight = FontWeight.Bold, maxLines = 1)
}

@Composable
private fun WordItem(c: Controller, p: WordsPage, e: WordEntry, now: Long, expanded: Boolean, searching: Boolean, showPrio: Boolean, onTap: () -> Unit) {
    val w = e.row
    val dark = isSystemInDarkTheme()
    val busy = c.wordBusy == w.lemma
    Card(
        Modifier.fillMaxWidth().testTag("word-row-${w.lemma}").clickable(onClick = onTap),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(containerColor = Pal.card),
        border = androidx.compose.foundation.BorderStroke(1.dp, Pal.line),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 7.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.size(9.dp).clip(CircleShape).background(SegColors.of(e.segment, dark)))
                Text(w.base ?: w.lemma, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 1)
                val en = if (w.base != null) "(${w.senseGloss ?: w.english})" else w.english
                Text(en, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                for (card in w.cards) CardBadge(card, dark)
                if (w.spellingOff && w.cards.none { it.kind == "spelling" }) SpellingOffBadge() // (an older Worker lists no card for it)
                if (showPrio && w.learnPriority != null) Text("P${w.learnPriority}", Modifier.clip(RoundedCornerShape(8.dp)).background(Pal.a2.copy(alpha = 0.25f)).padding(horizontal = 5.dp).testTag("word-prio-${w.lemma}"),
                    color = Pal.accentText, fontSize = 11.sp, fontWeight = FontWeight.Bold, maxLines = 1)
                Text(shortWhere(w, now), Modifier.widthIn(min = 28.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = androidx.compose.ui.text.style.TextAlign.End)
            }
            if (searching) Text(whereText(e, now), Modifier.padding(start = 15.dp).testTag("word-where-${w.lemma}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            // A word the newest run failed on says why right in the list, without opening it.
            wordFailText(w.gen)?.let { Text(it, Modifier.padding(start = 15.dp).testTag("word-fail-${w.lemma}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            if (expanded) {
                Column(Modifier.padding(start = 15.dp, top = 4.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    if (w.base != null) {
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("separate meaning of", Modifier.testTag("word-sense-${w.lemma}"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(w.base, Modifier.clickable { c.jumpToWord(w.base) }.testTag("word-base-link-${w.lemma}"), style = MaterialTheme.typography.bodyMedium, color = Pal.accentText, fontWeight = FontWeight.Bold)
                            Text(": ${w.senseGloss ?: w.english}", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    Text(sentenceText(w), style = MaterialTheme.typography.bodySmall)
                    for (card in w.cards.filter { it.suspended }) Text("${kindLabel(card.kind)}: off", Modifier.testTag("word-card-off-${w.lemma}"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (w.spellingOff && w.cards.none { it.kind == "spelling" }) Text("Spelling: off", Modifier.testTag("word-card-off-${w.lemma}"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    for (card in w.cards.filter { !it.suspended }) {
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
                    SensesBlock(c, p, w)
                }
                // The same non-blocking control as after adding a word. A separate meaning has one of its own but no automatic reset.
                if (showPrio && w.learnPriority != null) PriorityControl(w.lemma, w.learnPriority, w.prioritySource, { c.wordPriority(w.lemma, it) }, Modifier.padding(top = 6.dp), canReset = w.base == null)
                val suspended = w.state == "suspended"
                Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (w.inMalmun && !suspended) Button({ c.wordFront(w.lemma) }, Modifier.weight(1f).testTag("word-front"), enabled = !busy) { Text("Move to front") }
                    if (w.inMalmun) OutlinedButton({ c.wordSuspend(w.lemma, !suspended) }, Modifier.weight(1f).testTag("word-suspend"), enabled = !busy) { Text(if (suspended) "Unsuspend" else "Suspend") }
                    if (!w.inMalmun) Text("Not in Malmun yet: run malmun-sync to make its cards.", style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                }
                if (w.inMalmun && !suspended) OutlinedButton({ c.wordSpellingOff(w.lemma, !w.spellingOff) }, Modifier.fillMaxWidth().testTag("word-spelling"), enabled = !busy) {
                    Text(if (w.spellingOff) "Turn spelling on" else "Turn spelling off")
                }
                val offline = c.online == false || c.wordsNote?.startsWith("Can't reach") == true || c.wordsNote?.startsWith("Cloudflare") == true
                OutlinedButton({ c.askDelete(w.lemma) }, Modifier.fillMaxWidth().testTag("word-delete-${w.lemma}"), enabled = !busy && !offline,
                    border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.error)) {
                    Text("Delete", color = MaterialTheme.colorScheme.error)
                }
                if (offline) Text("Deleting needs a connection.", Modifier.testTag("word-delete-offline"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/** " · 92% of use" after a sense's sentence count; a sense under 10% is not written for any more (same 10 as the Worker and tools). */
internal fun shareNote(share: Int?): String = if (share == null) "" else " · $share% of use${if (share < 10) ", no new sentences" else ""}"

/** Small "Senses" block of a word's detail: sentences per sense of a spread word, or the separate meanings (variants) of a base word. */
@Composable
private fun SensesBlock(c: Controller, p: WordsPage, w: WordRow) {
    val variants = if (w.base == null) (p.studying + p.next + p.waiting + p.problems).filter { it.base == w.lemma } else emptyList()
    // The word's meanings by lemma (the info route): with them each meaning can be learned on its own ("Learn this meaning").
    if (w.base == null) LaunchedEffect(w.lemma) { c.loadWordInfo(w.lemma) }
    val info = c.wordInfo[w.lemma]?.takeIf { w.base == null }
    // A spread word lists its own senses; any other word with several meanings lists the dictionary's.
    val glosses = w.senses?.items?.map { it.gloss } ?: info?.meanings?.map { it.g }.orEmpty().takeIf { it.size > 1 }.orEmpty()
    val rows = senseRows(glosses, info?.variants.orEmpty(), remote = info != null).associateBy { it.gloss }
    if (w.senses == null && variants.isEmpty() && glosses.isEmpty()) return
    var stopping by remember { mutableStateOf<Pair<String, String>?>(null) }
    stopping?.let { (key, gloss) -> StopMeaningDialog(c, key, gloss) { stopping = null } }
    Column(Modifier.testTag("word-senses"), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text("SENSES", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val s = w.senses
        if (s != null) {
            for (i in s.items) {
                Text("${i.gloss}: ${i.n} ${if (i.n == 1) "sentence" else "sentences"}, ${i.audio} with audio${shareNote(i.share)}", Modifier.testTag("word-sense-${i.gloss}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                rows[i.gloss]?.let { MeaningActions(c, w.lemma, i.gloss, "", "", it.action) { key -> stopping = key to i.gloss } }
            }
            if (s.unassigned.n > 0) Text("unassigned (older sentences): ${s.unassigned.n}, ${s.unassigned.audio} with audio", Modifier.testTag("word-sense-unassigned"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else for (g in glosses) {
            Text(g, Modifier.testTag("word-meaning-$g"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            rows[g]?.let { MeaningActions(c, w.lemma, g, "", "", it.action) { key -> stopping = key to g } }
        }
        for (v in variants) {
            val gloss = v.senseGloss ?: v.english
            val cards = v.cards.joinToString(", ") { "${if (it.kind == "spelling") "S" else "L"} ${cardStateLabel(it.state)}" }.ifEmpty { "no cards" }
            Text("separate: $gloss · $cards · ${v.sentences.servable} sent.", Modifier.clickable { c.jumpToWord(v.lemma) }.testTag("word-sense-$gloss"), style = MaterialTheme.typography.bodySmall, color = Pal.accentText)
        }
    }
}
