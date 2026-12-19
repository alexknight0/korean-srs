package io.github.alexknight0.koreansrs.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** JSON used for the wire and for files: unknown keys are ignored, nulls are left out. Matches shared/api-contract.md. */
val MalmunJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
    coerceInputValues = true
}

@Serializable
data class Settings(
    @SerialName("learning_steps") val learningSteps: List<String> = listOf("1m", "10m"),
    @SerialName("new_per_day") val newPerDay: Int = 10,
    @SerialName("extra_new_step") val extraNewStep: Int = 10,
    @SerialName("desired_retention") val desiredRetention: Double = 0.9,
    @SerialName("known_threshold") val knownThreshold: Double = 21.0,
    @SerialName("revert_threshold") val revertThreshold: Double = 14.0,
    @SerialName("day_start_hour") val dayStartHour: Int = 4,
    val timezone: String = "Australia/Brisbane",
    @SerialName("lose_credit_for_all_words") val loseCreditForAllWords: Boolean = false,
    @SerialName("slow_replay_rate") val slowReplayRate: Double = 0.7,
)

@Serializable
data class SettingsResponse(val settings: Settings)

@Serializable
data class Counts(
    val learning: Int = 0,
    val review: Int = 0,
    @SerialName("new_available") val newAvailable: Int = 0,
    @SerialName("new_left") val newLeft: Int = 0,
    @SerialName("new_limit") val newLimit: Int = 0,
    @SerialName("introduced_today") val introducedToday: Int = 0,
    @SerialName("extra_new_today") val extraNewToday: Int = 0,
    @SerialName("needs_sentences") val needsSentences: Int = 0,
)

@Serializable
data class Step(val due: Long, val state: Int, val stability: Double = 0.0)

/** What a card becomes after each button (for button labels and offline play). */
@Serializable
data class Preview(val good: Step? = null, val again: Step? = null)

@Serializable
data class Hint(val pattern: String = "", val shown: List<Int> = emptyList())

/** Spelling prompts fill english/ko/origin/hint; listening prompts fill sentenceId/audioUrl/ko/en/lemma/word/origin. */
@Serializable
data class Prompt(
    val english: String? = null,
    val ko: String = "",
    val origin: String? = null,
    val hint: Hint? = null,
    val sentenceId: String? = null,
    val audioUrl: String? = null,
    val en: String? = null,
    val lemma: String? = null,
    val word: String? = null,
)

@Serializable
data class Card(
    val id: String,
    val lemma: String,
    val kind: String, // "spelling" | "listening"
    val state: Int = 0, // 0 new, 1 learning, 2 review, 3 relearning
    val due: Long? = null,
    val stability: Double = 0.0,
    val reps: Int = 0,
    val lapses: Int = 0,
    val isNew: Boolean = false,
    val english: String? = null,
    val origin: String? = null,
    val preview: Preview? = null,
    val prompt: Prompt = Prompt(),
    /** Local only: a learning card waits in the queue until this time (ms). Never sent by the server. */
    val localDue: Long? = null,
) {
    val isListening get() = kind == "listening"
}

@Serializable
data class Batch(
    val now: Long,
    val day: String = "",
    val settings: Settings = Settings(),
    val counts: Counts = Counts(),
    val cards: List<Card> = emptyList(),
)

/** What the app remembers about the last batch. */
@Serializable
data class BatchMeta(val now: Long, val day: String, val settings: Settings, val counts: Counts)

/** A review or undo event, exactly as POSTed to /sync/reviews. [kind] is null for a normal review. */
@Serializable
data class Event(
    val id: String,
    val cardId: String,
    val at: Long,
    val rating: Int? = null,
    val typed: String? = null,
    val sentenceId: String? = null,
    val kind: String? = null,
    val undoes: String? = null,
)

@Serializable
data class ReviewsRequest(val device: String, val events: List<Event>)

@Serializable
data class Rejected(val id: String, val reason: String = "")

/** A card whose state changed on the server (answered, or given passive credit). */
@Serializable
data class ServerCard(
    val id: String,
    val state: Int = 0,
    val due: Long? = null,
    val stability: Double = 0.0,
    val reps: Int = 0,
    val lapses: Int = 0,
    val preview: Preview? = null,
)

@Serializable
data class StatusChange(val lemma: String, val status: String)

@Serializable
data class ReviewsResponse(
    val applied: List<String> = emptyList(),
    val duplicate: List<String> = emptyList(),
    val rejected: List<Rejected> = emptyList(),
    val cards: List<ServerCard> = emptyList(),
    val statusChanges: List<StatusChange> = emptyList(),
    val now: Long = 0,
) {
    /** Ids the server has dealt with one way or another; the client may forget these events. */
    val acknowledged: Set<String> get() = (applied + duplicate + rejected.map { it.id }).toSet()
}

/** A word or sentence action waiting to be sent: type is "bad" (sentenceId), "suspend" or "known" (lemma). */
@Serializable
data class Op(val type: String, val sentenceId: String? = null, val lemma: String? = null)

@Serializable
data class ExtraNewResponse(val day: String = "", val extra: Int = 0)

@Serializable
data class DayCount(val day: String, val reviews: Int)

@Serializable
data class DueCounts(val now: Int = 0, val today: Int = 0)

@Serializable
data class PoolEntry(val lemma: String, val sentences: Int)

@Serializable
data class Totals(val words: Int = 0, @SerialName("vocab_cache") val vocabCache: Int = 0)

@Serializable
data class Stats(
    val now: Long = 0,
    @SerialName("reviews_per_day") val reviewsPerDay: List<DayCount> = emptyList(),
    val due: DueCounts = DueCounts(),
    val known: Int = 0,
    val learning: Int = 0,
    @SerialName("sentence_pool") val sentencePool: List<PoolEntry> = emptyList(),
    @SerialName("needs_sentences") val needsSentences: Int = 0,
    val totals: Totals = Totals(),
)

@Serializable
data class ErrorBody(val error: String = "")
