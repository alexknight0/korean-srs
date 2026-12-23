package io.github.alexknight0.koreansrs.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import io.github.alexknight0.koreansrs.ChatConv
import io.github.alexknight0.koreansrs.ChatMsg
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.chatChips

// Gemini's colours, for the spark and the "Thinking" shimmer (as in the Smarter Subtitles chat).
private val GEMINI_BLUE = Color(0xFF4F8BFF)
private val GEMINI_VIOLET = Color(0xFF9B72F2)

/**
 * Ask AI: a chat with Gemini about one word of the sentence, over the word popup (Back or ✕ closes it and the popup is
 * still there). The sentence with the word marked stays at the top; the answer streams in below; follow-up questions
 * go in the box at the bottom, which stays above the keyboard.
 */
@Composable
fun ChatSheet(c: Controller, conv: ChatConv) {
    Dialog(c::closeChat, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Surface(Modifier.fillMaxSize().background(Pal.background).testTag("chat"), color = androidx.compose.ui.graphics.Color.Transparent) {
            Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding()) {
                ChatHeader(c, conv)
                ChatContext(conv)
                HorizontalDivider()
                ChatMessages(c, conv, Modifier.weight(1f))
                ChatInput(c, conv)
            }
        }
    }
}

@Composable
private fun ChatHeader(c: Controller, conv: ChatConv) {
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Spark(Modifier.size(22.dp))
        Spacer(Modifier.size(10.dp))
        Column(Modifier.weight(1f)) {
            Text("Ask AI", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            Text(conv.lemma ?: "Whole sentence", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("chat-lemma"))
        }
        IconButton(c::askAgain, Modifier.testTag("chat-again"), enabled = !conv.streaming && conv.messages.isNotEmpty()) {
            Icon(Icons.Filled.Refresh, "Ask again")
        }
        IconButton(c::closeChat, Modifier.testTag("chat-close")) { Icon(Icons.Filled.Close, "Close") }
    }
}

/** The sentence with the asked-about word highlighted, and its English. */
@Composable
private fun ChatContext(conv: ChatConv) {
    val hi = MaterialTheme.colorScheme.primary
    val wj = remember(conv.ko) { WordJoined(conv.ko) } // (words don't break across lines)
    val a = if (conv.whole) 0 else wj.toMapped(conv.start)
    val b = if (conv.whole) 0 else wj.toMapped(conv.end)
    val ko = buildAnnotatedString {
        append(wj.text.substring(0, a))
        pushStyle(SpanStyle(color = hi, fontWeight = FontWeight.Bold, background = hi.copy(alpha = 0.14f)))
        append(wj.text.substring(a, b))
        pop()
        append(wj.text.substring(b))
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(ko, fontSize = 22.sp, lineHeight = 34.sp, textAlign = TextAlign.Center, modifier = Modifier.testTag("chat-ko"))
        if (conv.en.isNotEmpty()) Text(conv.en, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
private fun ChatMessages(c: Controller, conv: ChatConv, modifier: Modifier) {
    val list = rememberLazyListState()
    val waiting = conv.streaming && conv.messages.lastOrNull()?.role != "model"
    val count = conv.messages.size + if (waiting) 1 else 0
    // Follow the answer as it grows (the last item's length changes as text streams in).
    val chips = !conv.streaming && conv.messages.lastOrNull()?.let { it.role == "model" && !it.error } == true
    LaunchedEffect(count, conv.messages.lastOrNull()?.text?.length, chips) { if (count > 0) list.animateScrollToItem(count - 1 + if (chips) 1 else 0, Int.MAX_VALUE / 2) }
    LazyColumn(modifier.fillMaxWidth().testTag("chat-messages"), state = list, contentPadding = androidx.compose.foundation.layout.PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)) {
        itemsIndexed(conv.messages) { i, m ->
            if (m.role == "user") UserBubble(m) else ModelAnswer(c, m, writing = conv.streaming && i == conv.messages.lastIndex)
        }
        if (waiting) item { Thinking() }
        // Suggested follow-ups under the last finished answer (a fixed list, see chatChips).
        val last = conv.messages.lastOrNull()
        if (!conv.streaming && last?.role == "model" && !last.error && last.text.isNotBlank()) item { ChatChips(c, conv) }
    }
}

@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun ChatChips(c: Controller, conv: ChatConv) {
    androidx.compose.foundation.layout.FlowRow(Modifier.fillMaxWidth().testTag("chat-chips"), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (q in chatChips(conv.whole)) {
            androidx.compose.material3.AssistChip({ c.sendChat(q) }, { Text(q) }, Modifier.testTag("chat-chip"))
        }
    }
}

@Composable
private fun UserBubble(m: ChatMsg) {
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
        Text(m.text, Modifier.widthIn(max = 300.dp).clip(RoundedCornerShape(18.dp, 18.dp, 4.dp, 18.dp))
            .background(MaterialTheme.colorScheme.primaryContainer).padding(horizontal = 14.dp, vertical = 9.dp).testTag("chat-user"),
            color = MaterialTheme.colorScheme.onPrimaryContainer)
    }
}

@Composable
private fun ModelAnswer(c: Controller, m: ChatMsg, writing: Boolean) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Spark(Modifier.size(14.dp), spinning = writing)
            Spacer(Modifier.size(6.dp))
            Text("Gemini", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (m.error) {
            Text(m.text, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("chat-error"))
            OutlinedButton(c::retryChat, Modifier.testTag("chat-retry")) { Text("Try again") }
        } else {
            AnswerText(m.text + if (writing) " ▍" else "")
            if (m.stopped) Text("(stopped)", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** The answer's Markdown: one Text per line, markers hanging to the left, a small gap for each blank line. */
@Composable
private fun AnswerText(text: String) {
    val body = MaterialTheme.typography.bodyLarge.copy(lineHeight = 24.sp)
    Column(Modifier.fillMaxWidth().testTag("chat-answer"), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        for (b in chatMarkdown(text)) {
            Row(Modifier.padding(start = (b.level * 18).dp, top = if (b.gap) 8.dp else 0.dp)) {
                if (b.marker.isNotEmpty()) Text(b.marker, style = body, modifier = Modifier.widthIn(min = if (b.marker == "•") 16.dp else 22.dp))
                Text(b.text, style = if (b.heading) body.copy(fontWeight = FontWeight.Bold, fontSize = 18.sp) else body)
            }
        }
    }
}

/** While waiting for the first words: "Thinking" and three shimmering bars. */
@Composable
private fun Thinking() {
    val t = rememberInfiniteTransition(label = "thinking")
    val a by t.animateFloat(0.35f, 1f, infiniteRepeatable(tween(700), RepeatMode.Reverse), label = "a")
    Column(Modifier.fillMaxWidth().testTag("chat-thinking"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Spark(Modifier.size(14.dp), spinning = true)
            Spacer(Modifier.size(6.dp))
            Text("Thinking", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.alpha(a))
        }
        for (w in listOf(0.92f, 0.78f, 0.55f)) {
            Box(Modifier.fillMaxWidth(w).height(12.dp).alpha(a * 0.7f).clip(RoundedCornerShape(6.dp))
                .background(Brush.horizontalGradient(listOf(GEMINI_BLUE.copy(alpha = 0.35f), GEMINI_VIOLET.copy(alpha = 0.35f)))))
        }
    }
}

@Composable
private fun Spark(modifier: Modifier, spinning: Boolean = false) {
    val angle = if (spinning) {
        val t = rememberInfiniteTransition(label = "spark")
        t.animateFloat(0f, 360f, infiniteRepeatable(tween(1600)), label = "spin").value
    } else 0f
    Icon(Icons.Filled.AutoAwesome, null, modifier.rotate(angle), tint = GEMINI_VIOLET)
}

@Composable
private fun ChatInput(c: Controller, conv: ChatConv) {
    var text by rememberSaveable(conv.key) { mutableStateOf("") }
    val blocked = conv.messages.lastOrNull()?.error == true || conv.messages.isEmpty()
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(text, { text = it }, Modifier.weight(1f).testTag("chat-input"), placeholder = { Text("Ask a follow-up question") },
            maxLines = 4, shape = RoundedCornerShape(24.dp), enabled = !blocked || conv.streaming,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Default))
        Spacer(Modifier.size(8.dp))
        if (conv.streaming) {
            FilledIconButton(c::stopChat, Modifier.size(48.dp).testTag("chat-stop")) { Icon(Icons.Filled.Stop, "Stop") }
        } else {
            FilledIconButton({ c.sendChat(text); text = "" }, Modifier.size(48.dp).testTag("chat-send"), enabled = text.isNotBlank() && !blocked) {
                Icon(Icons.AutoMirrored.Filled.Send, "Send")
            }
        }
    }
}
