package io.github.alexknight0.koreansrs.handsfree

/** What the user can say in hands-free listening mode. */
enum class Command { STOP, ENGLISH, GOOD, AGAIN, UNDO, REPEAT, EXIT }

/** Longer utterances are speech (the user talking, a TV), not a command. */
private const val MAX_TOKENS = 5

/** Phrases (as whole words, anywhere in the utterance) that beat the single-word table: "play again" is not Again. */
private val PHRASES: List<Pair<List<String>, Command>> = listOf(
    listOf("stop", "listening") to Command.EXIT, listOf("turn", "off") to Command.EXIT, listOf("switch", "off") to Command.EXIT,
    listOf("play", "again") to Command.REPEAT, listOf("start", "over") to Command.REPEAT, listOf("say", "it", "again") to Command.REPEAT,
    listOf("go", "back") to Command.UNDO, listOf("take", "back") to Command.UNDO, listOf("and", "do") to Command.UNDO,
    listOf("shut", "up") to Command.STOP,
    listOf("got", "it") to Command.GOOD,
    listOf("in", "english") to Command.ENGLISH,
)

private fun words(c: Command, s: String) = s.split(" ").associateWith { c }

/** Words that mean a command wherever they are in a short utterance. */
private val STRICT: Map<String, Command> =
    words(Command.STOP, "stop stopped pause halt wait quiet enough") +
        words(Command.ENGLISH, "english translate translation meaning inglish englis") +
        words(Command.GOOD, "good goods gud great correct right yes yeah perfect nice") +
        words(Command.AGAIN, "again fail failed fails wrong incorrect nope agin") +
        words(Command.UNDO, "undo undone undue") +
        words(Command.REPEAT, "repeat replay play resume continue start restart korean") +
        words(Command.EXIT, "exit end quit leave close")

/** Common mis-hearings of a command. Only counted when the whole utterance is that one word ("could you" is not Good). */
private val LOOSE: Map<String, Command> =
    words(Command.GOOD, "could gut god goat") + words(Command.AGAIN, "fell file fall no gain") + words(Command.STOP, "stock stuff") +
        words(Command.ENGLISH, "ingles inglis england") + words(Command.REPEAT, "repeats repeated replace")

internal fun tokens(text: String): List<String> =
    text.lowercase().map { if (it.isLetter() || it == '\'') it else ' ' }.joinToString("").split(' ').filter { it.isNotEmpty() }

private fun containsRun(t: List<String>, run: List<String>) =
    t.size >= run.size && (0..t.size - run.size).any { i -> t.subList(i, i + run.size) == run }

/** The command in one recognised utterance, or null. */
fun parseOne(text: String): Command? {
    val t = tokens(text)
    if (t.isEmpty() || t.size > MAX_TOKENS) return null
    PHRASES.firstOrNull { containsRun(t, it.first) }?.let { return it.second }
    val found = t.mapNotNull { STRICT[it] }.toSet()
    if (found.size == 1) return found.first()
    if (found.size > 1) return null // "good again": two commands, so none
    if (t.size == 1) return LOOSE[t[0]] ?: fuzzy(t[0])
    return null
}

/** A single long word one letter away from exactly one command word ("englsh", "repeet", "resum"): the recognizer's usual
 *  slips on a short command. Only words of 6+ letters, so short ones ("great" / "treat") are never guessed. */
private fun fuzzy(w: String): Command? {
    if (w.length < 6) return null
    val hits = STRICT.filter { (k, _) -> k.length >= 6 && editsAtMostOne(w, k) }.values.toSet()
    return hits.singleOrNull()
}

private fun editsAtMostOne(a: String, b: String): Boolean {
    if (kotlin.math.abs(a.length - b.length) > 1) return false
    var i = 0; var j = 0; var edits = 0
    while (i < a.length && j < b.length) {
        if (a[i] == b[j]) { i++; j++; continue }
        if (++edits > 1) return false
        when { a.length > b.length -> i++; a.length < b.length -> j++; else -> { i++; j++ } }
    }
    return edits + (a.length - i) + (b.length - j) <= 1
}

/** The command in the recognizer's alternatives (best first): the first alternative that holds one wins. */
fun parseCommand(alternatives: List<String>): Command? = alternatives.firstNotNullOfOrNull { parseOne(it) }
