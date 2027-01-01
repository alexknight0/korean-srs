package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.HanjaSpelling
import io.github.alexknight0.koreansrs.model.MeaningV
import io.github.alexknight0.koreansrs.model.VariantRef
import io.github.alexknight0.koreansrs.model.WordInfo
import io.github.alexknight0.koreansrs.model.WordInfoFull
import java.text.Normalizer

/** What the word popup shows, merged from the sentence's own word data (listening; works offline) and GET /words/:lemma/info
 *  (route data wins for meanings, priority and variants). Pure, so it is unit tested. */
data class PopupData(
    val en: String,
    val hanja: List<HanjaSpelling>,
    val meanings: List<MeaningV>,
    val state: String,
    val base: String?,
    val priority: Int?,
    val prioritySource: String?,
    /** The route answered for this lemma: only then are the Learn / Learning actions shown (offline there is nothing to write to). */
    val remote: Boolean,
)

fun popupData(local: WordInfo?, remote: WordInfoFull?): PopupData {
    val routeMeanings = remote?.meanings.orEmpty()
    return PopupData(
        en = remote?.en?.takeIf { it.isNotEmpty() } ?: local?.en.orEmpty(),
        hanja = remote?.hanja?.takeIf { it.isNotEmpty() } ?: local?.hanja.orEmpty(),
        meanings = if (routeMeanings.isNotEmpty()) routeMeanings else local?.meanings.orEmpty().map { MeaningV(it.g, it.p, it.d, it.h) },
        // (the sentence's own state is patched at once by a tap; the route's copy is patched too, so either is current)
        state = local?.state ?: remote?.state ?: "unknown",
        base = local?.base ?: remote?.base,
        priority = remote?.priority?.takeIf { (local?.state ?: remote.state) == "learning" },
        prioritySource = remote?.prioritySource,
        remote = remote != null,
    )
}

/** What a meaning row of the popup offers. */
sealed interface MeaningAction {
    /** Nothing: offline, or the popup is a separate meaning's own. */
    data object Hidden : MeaningAction
    /** Not studied: "Learn this meaning". */
    data object Learn : MeaningAction
    /** Studied as variant [key]: "Learning · Priority N" and "Stop studying". */
    data class Learning(val key: String, val priority: Int?, val source: String?) : MeaningAction
}

/** The action of meaning [m] in the popup of [lemma]. */
fun meaningAction(m: MeaningV, lemma: String, remote: Boolean): MeaningAction {
    if (!remote || '#' in lemma) return MeaningAction.Hidden
    val v = m.variant
    return if (v != null && v.status == "learning") MeaningAction.Learning(v.key, v.priority, v.prioritySource) else MeaningAction.Learn
}

private fun norm(t: String) = Normalizer.normalize(t, Normalizer.Form.NFC).trim().lowercase()
private fun parts(t: String) = norm(t).split(Regex("\\s*;\\s*")).filter { it.isNotEmpty() }

/** Is the variant with gloss [variantGloss] the meaning [gloss]? Same rule as the Worker (words.js glossMatches) and the website:
 *  equal ignoring case, or one is a `;`-part of the other. */
fun glossMatches(gloss: String, variantGloss: String): Boolean {
    val a = norm(gloss); val b = norm(variantGloss)
    if (a.isEmpty() || b.isEmpty()) return false
    return a == b || b in parts(a) || a in parts(b)
}

/** The variant studying [gloss] (a learning one wins over a stopped one), or null. */
fun variantFor(gloss: String, variants: List<VariantRef>): VariantRef? {
    val hits = variants.filter { glossMatches(gloss, it.gloss) }
    return hits.firstOrNull { it.status == "learning" } ?: hits.firstOrNull()
}

/** A gloss of a Words row's Senses block with what to offer: Learn (not studied) or Learning (variant [key]). */
data class SenseRow(val gloss: String, val action: MeaningAction)

/** The Senses rows of a word's detail: [glosses] (the row's own senses, else the route's meanings) against the base's [variants]. */
fun senseRows(glosses: List<String>, variants: List<VariantRef>, remote: Boolean): List<SenseRow> = glosses.map { g ->
    val v = variantFor(g, variants)
    SenseRow(g, when {
        !remote -> MeaningAction.Hidden
        v != null && v.status == "learning" -> MeaningAction.Learning(v.key, v.priority, v.prioritySource)
        else -> MeaningAction.Learn
    })
}

/** "Learning · Priority 5" (no priority known: just "Learning"). */
fun learningLabel(priority: Int?) = if (priority == null) "Learning" else "Learning · Priority $priority"

/** The line under a meaning after Learn was tapped. */
fun learnMessage(state: String?) = when {
    state == "done" -> "Added. Sentences and cards are made on the next sync (a few minutes)."
    state == "offline" -> "You need to be online to add a meaning. Tap to try again."
    state == "off" -> "Word changes are switched off on the server."
    state == "failed" -> "Couldn't save, nothing changed. Tap to try again."
    else -> ""
}

/** The confirmation text of "Stop studying". */
fun stopConfirmText(gloss: String) = "Stop studying “$gloss”? Its cards and history are kept; you can learn it again any time."
