package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.Card
import io.github.alexknight0.koreansrs.model.Preview
import io.github.alexknight0.koreansrs.model.Prompt
import io.github.alexknight0.koreansrs.model.Step

fun resource(name: String): String =
    checkNotNull(object {}.javaClass.classLoader.getResourceAsStream(name)) { "$name missing" }.readBytes().decodeToString()

/** A spelling card whose Good makes it a review card days away and whose Again is a learning step at [now]+[againMs]. */
fun spelling(lemma: String, now: Long = 1_000_000L, againMs: Long = 60_000, isNew: Boolean = true) = Card(
    id = "$lemma:spelling", lemma = lemma, kind = "spelling", isNew = isNew, state = if (isNew) 0 else 2,
    preview = Preview(good = Step(now + 86_400_000L * 3, 2, 5.0), again = Step(now + againMs, 1, 0.2)),
    prompt = Prompt(english = "word $lemma", ko = lemma),
)

fun listening(lemma: String, sid: String = "s-$lemma", now: Long = 1_000_000L) = Card(
    id = "$lemma:listening", lemma = lemma, kind = "listening", state = 2,
    preview = Preview(good = Step(now + 86_400_000L * 9, 2, 12.0), again = Step(now + 600_000, 3, 1.0)),
    prompt = Prompt(sentenceId = sid, audioUrl = "/audio/$sid", ko = "문장 $lemma", en = "sentence $lemma", lemma = lemma, word = "word $lemma"),
)
