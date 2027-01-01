package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.draw.alpha
import androidx.compose.foundation.BorderStroke
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.withLink
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.material3.Surface
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.EditOff
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.Replay
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.filled.Home
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.key
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.foundation.layout.PaddingValues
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
import io.github.alexknight0.koreansrs.session.Session
import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.baseOf
import io.github.alexknight0.koreansrs.model.HanjaSpelling
import io.github.alexknight0.koreansrs.model.Meaning
import io.github.alexknight0.koreansrs.model.segAt
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.WordDelay
import io.github.alexknight0.koreansrs.model.WordInfo
import io.github.alexknight0.koreansrs.typein.DiffOp
import io.github.alexknight0.koreansrs.typein.Op
import io.github.alexknight0.koreansrs.typein.TypeIn

/** The bottom row (Undo / Show answer, Rehide / Again / Good) is tall so a thumb reaches it easily; Undo and
 *  Rehide share one size and place. */
private val BOTTOM_ROW_H = 88.dp
private val BOTTOM_LEFT_W = 120.dp
private val BUTTON_GAP = 10.dp

/** A rounded rectangle with its bottom-left corner cut out ([notchW] x [notchH]) so another button fits there; every
 *  corner, the inner one too, is rounded with [r]. The big Play button curves around Undo with it. */
class NotchedShape(private val notchW: Dp, private val notchH: Dp, private val r: Dp) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
        val w = size.width; val h = size.height
        val (nw, nh, rr) = with(density) { Triple(notchW.toPx(), notchH.toPx(), r.toPx()) }
        if (nw >= w - 2 * rr || nh >= h - 2 * rr) return RoundedCornerShape(r).createOutline(size, layoutDirection, density)
        val top = Path().apply { addRoundRect(RoundRect(0f, 0f, w, h - nh, CornerRadius(rr))) }
        val right = Path().apply { addRoundRect(RoundRect(nw, 0f, w, h, CornerRadius(rr))) }
        val body = Path.combine(PathOperation.Union, top, right)
        // Round the inside corner (where the two parts meet) with a fillet: a square minus a quarter circle.
        val square = Path().apply { addRect(Rect(nw - rr, h - nh - 1f, nw + 1f, h - nh + rr)) }
        val circle = Path().apply { addOval(Rect(nw - 2 * rr, h - nh, nw, h - nh + 2 * rr)) }
        val fillet = Path.combine(PathOperation.Difference, square, circle)
        return Outline.Generic(Path.combine(PathOperation.Union, body, fillet))
    }
}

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
    var splitOpen by remember { mutableStateOf(false) }
    val startVoice = rememberHandsFreeStarter(c)
    // The layout is always the normal one: the voice-control indicator floats over it (top right, under the header).
    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            TopRow(c, card, onConfirm = { confirm = it }, onVoice = { c.toggleVoiceControl(startVoice) }, onSplit = { splitOpen = true })
            UndoBanner(c)
            EarlyBanner(c, card)
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    r.loading -> Text("Loading cards…", Modifier.padding(24.dp))
                    card == null -> DoneView(c)
                    card.kind == "spelling" -> SpellingView(c, card)
                    else -> ListeningView(c, card)
                }
            }
        }
        if (c.hf.on) VoiceControlChip(c, Modifier.align(Alignment.TopEnd).padding(top = 52.dp, end = 20.dp))
    }
    if (splitOpen && card?.isListening == true) SplitFixDialog(c, card.prompt) { splitOpen = false }
    confirm?.let { which ->
        val lemma = card?.lemma ?: ""
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(if (which == Confirm.KNOWN) "Mark ${baseOf(lemma)} as known?" else "Suspend ${baseOf(lemma)}?") },
            text = { Text(if (which == Confirm.KNOWN) "Both its cards are removed from your reviews." else "It stops appearing and is marked ignored.") },
            confirmButton = {
                TextButton({ confirm = null; c.wordAction(if (which == Confirm.KNOWN) "known" else "suspend") }, Modifier.testTag("confirm-ok")) { Text("OK") }
            },
            dismissButton = { TextButton({ confirm = null }) { Text("Cancel") } },
        )
    }
}

/** All / Spelling / Listening: which kind of card to study right now. */
/** Everything above the card in one line: back, the counts in Anki's colours (the kind of the card on screen underlined
 *  and named, as in the extension's review panel), then a quiet sync symbol, undo and the menu. */
@Composable
private fun TopRow(c: Controller, card: Card?, onConfirm: (Confirm) -> Unit, onVoice: () -> Unit, onSplit: () -> Unit) {
    val counts = remember(c.ss, c.mode) { io.github.alexknight0.koreansrs.session.Session(c.ss).also { it.mode = c.mode }.counts() }
    val pending = c.ss.events.size + c.ss.ops.size
    val dark = isSystemInDarkTheme()
    var menu by remember { mutableStateOf(false) }
    val now = when { card == null -> null; card.isNew -> 0; card.state == 2 -> 2; else -> 1 }
    val kinds = listOf(Triple(counts.new, CountColors.new(dark), "New"), Triple(counts.learning, CountColors.learning(dark), "Learning"), Triple(counts.review, CountColors.review(dark), "Review"))
    Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton({ c.open(io.github.alexknight0.koreansrs.Screen.HOME) }, Modifier.testTag("back")) { Icon(Icons.Filled.Home, "Home") }
        Row(Modifier.weight(1f).testTag("counts"), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            kinds.forEachIndexed { i, (n, col, _) ->
                Text(n.toString(), color = col, fontSize = 18.sp, fontWeight = FontWeight.Bold,
                    textDecoration = if (i == now) TextDecoration.Underline else null)
            }
            now?.let { Text(kinds[it].third + if (card?.isListening == true) " · listening" else if (card != null) " · spelling" else "", color = kinds[it].second, style = MaterialTheme.typography.labelLarge, modifier = Modifier.testTag("count-word")) }
        }
        // How many listening cards of the queue have their audio saved on the phone (so they play with no network).
        c.offlineReady?.takeIf { it.second > 0 }?.let { (n, total) ->
            Text("↓$n/$total", fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                modifier = Modifier.semantics { contentDescription = "$n of $total listening cards ready offline" }.testTag("offline-ready"))
        }
        // Sync happens by itself; the symbol only says where things stand (a tap still sends now).
        val (icon, desc) = when {
            c.online == false -> Icons.Filled.CloudOff to "Offline${if (pending > 0) ", $pending queued" else ""}"
            pending > 0 -> Icons.Filled.CloudUpload to "$pending to sync"
            else -> Icons.Filled.CloudDone to "Synced"
        }
        IconButton({ c.sync() }, Modifier.testTag("sync")) {
            Box(contentAlignment = Alignment.TopEnd) {
                Icon(icon, desc, tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f), modifier = Modifier.size(22.dp))
                if (pending > 0) Text(pending.toString(), fontSize = 9.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.offset(x = 6.dp, y = (-6).dp))
            }
        }
        // A card has its Undo down by the thumb (listening: next to Show answer; spelling: above the input, left); on the
        // spelling answer page it is only in the menu (that page's left button is Hide answer). Only the done screen keeps it up here.
        if (card == null) IconButton({ c.undo() }, enabled = c.canUndo, modifier = Modifier.testTag("undo")) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Undo") }
        Box {
            IconButton({ menu = true }, Modifier.testTag("menu")) { Icon(Icons.Filled.MoreVert, "More") }
            DropdownMenu(menu, { menu = false }) {
                DropdownMenuItem({ Text("Undo") }, { menu = false; c.undo() }, enabled = c.canUndo)
                // Any time, on any screen state (also when a card is on screen): raises today's new-card limit by the extra step.
                DropdownMenuItem({ Text("Add ${c.ss.meta?.settings?.extraNewStep ?: 10} new cards") }, { menu = false; c.extraNew() }, Modifier.testTag("menu-extra"))
                if (card?.kind == "spelling") DropdownMenuItem({ Text("Turn off spelling for this word") }, { menu = false; c.spellingOff() }, Modifier.testTag("menu-spelling-off"))
                // Listening answer page: correct how the sentence is cut into words (발 + 밑 -> 발밑).
                if (card?.isListening == true && c.rev.phase == Phase.ANSWERED && card.prompt.segs.isNotEmpty() && card.prompt.sentenceId != null)
                    DropdownMenuItem({ Text("Fix word split") }, { menu = false; onSplit() }, Modifier.testTag("menu-split"))
                if (card?.isListening == true) DropdownMenuItem({ Text("Bad sentence") }, { menu = false; c.badSentence() }, Modifier.testTag("bad"))
                // Voice control: in Mixed and Listening modes (it works on the listening cards); stays on until turned off here.
                if (c.mode != "spelling") DropdownMenuItem({ Text(if (c.hf.on) "Voice control: on ✓" else "Voice control") }, { menu = false; onVoice() }, Modifier.testTag("voice-toggle"))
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
    // The word whose popup is open (the answer, or the typed word when it is a real word); closed again by "Hide answer".
    var sel by remember(card.id, card.reps) { mutableStateOf<String?>(null) }
    // What was typed, when it can be a different real word (1-60 characters, not the answer): looked up as the answer opens; a tap needs `found`.
    val typedWord = r.typed.let { java.text.Normalizer.normalize(it, java.text.Normalizer.Form.NFC).trim() }.takeIf { r.phase == Phase.ANSWERED && it.isNotEmpty() && it.length <= 60 && it != p.ko && it != card.lemma }
    LaunchedEffect(card.id, card.reps, r.phase, typedWord) {
        if (r.phase == Phase.ANSWERED) { c.loadWordInfo(card.lemma); typedWord?.let { c.loadWordInfo(it) } } else sel = null
    }
    sel?.let { lemma -> WordSheet(c, null, lemma, null, onPick = { sel = it }, onClose = { sel = null }) }
    // Back from "Hide answer": the typed text fills the field again (it is also kept in [text] itself) and the field has focus.
    LaunchedEffect(card.id, card.reps, r.phase) {
        if (r.phase == Phase.ASK) { if (text.isEmpty() && r.typed.isNotEmpty()) text = r.typed; runCatching { focus.requestFocus() } }
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        // Centred, under the same small headings as the listening answer.
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Section("English")
            Text(p.english ?: card.english ?: "", fontSize = 30.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center, modifier = Modifier.testTag("prompt-en"))
            p.hint?.takeIf { it.pattern.isNotEmpty() }?.let { hint ->
                Section("Hint")
                HintRow(hint, MaterialTheme.colorScheme.onBackground, Modifier.testTag("hint"))
            }
            if (r.phase == Phase.ANSWERED) {
                Section("Korean")
                AnswerPanel(r.typed, p.ko, r.correct, onAnswer = { sel = card.lemma }, onTyped = typedWord?.takeIf { c.wordInfo[it]?.found == true }?.let { w -> { sel = w } })
                p.origin?.let { Section("Origin"); OriginText(it, center = true) }
            }
        }
        if (r.phase == Phase.ASK) {
            // Undo (left) and "No spelling" (its right) sit above the input row, within thumb reach.
            SpellingActions(c)
            Row(Modifier.fillMaxWidth().padding(bottom = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    text, { text = it.take(Session.MAX_TYPED) }, Modifier.weight(1f).focusRequester(focus).testTag("typed"), singleLine = true,
                    textStyle = MaterialTheme.typography.titleLarge, label = { Text("Type the Korean word") },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, autoCorrectEnabled = false),
                    keyboardActions = KeyboardActions(onDone = { c.check(text) }),
                )
                Button({ c.check(text) }, Modifier.testTag("check")) { Text("Check") }
            }
        } else RatingRow(c, card, suggested = if (r.correct) 3 else 1, leading = {
            // Hide answer: back to typing, what was typed is kept (Undo is in the menu on this page).
            SoftButton({ c.hideAnswer() }, Modifier.width(BOTTOM_LEFT_W).height(BOTTOM_ROW_H).testTag("hide")) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(20.dp)); Spacer(Modifier.size(6.dp)); Text("Hide answer", fontSize = 14.sp, lineHeight = 16.sp)
            }
        })
    }
}

/** The checked answer, as in Anki's type-in cards but tidier: right = the word in green with a tick; wrong = what you
 *  typed (wrong letters struck through) above the answer (missing letters marked); nothing typed = just the answer. */
@Composable
private fun AnswerPanel(typed: String, answer: String, correct: Boolean, onAnswer: () -> Unit = {}, onTyped: (() -> Unit)? = null) {
    val ops = TypeIn.diff(typed, answer)
    val dark = isSystemInDarkTheme()
    val good = CountColors.review(dark)
    val bad = CountColors.learning(dark)
    val border = when { correct -> good.copy(alpha = 0.5f); typed.isNotEmpty() -> bad.copy(alpha = 0.45f); else -> MaterialTheme.colorScheme.outlineVariant }
    val bg = if (correct) good.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surfaceContainerHigh
    Column(
        Modifier.fillMaxWidth().background(bg, RoundedCornerShape(16.dp)).border(1.dp, border, RoundedCornerShape(16.dp)).padding(16.dp).testTag("answer-panel"),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (correct) {
            Text("✓ Correct", color = good, fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("verdict"))
            Text(answer, color = good, fontSize = 36.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clickable(onClick = onAnswer).testTag("diff-answer"))
            Text("Tap the word for its meaning", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("answer-tap-hint"))
            return@Column
        }
        Text(if (typed.isNotEmpty()) "✗ Not quite" else "Answer", color = if (typed.isNotEmpty()) bad else MaterialTheme.colorScheme.onSurfaceVariant,
            fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall, modifier = Modifier.testTag("verdict"))
        @Composable
        fun Line(label: String, text: androidx.compose.ui.text.AnnotatedString, size: Int, tag: String, onTap: (() -> Unit)?) =
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(label, Modifier.widthIn(min = 76.dp), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(text, fontSize = size.sp, fontWeight = FontWeight.Bold, modifier = (if (onTap != null) Modifier.clickable(onClick = onTap) else Modifier).testTag(tag))
            }
        // The answer always opens its popup; the typed text only when it is a real word (a tap on a non-word does nothing).
        if (typed.isNotEmpty()) Line("You typed", diffText(ops, typedSide = true), 24, "diff-typed", onTyped)
        Line("Answer", diffText(ops, typedSide = false), 32, "diff-answer", onAnswer)
        Text("Tap ${if (onTyped != null) "a word" else "the answer"} for its meaning", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("answer-tap-hint"))
    }
}

/** A word's origin note (e.g. "금 (金): Gold"), every hanja character a link to its page in Alex's dictionary, as on his Anki cards. */
@Composable
private fun OriginText(text: String, center: Boolean = false) {
    val linkColor = Pal.accentText
    val styled = remember(text, linkColor) {
        buildAnnotatedString {
            for (ch in text.codePoints().toArray()) {
                val s = String(Character.toChars(ch))
                if (Character.UnicodeScript.of(ch) == Character.UnicodeScript.HAN) {
                    withLink(LinkAnnotation.Url(hanjaLink(s), TextLinkStyles(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline)))) { append(s) }
                } else append(s)
            }
        }
    }
    Text(styled, style = MaterialTheme.typography.bodyLarge, textAlign = if (center) TextAlign.Center else TextAlign.Start, modifier = Modifier.testTag("origin"))
}

/** The typed answer (wrong/extra coloured) or the correct answer (missing coloured), one coloured span per syllable. */
private fun diffText(ops: List<DiffOp>, typedSide: Boolean) = buildAnnotatedString {
    for (o in ops) {
        val t = if (typedSide) o.typed else o.answer
        if (t.isEmpty()) continue
        val style = when (o.op) {
            Op.OK -> SpanStyle()
            // (The answer's letters you missed are amber, as on the website: green would read as "correct".)
            Op.WRONG, Op.EXTRA -> if (typedSide) SpanStyle(color = DiffColors.wrong, textDecoration = TextDecoration.LineThrough) else SpanStyle(color = DiffColors.answerMissed)
            Op.MISSING -> SpanStyle(color = DiffColors.answerMissed, textDecoration = TextDecoration.Underline)
        }
        withStyle(style) { append(t) }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ListeningView(c: Controller, card: Card) {
    val r = c.rev
    val p = card.prompt
    var sel by remember(card.id) { mutableStateOf<String?>(null) }
    sel?.let { lemma -> p.words[lemma]?.let { WordSheet(c, p, lemma, it, onPick = { l -> sel = l }, onClose = { sel = null; c.closeChat() }) } }
    // Ask AI's chat goes over the word popup; a new card closes it (its answer is kept for when it is asked again).
    LaunchedEffect(card.id, p.sentenceId) { c.closeChat() }
    c.chat?.takeIf { it.sentenceId == p.sentenceId }?.let { ChatSheet(c, it) }
    val replay = { c.replay() }
    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        if (r.audioErr.isNotEmpty()) Text(r.audioErr, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("audio-err"))
        if (r.phase == Phase.ASK) {
            // As on the Anki audio cards: nearly the whole screen is the Play button, to hit with a thumb without looking.
            // Holding it plays slowly (no separate Slow button).
            // Undo sits in the Play button's bottom-left corner (the button curves around it), exactly where Rehide is
            // once the answer shows; Show answer has the bottom row to itself, like Again / Good.
            Box(Modifier.weight(1f).fillMaxWidth().padding(top = 8.dp)) {
                BigPlay(c, Modifier.fillMaxSize(), shape = NotchedShape(BOTTOM_LEFT_W + BUTTON_GAP, BOTTOM_ROW_H + BUTTON_GAP, 28.dp))
                SoftButton({ c.undo() }, Modifier.align(Alignment.BottomStart).width(BOTTOM_LEFT_W).height(BOTTOM_ROW_H).testTag("undo-low"),
                    enabled = c.canUndo) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(20.dp)); Spacer(Modifier.size(6.dp)); Text("Undo")
                }
            }
            // A dark gradient bar in light mode, a light one in dark mode.
            GradButton({ c.showAnswer() }, Pal.showBrush, Modifier.fillMaxWidth().padding(vertical = 8.dp).height(BOTTOM_ROW_H).testTag("show")) {
                Text("Show answer", fontSize = 20.sp, fontWeight = FontWeight.Bold, color = Pal.showText)
            }
        } else {
            // The answer scrolls, centred, in labelled parts. Only the Replay button plays (Alex: a tap on blank space
            // playing audio was confusing); words open their popup, links open.
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = 8.dp).testTag("answer-area"),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val pal = Pal
                // The sentence and its English in one card with a faint gradient.
                Column(Modifier.fillMaxWidth().padding(top = 4.dp).clip(RoundedCornerShape(24.dp))
                    .background(Brush.linearGradient(listOf(pal.card, Color(0x0F7896B4))))
                    .border(1.dp, pal.line, RoundedCornerShape(24.dp)).padding(horizontal = 18.dp, vertical = 16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    Section("Korean")
                    if (p.segs.isNotEmpty() && p.words.isNotEmpty()) TappableKo(p, onWord = { sel = it }, selected = sel, center = true)
                    else Text(WordJoined(p.ko).text, fontSize = 30.sp, lineHeight = 48.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, modifier = Modifier.testTag("ans-ko"))
                    Section("English")
                    Text(p.en ?: "", fontSize = 18.sp, color = pal.sub, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 4.dp).testTag("ans-en"))
                }
                FactCard("Word") {
                    Row(verticalAlignment = Alignment.Bottom, modifier = Modifier.testTag("ans-word")) {
                        Text(baseOf(p.lemma ?: card.lemma ?: ""), fontSize = 19.sp, fontWeight = FontWeight.Bold)
                        Text(p.word ?: "", fontSize = 17.sp, modifier = Modifier.padding(start = 8.dp))
                    }
                    p.sense?.let { Text("Meaning here: $it", Modifier.padding(top = 4.dp).testTag("ans-sense"), fontSize = 15.sp, color = pal.sub) }
                }
                p.origin?.let { origin ->
                    val hanja = p.words[p.lemma ?: card.lemma]?.hanja?.firstOrNull { h -> h.ch.any { it.size >= 3 } }
                    FactCard("Origin") { if (hanja != null) HanjaTable(hanja) else OriginText(origin, center = false) }
                }
                if (p.sentenceId != null) {
                    val pill = RoundedCornerShape(50)
                    Row(Modifier.padding(top = 4.dp).clip(pill).border(1.dp, pal.line, pill)
                        .background(Brush.horizontalGradient(listOf(Color(0x1A4F8BFF), Color(0x1F9B72F2)))).clickable { c.openSentenceChat(p) }
                        .padding(horizontal = 16.dp, vertical = 10.dp).testTag("ask-sentence"), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.AutoAwesome, null, Modifier.size(18.dp), tint = Color(0xFF7B8CF8)); Spacer(Modifier.size(8.dp))
                        Text("Ask about the whole sentence", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = pal.ink)
                    }
                }
                Spacer(Modifier.size(16.dp))
            }
            // Rehide exactly where Undo was (same size), Replay to its right at the same height; Again / Good below.
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(BUTTON_GAP), verticalAlignment = Alignment.CenterVertically) {
                SoftButton({ c.hideAnswer() }, Modifier.width(BOTTOM_LEFT_W).height(BOTTOM_ROW_H).testTag("hide")) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(20.dp)); Spacer(Modifier.size(6.dp)); Text("Rehide")
                }
                PlayStrip(c, Modifier.weight(1f).height(BOTTOM_ROW_H))
            }
            RatingRow(c, card, suggested = null)
        }
    }
}

/** The spelling card's buttons above the input row: Undo at the left (as the listening card's, same size and look) and, to its
 *  right, "No spelling": this word needs no spelling practice (e.g. practised in another app), so only its listening card stays. */
@Composable
private fun SpellingActions(c: Controller) {
    Row(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(BUTTON_GAP), verticalAlignment = Alignment.CenterVertically) {
        SoftButton({ c.undo() }, Modifier.width(BOTTOM_LEFT_W).height(56.dp).testTag("undo-low"), enabled = c.canUndo) {
            Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(20.dp)); Spacer(Modifier.size(6.dp)); Text("Undo")
        }
        SoftButton({ c.spellingOff() }, Modifier.weight(1f).height(56.dp).testTag("spelling-off")) {
            Icon(Icons.Filled.EditOff, null, Modifier.size(20.dp)); Spacer(Modifier.size(6.dp)); Text("No spelling", maxLines = 1)
        }
    }
}

/** A card-coloured button with a thin border (Undo, Rehide). */
@Composable
private fun SoftButton(onClick: () -> Unit, modifier: Modifier, enabled: Boolean = true, content: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit) {
    val p = Pal
    OutlinedButton(onClick, modifier, enabled = enabled, shape = RoundedCornerShape(20.dp),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = p.card, contentColor = p.sub, disabledContainerColor = p.card, disabledContentColor = p.sub.copy(alpha = 0.4f)),
        border = BorderStroke(1.dp, p.line), content = content)
}

/** A button drawn with a gradient (Show answer, Replay, Again, Good). */
@Composable
private fun GradButton(onClick: () -> Unit, brush: Brush, modifier: Modifier, border: BorderStroke? = null, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(20.dp)
    Box(modifier.clip(shape).background(brush).let { if (border != null) it.border(border, shape) else it }.clickable(role = Role.Button, onClick = onClick), contentAlignment = Alignment.Center) { content() }
}

/** A small card with a heading (Word, Origin). */
@Composable
private fun FactCard(title: String, content: @Composable () -> Unit) {
    val p = Pal
    Column(Modifier.fillMaxWidth().cardLook(p, RoundedCornerShape(18.dp)).padding(horizontal = 16.dp, vertical = 12.dp).testTag("fact-${title.lowercase()}")) {
        Text(title.uppercase(), fontSize = 11.sp, letterSpacing = 1.6.sp, fontWeight = FontWeight.SemiBold, color = p.sub)
        Spacer(Modifier.size(4.dp))
        content()
    }
}

/** The hanja of the word as a table: character (gold serif, links to the dictionary), reading in bold, meaning. */
@Composable
private fun HanjaTable(h: HanjaSpelling) {
    val uri = LocalUriHandler.current
    val p = Pal
    Column(Modifier.fillMaxWidth().testTag("origin"), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        for (ch in h.ch.filter { it.size >= 3 }) {
            // Baselines of the first lines line up: a long English description wraps below, the Korean stays on its first line.
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(ch[0], fontSize = 22.sp, fontFamily = FontFamily.Serif, color = p.gold, modifier = Modifier.alignByBaseline().clickable { uri.openUri(hanjaLink(ch[0])) }.testTag("origin-hanja"))
                Text(ch[1], Modifier.alignByBaseline(), fontSize = 15.sp, fontWeight = FontWeight.Bold)
                Text(ch[2], Modifier.weight(1f).alignByBaseline(), fontSize = 15.sp, color = p.sub)
            }
        }
    }
}

/** After an Undo: a slim banner just below the header ("Undid 삽 · Good" + Redo). Swipe it sideways to dismiss;
 *  it also goes by itself after 8 s. It pushes the card down a little rather than covering any button. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun UndoBanner(c: Controller) {
    val text = c.undoBanner ?: return
    key(text) {
        val state = rememberSwipeToDismissBoxState()
        LaunchedEffect(state.currentValue) { if (state.currentValue != SwipeToDismissBoxValue.Settled) c.dismissUndoBanner() }
        LaunchedEffect(Unit) { kotlinx.coroutines.delay(8000); c.dismissUndoBanner() }
        SwipeToDismissBox(state, backgroundContent = {}, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp).testTag("undo-banner")) {
            Surface(shape = RoundedCornerShape(14.dp), color = MaterialTheme.colorScheme.inverseSurface, modifier = Modifier.fillMaxWidth()) {
                Row(Modifier.padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(text, color = MaterialTheme.colorScheme.inverseOnSurface, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                    if (c.canRedo) TextButton({ c.redo() }, Modifier.testTag("redo")) { Text("Redo", color = MaterialTheme.colorScheme.inversePrimary, fontWeight = FontWeight.Bold) }
                }
            }
        }
    }
}

/** "Reviewing ahead (due in 8 min). Tap for 10 new cards." under the header when the card on screen is not due yet
 *  and no new cards are left (see [earlyBannerText]); a tap adds the cards like the menu item. One small line, so nothing below moves much;
 *  the time is looked at again every 15 s so it counts down. */
@Composable
private fun EarlyBanner(c: Controller, card: Card?) {
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(card?.id, card?.reps) { now = System.currentTimeMillis() }
    LaunchedEffect(Unit) { while (true) { kotlinx.coroutines.delay(15_000); now = System.currentTimeMillis() } }
    val m = c.ss.meta
    val text = earlyBannerText(card, c.ss.queue, c.mode, now, m?.settings?.extraNewStep ?: 10, m?.counts?.newLeft ?: 1) ?: return
    Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.secondaryContainer, onClick = { c.extraNew() },
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp).testTag("early-banner")) {
        Text(text, Modifier.padding(horizontal = 12.dp, vertical = 6.dp), fontSize = 13.sp, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            color = MaterialTheme.colorScheme.onSecondaryContainer)
    }
}

/** A small centred heading over one part of the answer. */
@Composable
private fun Section(title: String) {
    Text(title.uppercase(), style = MaterialTheme.typography.labelSmall, letterSpacing = 1.2.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = TextAlign.Center, modifier = Modifier.padding(top = 6.dp).testTag("section-${title.lowercase()}"))
}

/** Tap = play from the start; press and hold = slow down what is playing (or start it slowly), back to normal speed on
 *  release, playing once per hold. [pressed] mirrors the finger for the button's look. */
private fun Modifier.playGestures(c: Controller, enabled: Boolean, pressed: (Boolean) -> Unit) = pointerInput(enabled) {
    if (!enabled) return@pointerInput
    detectTapGestures(
        onPress = { pressed(true); tryAwaitRelease(); pressed(false); c.holdEnd() },
        onLongPress = { if (!c.starting) c.holdStart() },
        onTap = { if (!c.starting) c.replay() }, // (no restart while the last tap's sound is still on its way)
    )
}

/** Non-interactive bar: how far along the sentence audio is. */
@Composable
private fun PlaybackBar(c: Controller, color: androidx.compose.ui.graphics.Color, modifier: Modifier) {
    LinearProgressIndicator(progress = { c.progress }, modifier = modifier.height(4.dp).clip(RoundedCornerShape(2.dp)).testTag("progress"),
        color = color, trackColor = color.copy(alpha = 0.25f), drawStopIndicator = {})
}

/** The screen-filling Play button. While the sentence plays it shows a restart symbol. */
@Composable
private fun BigPlay(c: Controller, modifier: Modifier, shape: Shape = RoundedCornerShape(28.dp)) {
    val r = c.rev
    var pressed by remember { mutableStateOf(false) }
    val fg = Color.White
    val p = Pal
    val look = Brush.linearGradient(listOf(p.a1, p.a2)) // slate to teal
    val glow = Brush.radialGradient(listOf(Color(0x24FFFFFF), Color.Transparent), center = androidx.compose.ui.geometry.Offset(300f, 250f), radius = 900f)
    // Loading or starting: the button is dimmed and ignores taps until the sound is heard.
    val dim = r.audioLoading || c.starting
    Box(modifier.clip(shape).background(look).background(glow).let { if (pressed && !dim) it.background(Color(0x26000000)) else it }
        .let { if (dim) it.background(Color(0x59000000)) else it }
        .playGestures(c, !r.audioLoading) { pressed = it }.testTag("play"), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.alpha(if (dim) 0.6f else 1f)) {
            // A translucent disc with a faint ring around the symbol.
            Box(Modifier.size(148.dp).background(Color(0x0DFFFFFF), CircleShape), contentAlignment = Alignment.Center) {
                Box(Modifier.size(116.dp).background(Color(0x26FFFFFF), CircleShape), contentAlignment = Alignment.Center) {
                    // Loading (the clip is downloading) or starting (tapped, not heard yet): a spinner where the symbol is.
                    if (dim) CircularProgressIndicator(Modifier.size(64.dp).testTag(if (r.audioLoading) "play-loading" else "play-starting"), color = fg, strokeWidth = 5.dp)
                    else Icon(if (c.playing) Icons.Filled.Replay else Icons.Filled.PlayArrow, if (c.playing) "Restart" else "Play", Modifier.size(84.dp), tint = fg)
                }
            }
            Text(when { r.audioLoading -> "Loading audio…"; c.starting -> "Starting…"; c.playing -> "Tap to restart"; r.played -> "Tap to replay"; else -> "Tap to play" }, fontSize = 21.sp, fontWeight = FontWeight.Bold, color = fg, modifier = Modifier.padding(top = 24.dp))
            Text(if (dim) "Wait a moment" else "Hold to play slowly", fontSize = 14.sp, color = fg.copy(alpha = 0.75f), modifier = Modifier.padding(top = 6.dp))
            PlaybackBar(c, fg, Modifier.width(200.dp).padding(top = 28.dp))
        }
    }
}

/** The wide Replay button under the answer: same gestures as the big one, with the playback bar along its bottom. */
@Composable
private fun PlayStrip(c: Controller, modifier: Modifier) {
    var pressed by remember { mutableStateOf(false) }
    val fg = Color.White
    val bg = Brush.linearGradient(listOf(Pal.a1, Pal.a2))
    val dim = c.rev.audioLoading || c.starting
    Box(modifier.clip(RoundedCornerShape(20.dp)).background(bg).let { if (pressed && !dim) it.background(Color(0x26000000)) else it }
        .let { if (dim) it.background(Color(0x59000000)) else it }.playGestures(c, !c.rev.audioLoading) { pressed = it }.testTag("play"), contentAlignment = Alignment.Center) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.alpha(if (dim) 0.6f else 1f)) {
            Box(Modifier.size(30.dp), contentAlignment = Alignment.Center) {
                if (dim) CircularProgressIndicator(Modifier.size(24.dp).testTag("play-starting"), color = fg, strokeWidth = 2.5.dp)
                else Icon(if (c.playing) Icons.Filled.Replay else Icons.Filled.PlayArrow, null, Modifier.size(30.dp), tint = fg)
            }
            Spacer(Modifier.size(8.dp))
            Column {
                Text(when { c.rev.audioLoading -> "Loading…"; c.starting -> "Starting…"; c.playing -> "Restart"; else -> "Replay" }, fontSize = 18.sp, color = fg)
                Text(if (dim) "wait a moment" else "hold: slow", style = MaterialTheme.typography.labelSmall, color = fg.copy(alpha = 0.7f))
            }
        }
        PlaybackBar(c, fg, Modifier.align(Alignment.BottomCenter).fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp))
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
private fun TappableKo(p: Prompt, onWord: (String) -> Unit, onMiss: () -> Unit = {}, selected: String? = null, center: Boolean = false, size: Int = 30) {
    val dark = isSystemInDarkTheme()
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val mark = MaterialTheme.colorScheme.primary.copy(alpha = 0.28f)
    val joined = remember(p.ko) { WordJoined(p.ko) }
    val segs = remember(p) { validSegs(p.segs, p.ko.length) }
    val text = remember(p, dark, selected) {
        buildAnnotatedString {
            var at = 0
            // Drawn with word joiners (no line break inside a word, only at spaces); spans use the mapped offsets.
            for (s in segs) {
                append(joined.text.substring(joined.toMapped(at), joined.toMapped(s.a)))
                val style = when (p.words[s.lemma]?.state) {
                    "unknown" -> SpanStyle(color = WordColors.unknown(dark))
                    "learning" -> SpanStyle(color = WordColors.learning(dark)) // (no underline: only the card's own word has one, Alex 2026-12-24)
                    "probable" -> SpanStyle(textDecoration = TextDecoration.Underline)
                    "ignored" -> SpanStyle(color = muted)
                    else -> SpanStyle()
                }.let { st ->
                    // The word this card is about: a green to teal gradient with an underline.
                    if (s.lemma == p.lemma && p.words[s.lemma]?.state != "ignored") SpanStyle(brush = Brush.horizontalGradient(if (dark) listOf(Color(0xFF8FE0BB), Color(0xFF86D3E0)) else listOf(Color(0xFF2F8A66), Color(0xFF3A9A96))),
                        textDecoration = TextDecoration.Underline).merge(st.copy(color = Color.Unspecified, textDecoration = TextDecoration.Underline)) else st
                }.let { if (s.lemma == selected) it.merge(SpanStyle(background = mark)) else it } // the word whose popup is open
                withStyle(style) { append(joined.text.substring(joined.toMapped(s.a), joined.toMapped(s.b))) }
                at = s.b
            }
            append(joined.text.substring(joined.toMapped(at)))
        }
    }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val slop = with(LocalDensity.current) { 24.dp.toPx() }
    Text(
        text, fontSize = size.sp, lineHeight = (size * 1.6f).sp, fontWeight = FontWeight.Bold,
        textAlign = if (center) TextAlign.Center else TextAlign.Start,
        onTextLayout = { layout = it },
        modifier = Modifier.testTag("ans-ko").pointerInput(p) {
            detectTapGestures { pos ->
                val l = layout ?: return@detectTapGestures
                // Each word's character boxes (per line); the tap goes to the nearest word within 24 dp, so a
                // one-syllable word is easy to hit. A tap near no word does nothing (onMiss).
                val boxes = segs.map { s ->
                    (joined.toMapped(s.a) until joined.toMapped(s.b)).filter { text.text[it] != WORD_JOINER }.map {
                        l.getBoundingBox(it).let { r -> HitBox(r.left, r.top, r.right, r.bottom) }
                    }
                }
                nearestWord(boxes, pos.x, pos.y, slop)?.let { onWord(segs[it].lemma) } ?: onMiss()
            }
        },
    )
}

/** Popup for one word (centred, the rest dimmed; a tap outside or Back closes it): meaning, hanja, state and
 *  Known / Learning / Unknown, the priority of a learning word, and a "Learn this meaning" button per meaning. On a listening answer
 *  [p] is the sentence (tap another word to switch, Ask AI needs it) and [local] the sentence's data for the word; on a spelling answer both are
 *  null and the word's data is GET /words/:lemma/info alone. Changes are applied at once and sent in the background. */
@Composable
private fun WordSheet(c: Controller, p: Prompt?, lemma: String, local: WordInfo?, onPick: (String) -> Unit, onClose: () -> Unit) {
    val uri = LocalUriHandler.current
    LaunchedEffect(lemma) { c.loadWordInfo(lemma) }
    val info = popupData(local, c.wordInfo[lemma])
    Dialog(onClose, DialogProperties(usePlatformDefaultWidth = false)) {
        // A little smaller than the screen, so there is room around it to tap and close.
        Surface(
            Modifier.fillMaxWidth(0.9f).heightIn(max = (LocalConfiguration.current.screenHeightDp * 0.72f).dp).testTag("word-sheet"),
            shape = RoundedCornerShape(24.dp), color = Pal.sheet, border = BorderStroke(1.dp, Pal.line),
        ) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 16.dp)) {
                // Fixed at the top: the sentence (tap another word to switch to it), the word and the Dictionary link.
                if (p != null) {
                    TappableKo(p, onWord = onPick, selected = lemma, center = true, size = 24)
                    HorizontalDivider(Modifier.padding(vertical = 6.dp))
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(baseOf(lemma), fontSize = 24.sp, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("ws-lemma"))
                        if (info.base != null && info.en.isNotEmpty()) Text("separate meaning: ${info.en}", Modifier.testTag("ws-sense"), style = MaterialTheme.typography.bodySmall, color = Pal.sub)
                    }
                    // Ask AI what the word is doing in this sentence (a chat with Gemini over this popup). Only where there is a sentence (not on spelling answers).
                    if (p != null) TextButton({ c.openChat(p, lemma) }, Modifier.testTag("ws-ask"), enabled = p.sentenceId != null) {
                        Icon(Icons.Filled.AutoAwesome, null, Modifier.size(18.dp), tint = androidx.compose.ui.graphics.Color(0xFF9B72F2)); Spacer(Modifier.size(6.dp)); Text("Ask AI")
                    }
                    TextButton({ uri.openUri(dictLink(lemma)) }, Modifier.testTag("ws-dict")) { Text("Dictionary ↗") }
                }
                // Only the meanings scroll.
                Column(Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()).padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (info.meanings.isEmpty()) Text(info.en.ifEmpty { if (info.remote) "No meaning found" else "No meaning found (offline)" }, modifier = Modifier.testTag("ws-en"))
                    else MeaningList(c, lemma, info)
                    // Older sentences have no list of meanings: their hanja are shown here, otherwise they are inside the meanings.
                    if (info.meanings.isEmpty()) for (h in info.hanja) HanjaBlock(h)
                }
                // Fixed at the bottom: the state and Known / Learning / Unknown (applied at once, sent in the background).
                HorizontalDivider(Modifier.padding(bottom = 8.dp))
                if (info.state == "probable" || info.state == "ignored") Text(wordStateLabel(info.state), fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(bottom = 6.dp).testTag("ws-state"))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for ((status, label) in listOf("known" to "Known", "learning" to "Learning", "unknown" to "Unknown")) {
                        val mod = Modifier.weight(1f).testTag("ws-$status")
                        val pad = PaddingValues(horizontal = 4.dp, vertical = 8.dp) // ("Unknown" fits on one line)
                        if (info.state == status) Button({ c.setWordState(lemma, status) }, mod, contentPadding = pad) { Text(label, maxLines = 1, softWrap = false) }
                        else FilledTonalButton({ c.setWordState(lemma, status) }, mod, contentPadding = pad) { Text(label, maxLines = 1, softWrap = false) }
                    }
                }
                c.wordNotes[lemma]?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 6.dp).testTag("ws-note")) }
                // Just after adding the word as learning: its priority with all ten chips showing, for a while. Otherwise a learning word always has its
                // "Priority N" row here (tap Change for the chips). Nothing when the vocab API sends no priorities. A separate meaning has no automatic reset.
                val added = c.addedPriority[lemma]?.takeIf { info.state == "learning" }
                val canReset = '#' !in lemma
                if (added != null) PriorityControl(lemma, added.first, added.second, { c.wordPriority(lemma, it) }, Modifier.padding(top = 8.dp), canReset = canReset)
                else if (info.state == "learning" && info.priority != null) PriorityControl(lemma, info.priority, info.prioritySource, { c.wordPriority(lemma, it) }, Modifier.padding(top = 8.dp), collapsible = true, canReset = canReset)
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
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) { // (first-line baselines line up, see HanjaTable)
                Text(ch[0], fontSize = 20.sp, fontFamily = FontFamily.Serif, color = Pal.gold, textDecoration = TextDecoration.Underline,
                    modifier = Modifier.alignByBaseline().clickable { uri.openUri(hanjaLink(ch[0])) }.testTag("ws-hanja-char"))
                Text(ch[1], Modifier.alignByBaseline(), fontWeight = FontWeight.Bold)
                Text(ch[2], Modifier.weight(1f).alignByBaseline(), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/** The meanings as one numbered list, each with its definitions and hanja, and (when the info route answered) "Learn this meaning", or
 *  "Learning · Priority N" with Change and "Stop studying" when a variant already studies it. */
@Composable
private fun MeaningList(c: Controller, lemma: String, info: PopupData) {
    var stopping by remember { mutableStateOf<Pair<String, String>?>(null) } // (variant key, gloss) of the confirmation on screen
    stopping?.let { (key, gloss) -> StopMeaningDialog(c, key, gloss) { stopping = null } }
    Column(Modifier.fillMaxWidth().testTag("ws-meanings"), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        info.meanings.forEachIndexed { i, m ->
            Column(Modifier.fillMaxWidth().testTag("ws-meaning"), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { // (first-line baselines line up, see HanjaTable)
                    Text("${i + 1}.", Modifier.alignByBaseline(), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(m.g, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f, fill = false).alignByBaseline())
                    if (m.p.isNotEmpty()) Text(m.p, Modifier.alignByBaseline(), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.tertiary)
                }
                Column(Modifier.padding(start = 24.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (d in m.d) Text("• $d", Modifier.testTag("ws-def"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    // The hanja of this meaning; a spelling with no character details (a loanword's origin) is plain text.
                    if (m.h.isNotEmpty()) info.hanja.firstOrNull { it.sp == m.h }?.let { HanjaBlock(it) }
                        ?: Text(m.h, fontFamily = FontFamily.Serif, modifier = Modifier.testTag("ws-hanja"))
                    MeaningActions(c, lemma, m.g, m.p, m.d.firstOrNull().orEmpty(), meaningAction(m, lemma, info.remote)) { key -> stopping = key to m.g }
                }
            }
        }
    }
}

/** "Stop studying “gloss”?" with its confirmation (the variant goes to unknown; cards and history are kept). */
@Composable
fun StopMeaningDialog(c: Controller, key: String, gloss: String, onDone: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDone, modifier = Modifier.testTag("ws-stop-confirm"),
        text = { Text(stopConfirmText(gloss)) },
        confirmButton = { TextButton({ c.stopMeaning(key); onDone() }, Modifier.testTag("ws-stop-yes")) { Text("Stop studying") } },
        dismissButton = { TextButton(onDone, Modifier.testTag("ws-stop-no")) { Text("Cancel") } },
    )
}

/** The Learn / Learning part under one meaning (popup and Words page): a button, or the label with Change and Stop studying, and a line about the last tap. */
@Composable
fun MeaningActions(c: Controller, lemma: String, gloss: String, pos: String, detail: String, action: MeaningAction, onStop: (String) -> Unit) {
    val base = baseOf(lemma)
    when (action) {
        MeaningAction.Hidden -> {}
        MeaningAction.Learn -> {
            val st = c.learnState[c.learnKey(base, gloss)]
            FilledTonalButton({ c.learnMeaning(base, gloss, pos, detail) }, Modifier.testTag("ws-learn"), enabled = st != "busy", contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp)) {
                Text(if (st == "busy") "Adding…" else "Learn this meaning", fontSize = 14.sp)
            }
            learnMessage(st).takeIf { it.isNotEmpty() }?.let { Text(it, Modifier.testTag("ws-learn-note"), style = MaterialTheme.typography.bodySmall, color = if (st == "done") Pal.accentText else MaterialTheme.colorScheme.error) }
        }
        is MeaningAction.Learning -> {
            var open by remember(action.key) { mutableStateOf(false) }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(learningLabel(action.priority), Modifier.testTag("ws-studied"), fontWeight = FontWeight.SemiBold, color = CountColors.learning(isSystemInDarkTheme()), style = MaterialTheme.typography.bodyMedium)
                Box(Modifier.weight(1f))
                if (action.priority != null) TextButton({ open = !open }, Modifier.testTag("ws-prio-change")) { Text(if (open) "Done" else "Change") }
                TextButton({ onStop(action.key) }, Modifier.testTag("ws-stop")) { Text("Stop studying") }
            }
            if (open && action.priority != null) PriorityChips(action.key, action.priority) { n -> if (n != null) c.wordPriority(action.key, n) }
            learnMessage(c.learnState[c.learnKey(base, gloss)]).takeIf { it.isNotEmpty() }?.let { Text(it, Modifier.testTag("ws-learn-note"), style = MaterialTheme.typography.bodySmall, color = Pal.accentText) }
        }
    }
}

@Composable
private fun RatingRow(c: Controller, card: Card, suggested: Int?, leading: (@Composable () -> Unit)? = null) {
    val now = System.currentTimeMillis()
    @Composable
    fun Btn(rating: Int, label: String, tag: String, step: io.github.alexknight0.koreansrs.model.Step?, mod: Modifier) {
        val p = Pal
        val again = rating == 1
        // Soft red / green gradient tiles with coloured text; the suggested one (spelling) has a thicker border in its colour.
        val text = if (again) p.againText else p.goodText
        GradButton({ c.rate(rating) }, if (again) p.againBrush else p.goodBrush, mod.testTag(tag), border = if (suggested == rating) BorderStroke(2.dp, text.copy(alpha = 0.8f)) else null) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(label, fontSize = 18.sp, fontWeight = FontWeight.Bold, color = text)
                step?.let { Text(spanLabel(maxOf(0L, it.inMs ?: (it.due - now))), fontSize = 13.sp, color = text.copy(alpha = 0.8f), textAlign = TextAlign.Center) }
            }
        }
    }
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        leading?.invoke()
        Btn(1, "Again", "again", card.preview?.again, Modifier.weight(1f).height(BOTTOM_ROW_H))
        Btn(3, "Good", "good", card.preview?.good, Modifier.weight(1f).height(BOTTOM_ROW_H))
    }
}
