package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material.icons.filled.Check
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.clickable
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Phase
import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.HanjaSpelling
import io.github.alexknight0.koreansrs.model.Meaning
import io.github.alexknight0.koreansrs.model.segAt
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.WordDelay
import io.github.alexknight0.koreansrs.model.WordInfo
import io.github.alexknight0.koreansrs.typein.DiffOp
import io.github.alexknight0.koreansrs.typein.Op
import io.github.alexknight0.koreansrs.typein.TypeIn

/** "10m", "5h", "3d" for a time span in ms (button labels). */
fun spanLabel(ms: Long): String {
    val m = maxOf(1L, Math.round(ms / 60_000.0))
    return when {
        m < 60 -> "${m}m"
        m < 60 * 24 -> "${Math.round(m / 60.0)}h"
        else -> "${Math.round(m / 1440.0)}d"
    }
}

private enum class Confirm { SUSPEND, KNOWN }

@Composable
fun ReviewScreen(c: Controller) {
    val r = c.rev
    val card = r.card
    var confirm by remember { mutableStateOf<Confirm?>(null) }
    Column(Modifier.fillMaxSize()) {
        ModeRow(c)
        TopRow(c, card, onConfirm = { confirm = it })
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                r.loading -> Text("Loading cards…", Modifier.padding(24.dp))
                card == null -> DoneView(c)
                card.kind == "spelling" -> SpellingView(c, card)
                else -> ListeningView(c, card)
            }
        }
        // Keyboard space kept free on listening cards in All mode so nothing jumps when the next spelling card brings it up.
        val imeNow = WindowInsets.ime.getBottom(LocalDensity.current)
        val reserve = reservedImeSpace(c.mode, card?.isListening == true, c.device?.imeHeightPx ?: 0, imeNow)
        if (reserve > 0) Spacer(Modifier.height(with(LocalDensity.current) { reserve.toDp() }).testTag("ime-reserve"))
    }
    confirm?.let { which ->
        val lemma = card?.lemma ?: ""
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(if (which == Confirm.KNOWN) "Mark $lemma as known?" else "Suspend $lemma?") },
            text = { Text(if (which == Confirm.KNOWN) "Both its cards are removed from your reviews." else "It stops appearing and is marked ignored.") },
            confirmButton = {
                TextButton({ confirm = null; c.wordAction(if (which == Confirm.KNOWN) "known" else "suspend") }, Modifier.testTag("confirm-ok")) { Text("OK") }
            },
            dismissButton = { TextButton({ confirm = null }) { Text("Cancel") } },
        )
    }
}

/** All / Spelling / Listening: which kind of card to study right now. */
@Composable
private fun ModeRow(c: Controller) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((m, label) in listOf("all" to "All", "spelling" to "Spelling", "listening" to "Listening")) {
            FilterChip(c.mode == m, { c.setMode(m) }, { Text(label) }, Modifier.weight(1f).testTag("mode-$m"))
        }
    }
}

@Composable
private fun TopRow(c: Controller, card: Card?, onConfirm: (Confirm) -> Unit) {
    val counts = remember(c.ss, c.mode) { io.github.alexknight0.koreansrs.session.Session(c.ss).also { it.mode = c.mode }.counts() }
    val pending = c.ss.events.size + c.ss.ops.size
    var menu by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("${counts.new} new · ${counts.learning} learning · ${counts.review} review", Modifier.weight(1f).testTag("counts"), style = MaterialTheme.typography.labelLarge)
        val label = when {
            c.online == false && pending > 0 -> "Offline, $pending queued"
            c.online == false -> "Offline"
            pending > 0 -> "$pending queued"
            else -> "Synced"
        }
        AssistChip(onClick = { c.sync() }, label = { Text(label, Modifier.testTag("sync-chip")) })
        IconButton({ c.undo() }, enabled = c.ss.history.isNotEmpty(), modifier = Modifier.testTag("undo")) { Icon(Icons.AutoMirrored.Filled.Undo, "Undo") }
        Box {
            IconButton({ menu = true }, Modifier.testTag("menu")) { Icon(Icons.Filled.MoreVert, "More") }
            DropdownMenu(menu, { menu = false }) {
                DropdownMenuItem({ Text("Undo") }, { menu = false; c.undo() }, enabled = c.ss.history.isNotEmpty())
                if (card?.isListening == true) DropdownMenuItem({ Text("Bad sentence") }, { menu = false; c.badSentence() }, Modifier.testTag("bad"))
                DropdownMenuItem({ Text("Suspend word") }, { menu = false; onConfirm(Confirm.SUSPEND) }, enabled = card != null)
                DropdownMenuItem({ Text("I know this word") }, { menu = false; onConfirm(Confirm.KNOWN) }, enabled = card != null)
            }
        }
    }
}

@Composable
private fun DoneView(c: Controller) {
    val m = c.ss.meta
    val step = m?.settings?.extraNewStep ?: 10
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (m == null) {
            Text("No cards yet", style = MaterialTheme.typography.headlineSmall)
            Text(if (c.rev.offlineEmpty) "Can't reach the server and nothing is saved on this phone." else "Nothing to study right now.")
            Button({ c.manualRefresh() }, Modifier.testTag("refresh")) { Text("Try again") }
            return@Column
        }
        val k = m.counts
        Text("All done for now", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.testTag("done"))
        val lines = buildList {
            if (k.newLeft == 0) add("You've done today's new cards.")
            if (k.needsSentences > 0) add("${k.needsSentences} listening card${if (k.needsSentences == 1) " is" else "s are"} waiting for sentences.")
        }
        Text(lines.joinToString(" ").ifEmpty { "Come back when more cards are due." })
        Text("Due later: ${k.review} review, ${k.learning} learning.", style = MaterialTheme.typography.bodySmall)
        Button({ c.extraNew() }, Modifier.fillMaxWidth().testTag("extra")) { Text("Study $step more new cards") }
        FilledTonalButton({ c.manualRefresh() }, Modifier.fillMaxWidth().testTag("refresh")) { Text("Check for more") }
    }
}

@Composable
private fun SpellingView(c: Controller, card: Card) {
    val r = c.rev
    val p = card.prompt
    var text by remember(card.id, card.reps) { mutableStateOf("") }
    val focus = remember { FocusRequester() }
    val answered = r.phase == Phase.ANSWERED
    // The field stays composed for the whole card (and the next spelling card), so the keyboard never goes away and comes back.
    LaunchedEffect(card.id, card.reps) { runCatching { focus.requestFocus() } }
    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Spelling", style = MaterialTheme.typography.labelMedium)
            Text(p.english ?: card.english ?: "", fontSize = 30.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("prompt-en"))
            // The hint is only needed while typing; hiding it once answered leaves room for the verdict above the keyboard.
            p.hint?.pattern?.takeIf { it.isNotEmpty() && !answered }?.let {
                Text(it, fontSize = 34.sp, fontFamily = FontFamily.Monospace, letterSpacing = 4.sp, modifier = Modifier.testTag("hint"))
            }
            if (answered) {
                val ops = TypeIn.diff(r.typed, p.ko)
                val tint = if (r.correct) DiffColors.correct.copy(alpha = 0.16f) else androidx.compose.ui.graphics.Color.Transparent
                val ok = if (r.correct) DiffColors.correct else null
                Column(Modifier.fillMaxWidth().background(tint, RoundedCornerShape(16.dp)).padding(if (r.correct) 16.dp else 0.dp).testTag("answer-area"), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (r.correct) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Icon(Icons.Filled.Check, null, tint = DiffColors.correct, modifier = Modifier.size(36.dp))
                        Text("Correct", Modifier.testTag("verdict"), color = DiffColors.correct, fontSize = 32.sp, fontWeight = FontWeight.Bold)
                    } else Text(if (r.typed.isNotEmpty()) "Not quite" else "Answer", modifier = Modifier.testTag("verdict"),
                        style = MaterialTheme.typography.labelLarge, color = if (r.typed.isNotEmpty()) MaterialTheme.colorScheme.error else androidx.compose.ui.graphics.Color.Unspecified)
                    if (r.typed.isNotEmpty()) Text(diffText(ops, typedSide = true, okColor = ok), fontSize = 26.sp, modifier = Modifier.testTag("diff-typed"))
                    Text(diffText(ops, typedSide = false, okColor = ok), fontSize = 26.sp, modifier = Modifier.testTag("diff-answer"))
                }
                p.origin?.let { Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("origin")) }
            }
        }
        if (answered) RatingRow(c, card, suggested = if (r.correct) 3 else 1)
        Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                if (answered) r.typed else text, { if (!answered) text = it }, Modifier.weight(1f).focusRequester(focus).testTag("typed"), singleLine = true,
                textStyle = MaterialTheme.typography.titleLarge, label = { Text("Type the Korean word") },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, autoCorrectEnabled = false),
                // Done checks the card; once answered it rates it (Good when right, else Again).
                keyboardActions = KeyboardActions(onDone = { if (answered) c.rate(if (r.correct) 3 else 1) else c.check(text) }),
            )
            if (!answered) Button({ c.check(text) }, Modifier.testTag("check")) { Text("Check") }
        }
    }
}

/** The typed answer (wrong/extra coloured) or the correct answer (missing coloured), one coloured span per syllable. */
private fun diffText(ops: List<DiffOp>, typedSide: Boolean, okColor: androidx.compose.ui.graphics.Color? = null) = buildAnnotatedString {
    for (o in ops) {
        val t = if (typedSide) o.typed else o.answer
        if (t.isEmpty()) continue
        val style = when (o.op) {
            Op.OK -> if (okColor != null) SpanStyle(color = okColor) else SpanStyle()
            Op.WRONG, Op.EXTRA -> if (typedSide) SpanStyle(color = DiffColors.wrong, textDecoration = TextDecoration.LineThrough) else SpanStyle(color = DiffColors.missing)
            Op.MISSING -> SpanStyle(color = DiffColors.missing, textDecoration = TextDecoration.Underline)
        }
        withStyle(style) { append(t) }
    }
}

@Composable
private fun ListeningView(c: Controller, card: Card) {
    val r = c.rev
    val p = card.prompt
    var sel by remember(card.id) { mutableStateOf<String?>(null) }
    sel?.let { lemma -> p.words[lemma]?.let { WordSheet(c, lemma, it, onClose = { sel = null }) } }
    val asking = r.phase == Phase.ASK
    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("Listening", Modifier.weight(1f), style = MaterialTheme.typography.labelMedium)
            // Hide sentence lives up here (rarely needed) so the bottom keeps room for the sentence, Play and the rating buttons.
            if (!asking) TextButton({ c.hideAnswer() }, Modifier.testTag("hide")) { Text("Hide sentence") }
            FilterChip(c.slowOn, { c.toggleSlow() }, { Text("Slow") }, Modifier.testTag("slow"))
        }
        if (asking) {
            // Huge Play target for the thumb: takes all the free height and the full width.
            PlayButton(c, Modifier.weight(1f).fillMaxWidth().padding(vertical = 8.dp), iconSize = 120.dp)
            if (r.audioErr.isNotEmpty()) Text(r.audioErr, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("audio-err"))
            Button({ c.showAnswer() }, Modifier.fillMaxWidth().height(72.dp).padding(bottom = 8.dp).testTag("show")) { Text("Show answer", fontSize = 22.sp) }
        } else {
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (r.audioErr.isNotEmpty()) Text(r.audioErr, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("audio-err"))
                if (p.segs.isNotEmpty() && p.words.isNotEmpty()) TappableKo(p, onWord = { sel = it })
                else Text(WordJoined(p.ko).text, fontSize = 30.sp, lineHeight = 45.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("ans-ko"))
                Text(p.en ?: "", fontSize = 20.sp, modifier = Modifier.testTag("ans-en"))
                Text("${p.lemma ?: card.lemma} · ${p.word ?: ""}", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("ans-word"))
                p.origin?.let { Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("origin")) }
            }
            PlayButton(c, Modifier.fillMaxWidth().height(104.dp).padding(vertical = 4.dp), iconSize = 56.dp)
            RatingRow(c, card, suggested = null)
        }
    }
}

/** The big Play button (replays; works before and after the answer is shown). */
@Composable
private fun PlayButton(c: Controller, modifier: Modifier, iconSize: androidx.compose.ui.unit.Dp) {
    val colors = if (c.rev.played) ButtonDefaults.filledTonalButtonColors() else ButtonDefaults.buttonColors()
    Button({ c.replay() }, modifier.testTag("play"), shape = RoundedCornerShape(28.dp), colors = colors) {
        Icon(Icons.Filled.PlayArrow, "Play", Modifier.size(iconSize))
    }
}

/** Display label per word state (same wording as the website popup). */
fun wordStateLabel(state: String) = when (state) {
    "known" -> "Known"; "probable" -> "Probably known (reviews)"; "learning" -> "Learning"; "unknown" -> "Unknown"; "ignored" -> "Ignored"
    else -> state
}

/** Text of the push-back note, same as the website. */
fun delayText(d: WordDelay) = "Pushed back: needs ${d.requiredDays} days (was ${d.previous})"

/** The answer sentence with each word coloured by its state; tapping a word (or its particle) reports the lemma. */
@Composable
private fun TappableKo(p: Prompt, onWord: (String) -> Unit) {
    val dark = isSystemInDarkTheme()
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val joined = remember(p.ko) { WordJoined(p.ko) }
    val segs = remember(p) { validSegs(p.segs, p.ko.length) }
    val text = remember(p, dark) {
        buildAnnotatedString {
            var at = 0
            // Text is drawn with word joiners (no line break inside a chunk); spans use the mapped offsets.
            for (s in segs) {
                append(joined.text.substring(joined.toMapped(at), joined.toMapped(s.a)))
                val style = when (p.words[s.lemma]?.state) {
                    "unknown" -> SpanStyle(color = WordColors.unknown(dark))
                    "learning" -> SpanStyle(color = WordColors.learning(dark), textDecoration = TextDecoration.Underline)
                    "probable" -> SpanStyle(textDecoration = TextDecoration.Underline)
                    "ignored" -> SpanStyle(color = muted)
                    else -> SpanStyle()
                }
                withStyle(style) { append(joined.text.substring(joined.toMapped(s.a), joined.toMapped(s.b))) }
                at = s.b
            }
            append(joined.text.substring(joined.toMapped(at)))
        }
    }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val slop = with(LocalDensity.current) { 24.dp.toPx() }
    Text(
        text, fontSize = 30.sp, lineHeight = 45.sp, fontWeight = FontWeight.SemiBold,
        onTextLayout = { layout = it },
        modifier = Modifier.testTag("ans-ko").pointerInput(p) {
            detectTapGestures { pos ->
                val l = layout ?: return@detectTapGestures
                // Each word's character boxes (per line); the tap goes to the nearest word within the slop.
                val boxes = segs.map { s ->
                    (joined.toMapped(s.a) until joined.toMapped(s.b)).filter { text.text[it] != WORD_JOINER }.map {
                        l.getBoundingBox(it).let { r -> HitBox(r.left, r.top, r.right, r.bottom) }
                    }
                }
                nearestWord(boxes, pos.x, pos.y, slop)?.let { onWord(segs[it].lemma) }
            }
        },
    )
}

/** Centred full-focus popup for one word: meaning, hanja, state and Known / Learning / Unknown. Online only for changes. */
@Composable
private fun WordSheet(c: Controller, lemma: String, info: WordInfo, onClose: () -> Unit) {
    var note by remember(lemma) { mutableStateOf<String?>(null) }
    var busy by remember(lemma) { mutableStateOf(false) }
    val offline = c.online == false
    val maxH = (LocalConfiguration.current.screenHeightDp * 0.85f).dp
    Dialog(onClose, DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxWidth(0.92f).heightIn(max = maxH).testTag("word-sheet"), shape = RoundedCornerShape(28.dp), tonalElevation = 6.dp) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val uri = LocalUriHandler.current
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.Bottom) {
                Text(lemma, fontSize = 24.sp, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("ws-lemma"))
                TextButton({ uri.openUri(dictLink(lemma)) }, Modifier.testTag("ws-dict")) { Text("Dictionary ↗") }
            }
            if (info.meanings.isEmpty()) Text(info.en.ifEmpty { "No meaning found" }, modifier = Modifier.testTag("ws-en"))
            else MeaningList(info.meanings, info.hanja)
            // Older sentences have no list of meanings: their hanja are shown here, otherwise they are inside the meanings.
            if (info.meanings.isEmpty()) for (h in info.hanja) HanjaBlock(h)
            // The pressed Known / Learning / Unknown button says the state; only probably known and ignored have none.
            if (info.state == "probable" || info.state == "ignored") Text(wordStateLabel(info.state), fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("ws-state"))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((status, label) in listOf("known" to "Known", "learning" to "Learning", "unknown" to "Unknown")) {
                    val on = info.state == status
                    val mod = Modifier.weight(1f).testTag("ws-$status")
                    val go = {
                        busy = true; note = null
                        c.setWordState(lemma, status,
                            done = { r -> busy = false; note = r.delay?.takeIf { it.delayed || it.requiredDays > 0 }?.let(::delayText) },
                            failed = { m -> busy = false; note = m })
                    }
                    if (on) Button(go, mod, enabled = !busy && !offline) { Text(label) }
                    else FilledTonalButton(go, mod, enabled = !busy && !offline) { Text(label) }
                }
            }
            if (offline) Text("Connect to change", style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("ws-note"))
            else note?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("ws-note")) }
        }
        }
    }
}

/** One hanja spelling: the spelling, then a row per character (the character links to its dictionary page). */
@Composable
private fun HanjaBlock(h: HanjaSpelling) {
    val uri = LocalUriHandler.current
    Column(Modifier.fillMaxWidth().testTag("ws-hanja"), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(h.sp, fontSize = 26.sp, fontFamily = FontFamily.Serif, letterSpacing = 1.sp)
        for (ch in h.ch.filter { it.size >= 3 }) {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Bottom) {
                Text(ch[0], fontSize = 20.sp, fontFamily = FontFamily.Serif, textDecoration = TextDecoration.Underline,
                    modifier = Modifier.clickable { uri.openUri(hanjaLink(ch[0])) }.testTag("ws-hanja-char"))
                Text(ch[1], fontWeight = FontWeight.Bold)
                Text(ch[2], Modifier.weight(1f), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/** The meanings as one numbered list. Tapping a meaning with definitions and/or hanja opens them (one at a time). */
@Composable
private fun MeaningList(meanings: List<Meaning>, hanja: List<HanjaSpelling>) {
    var open by remember(meanings) { mutableStateOf<Int?>(null) }
    Column(Modifier.fillMaxWidth().testTag("ws-meanings"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        meanings.forEachIndexed { i, m ->
            val expandable = m.d.isNotEmpty() || m.h.isNotEmpty()
            val isOpen = expandable && open == i
            Column(Modifier.fillMaxWidth().testTag("ws-meaning")) {
                Row(Modifier.fillMaxWidth().then(if (expandable) Modifier.clickable { open = if (isOpen) null else i } else Modifier),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                    Text("${i + 1}.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(m.g + if (expandable) (if (isOpen) " ▾" else " ▸") else "", fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f, fill = false))
                    if (m.p.isNotEmpty()) Text(m.p, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.tertiary)
                }
                if (isOpen) Column(Modifier.padding(start = 24.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (d in m.d) Text("• $d", Modifier.testTag("ws-def"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    // The hanja of this meaning; a spelling with no character details (a loanword's origin) is plain text.
                    if (m.h.isNotEmpty()) hanja.firstOrNull { it.sp == m.h }?.let { HanjaBlock(it) }
                        ?: Text(m.h, fontFamily = FontFamily.Serif, modifier = Modifier.testTag("ws-hanja"))
                }
            }
        }
    }
}

@Composable
private fun RatingRow(c: Controller, card: Card, suggested: Int?) {
    val now = System.currentTimeMillis()
    @Composable
    fun Btn(rating: Int, label: String, tag: String, step: io.github.alexknight0.koreansrs.model.Step?, mod: Modifier) {
        val body: @Composable () -> Unit = {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(label)
                step?.let { Text(spanLabel(maxOf(0L, it.inMs ?: (it.due - now))), style = MaterialTheme.typography.labelSmall, textAlign = TextAlign.Center) }
            }
        }
        if (suggested == rating) Button({ c.rate(rating) }, mod.testTag(tag), content = { body() })
        else FilledTonalButton({ c.rate(rating) }, mod.testTag(tag), content = { body() })
    }
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Btn(1, "Again", "again", card.preview?.again, Modifier.weight(1f))
        Btn(3, "Good", "good", card.preview?.good, Modifier.weight(1f))
    }
}
