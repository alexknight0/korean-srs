package io.github.alexknight0.koreansrs.ui

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight

/** One line of an answer: [marker] (•, "1." or "") hangs left of [text]; [level] is the bullet nesting;
 *  [gap] = a blank line came before it in the answer. */
data class MdBlock(val text: AnnotatedString, val marker: String = "", val level: Int = 0, val heading: Boolean = false, val gap: Boolean = false)

/**
 * Gemini's answer (Markdown) as styled lines, never as HTML: headings (#), bullets (- or *, shown as •, nested by
 * indent), numbered items, **bold**, *italic* / _italic_ and `code`. Each line is drawn as its own Text, so a wrapped
 * bullet lines up under its text and blank lines become a small gap. Anything else stays as written.
 */
fun chatMarkdown(text: String): List<MdBlock> {
    val out = ArrayList<MdBlock>()
    var gap = false
    for (raw in text.replace("\r", "").split("\n")) {
        if (raw.isBlank()) { gap = out.isNotEmpty(); continue }
        val level = raw.takeWhile { it == ' ' }.length / 2
        val line = raw.trim()
        val heading = Regex("^#{1,6}\\s+(.*)$").find(line)
        val bullet = Regex("^[-*+]\\s+(.*)$").find(line)
        val number = Regex("^(\\d+[.)])\\s+(.*)$").find(line)
        out += when {
            heading != null -> MdBlock(inlineText(heading.groupValues[1]), heading = true, gap = gap)
            bullet != null -> MdBlock(inlineText(bullet.groupValues[1]), "•", level, gap = gap)
            number != null -> MdBlock(inlineText(number.groupValues[2]), number.groupValues[1], level, gap = gap)
            else -> MdBlock(inlineText(line), gap = gap)
        }
        gap = false
    }
    return out
}

/** The answer's lines joined as plain text (for tests and copying). */
fun List<MdBlock>.plain() = joinToString("\n") { (if (it.marker.isEmpty()) "" else it.marker + " ") + it.text.text }

fun inlineText(s: String): AnnotatedString = buildAnnotatedString { inline(s) }

/** **bold**, *italic*, _italic_ and `code` inside one line; an unmatched marker is kept as text. */
private fun AnnotatedString.Builder.inline(s: String) {
    var i = 0
    while (i < s.length) {
        val rest = s.substring(i)
        val m = when {
            rest.startsWith("**") -> Regex("^\\*\\*(.+?)\\*\\*").find(rest)?.let { it to SpanStyle(fontWeight = FontWeight.Bold) }
            rest.startsWith("`") -> Regex("^`([^`]+)`").find(rest)?.let { it to SpanStyle(fontFamily = FontFamily.Monospace) }
            rest.startsWith("*") -> Regex("^\\*([^*\\s][^*]*?)\\*").find(rest)?.let { it to SpanStyle(fontStyle = FontStyle.Italic) }
            rest.startsWith("_") && (i == 0 || !s[i - 1].isLetterOrDigit()) -> Regex("^_([^_\\s][^_]*?)_(?![\\p{L}\\d])").find(rest)?.let { it to SpanStyle(fontStyle = FontStyle.Italic) }
            else -> null
        }
        if (m != null) {
            pushStyle(m.second); inline(m.first.groupValues[1]); pop()
            i += m.first.value.length
        } else {
            append(s[i]); i++
        }
    }
}
