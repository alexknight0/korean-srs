package io.github.alexknight0.koreansrs.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.KSerializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive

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
    @SerialName("slow_replay_rate") val slowReplayRate: Double = 0.7,
    @SerialName("partial_hints") val partialHints: Boolean = true,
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
data class Step(val due: Long, val state: Int, val stability: Double = 0.0, @SerialName("in") val inMs: Long? = null)

/** What a card becomes after each button (for button labels and offline play). */
@Serializable
data class Preview(val good: Step? = null, val again: Step? = null)

@Serializable
data class Hint(val pattern: String = "", val shown: List<Int> = emptyList(), val initials: List<Int> = emptyList(),
    /** The whole syllable of each of `initials` (same order), only for drawing the initial in its real position (ui/HintGlyph.kt). */
    val glyphs: List<String> = emptyList())

/** A word inside a listening sentence: [a, b) are UTF-16 offsets into Prompt.ko (particle/ending included). On the wire it is `[a, b, "lemma"]`. */
@Serializable(with = SegSerializer::class)
data class Seg(val a: Int, val b: Int, val lemma: String)

object SegSerializer : KSerializer<Seg> {
    private val inner = JsonArray.serializer()
    override val descriptor: SerialDescriptor = inner.descriptor
    override fun deserialize(decoder: Decoder): Seg {
        val arr = (decoder as JsonDecoder).decodeJsonElement() as JsonArray
        return Seg(arr[0].jsonPrimitive.int, arr[1].jsonPrimitive.int, arr[2].jsonPrimitive.content)
    }
    override fun serialize(encoder: Encoder, value: Seg) {
        (encoder as JsonEncoder).encodeJsonElement(JsonArray(listOf(JsonPrimitive(value.a), JsonPrimitive(value.b), JsonPrimitive(value.lemma))))
    }
}

/** One hanja spelling of a word: [sp] e.g. "選擇" and [ch] = per character [char, reading, meaning]. */
@Serializable
data class HanjaSpelling(val sp: String = "", val ch: List<List<String>> = emptyList())

/** Dictionary info and the user's state for one lemma in a sentence. state: known | probable | learning | unknown | ignored. */
@Serializable
data class WordInfo(
    val en: String = "",
    val hanja: List<HanjaSpelling> = emptyList(),
    /** The dictionary's meanings as one list (like the Smarter Subtitles popup); empty on older sentences. */
    val meanings: List<Meaning> = emptyList(),
    val state: String = "unknown",
    /** Set for a variant (one meaning of a word learned on its own): the real word; [en] is then that meaning. Absent on older sentences. */
    val base: String? = null,
)

/** The real word of a key: a variant (one meaning of a word, learned separately) is keyed "<word>#<sense>". */
fun baseOf(lemma: String): String = lemma.substringBefore('#')

/** One dictionary meaning: [g] gloss, [p] part of speech, [d] English definitions, [h] the homonym's hanja (or loanword origin). */
@Serializable
data class Meaning(val g: String, val p: String = "", val d: List<String> = emptyList(), val h: String = "")

/** A separate meaning (variant `<word>#<sense>`) of a word as GET /words/:lemma/info lists it. status: learning | known | ignored | unknown (unknown = stopped, not studied). */
@Serializable
data class VariantRef(
    val key: String = "",
    val sense: String = "",
    val gloss: String = "",
    val status: String = "",
    val priority: Int? = null,
    @SerialName("priority_source") val prioritySource: String? = null,
    val custom: Boolean = false,
)

/** A meaning of the info route: like [Meaning], plus the variant that already studies it (if any). */
@Serializable
data class MeaningV(val g: String, val p: String = "", val d: List<String> = emptyList(), val h: String = "", val variant: VariantRef? = null)

/** GET /words/:lemma/info: what the word popup shows for a word looked up by lemma (spelling answers have no sentence data). [found] false = nothing known. */
@Serializable
data class WordInfoFull(
    val lemma: String = "",
    val base: String? = null,
    val found: Boolean = false,
    val source: String? = null,
    val en: String = "",
    val hanja: List<HanjaSpelling> = emptyList(),
    val meanings: List<MeaningV> = emptyList(),
    val state: String = "unknown",
    val priority: Int? = null,
    @SerialName("priority_source") val prioritySource: String? = null,
    val variants: List<VariantRef> = emptyList(),
)

/** Answer of POST /words/:base/variants ("Learn this meaning"). [applied] false = writes are switched off on the server. */
@Serializable
data class LearnResult(
    val lemma: String = "",
    val sense: String = "",
    val status: String = "learning",
    val applied: Boolean = true,
    val priority: Int? = null,
    @SerialName("priority_source") val prioritySource: String? = null,
    val variant: VariantRef? = null,
)

/** What POST /words/:lemma/state returned. [delay] is set when a known-by-reviews word was pushed back. */
@Serializable
data class WordDelay(@SerialName("required_days") val requiredDays: Int = 0, val previous: Int = 0, val delayed: Boolean = false)

@Serializable
data class StateResult(
    val lemma: String = "",
    val status: String = "",
    val applied: Boolean = true,
    val state: String = "unknown",
    val delay: WordDelay? = null,
    /** The learning priority the vocab API stored for the word (its default, "auto", for a newly added word); null when it sent none (old API, writes off, not learning). */
    val priority: Int? = null,
    @SerialName("priority_source") val prioritySource: String? = null,
)

/** Answer of PUT / DELETE /words/:lemma/priority. */
@Serializable
data class PriorityResult(
    val lemma: String = "",
    val priority: Int = 5,
    @SerialName("priority_source") val prioritySource: String = "user",
    val applied: Boolean = true,
)

/** The seg whose span contains UTF-16 [offset] (a tap on a particle maps to its word), or null. */
fun segAt(segs: List<Seg>, offset: Int): Seg? = segs.firstOrNull { offset >= it.a && offset < it.b }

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
    /** Listening: the meaning of the word in this sentence (variants and words with several meanings); absent on old batches. */
    val sense: String? = null,
    /** Listening only, absent on old batches: tappable words of [ko] and their info by lemma. */
    val segs: List<Seg> = emptyList(),
    val words: Map<String, WordInfo> = emptyMap(),
    /** Listening: the word's other sentences (unseen first). A card that comes back plays the next one (nextSentence). */
    val alts: List<Prompt> = emptyList(),
)

/** The card with its next sentence: the first of [Prompt.alts] becomes the prompt and the one just played goes to the
 *  end, so every return of the card in a session plays a different sentence until they have all been heard. */
fun Card.nextSentence(): Card {
    if (kind != "listening" || prompt.alts.isEmpty()) return this
    val next = prompt.alts.first()
    return copy(prompt = next.copy(alts = prompt.alts.drop(1) + prompt.copy(alts = emptyList())))
}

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

/** Word data of one sentence from POST /sentences/words (the batch only has it for each card's first sentence). */
@Serializable
data class SentenceWords(val segs: List<Seg> = emptyList(), val words: Map<String, WordInfo> = emptyMap())

@Serializable
data class SentenceWordsResponse(val sentences: Map<String, SentenceWords> = emptyMap())

/** Ids of the sentences in [Prompt.alts] of these cards that still have no word data. */
fun List<Card>.altIdsLackingWords(): List<String> =
    filter { it.kind == "listening" }.flatMap { c -> c.prompt.alts.filter { it.segs.isEmpty() }.mapNotNull { it.sentenceId } }.distinct()

/** The card with [found] word data put into the alts that lack it (the first sentence and sentences not in [found] stay as they are). */
fun Card.withAltWords(found: Map<String, SentenceWords>): Card {
    if (kind != "listening" || prompt.alts.none { it.segs.isEmpty() && it.sentenceId in found }) return this
    return copy(prompt = prompt.copy(alts = prompt.alts.map { a ->
        val w = if (a.segs.isEmpty()) found[a.sentenceId] else null
        if (w == null) a else a.copy(segs = w.segs, words = w.words)
    }))
}

/** The card with the word data of [found] put into its prompt and alts, replacing what they had (a split was fixed: sentences
 *  with no word data in [found] stay as they are). */
fun Card.withFixedWords(found: Map<String, SentenceWords>): Card {
    if (kind != "listening") return this
    fun Prompt.fix(): Prompt = sentenceId?.let { found[it] }?.takeIf { it.segs.isNotEmpty() }?.let { copy(segs = it.segs, words = it.words) } ?: this
    val p = prompt.fix().let { it.copy(alts = it.alts.map { a -> a.fix() }) }
    return if (p == prompt) this else copy(prompt = p)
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
    /** Milliseconds from showing the card to answering it (capped at 60 s); null for undo events. */
    val ms: Long? = null,
)

@Serializable
data class ReviewsRequest(val device: String, val events: List<Event>)

/** An event the server would not take. [id] is null when the event had none. */
@Serializable
data class Rejected(val id: String? = null, val reason: String = "")

/** A card whose state changed on the server (answered or undone). */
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
    val acknowledged: Set<String> get() = (applied + duplicate + rejected.mapNotNull { it.id }).toSet()
}

/** A word or sentence action waiting to be sent: type is "bad" (sentenceId), "suspend", "known", "spelling_off" or "spelling_on" (lemma). */
@Serializable
data class Op(val type: String, val sentenceId: String? = null, val lemma: String? = null, val status: String? = null,
              /** For "state": when the user made the change (ms). The server refuses it when the word was deleted since; files saved before this existed have none. */
              val at: Long? = null)

/** POST /split-fixes: the sentence's word split changed. [segs] are offsets into its ko inside one chunk; null resets the chunk (named by [at] or [chunk]). */
@Serializable
data class SplitFixRequest(val sentenceId: String, val segs: List<Seg>? = null, val at: List<Int>? = null, val chunk: String? = null)

/** The answer: the fixed chunk (null when several), and the sentence's new word data. */
@Serializable
data class SplitFixResponse(val chunk: String? = null, val chunks: List<String> = emptyList(), val sentences: Map<String, SentenceWords> = emptyMap())

/** GET /words/:lemma/delete-info: what deleting a word would remove (shown in the confirm dialog). */
@Serializable
data class DeleteInfo(
    val lemma: String,
    val english: String? = null,
    val base: String? = null,
    @SerialName("sense_gloss") val senseGloss: String? = null,
    @SerialName("in_malmun") val inMalmun: Boolean = false,
    @SerialName("in_vocab") val inVocab: Boolean = false,
    val cards: Int = 0,
    val reviews: Int = 0,
    val sentences: Int = 0,
    val audio: Int = 0,
    val variants: List<DeleteVariant> = emptyList(),
)

@Serializable
data class DeleteVariant(val key: String, val gloss: String? = null)

@Serializable
data class ExtraNewResponse(val day: String = "", val extra: Int = 0)

@Serializable
data class DayCount(val day: String, val reviews: Int, val again: Int = 0)

/** Good answers on review cards (answered a day or more after the card's last answer), one kind. rate is null with no reviews. */
@Serializable
data class Retention(val reviews: Int = 0, val good: Int = 0, val rate: Double? = null)

@Serializable
data class RetentionByKind(val spelling: Retention = Retention(), val listening: Retention = Retention())

@Serializable
data class AgainEntry(val lemma: String, val again: Int, val spelling: Int = 0, val listening: Int = 0, val english: String = "")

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
    val retention: RetentionByKind = RetentionByKind(),
    @SerialName("most_again") val mostAgain: List<AgainEntry> = emptyList(),
    val due: DueCounts = DueCounts(),
    val known: Int = 0,
    val learning: Int = 0,
    @SerialName("sentence_pool") val sentencePool: List<PoolEntry> = emptyList(),
    @SerialName("needs_sentences") val needsSentences: Int = 0,
    val totals: Totals = Totals(),
    val tz: String = "",
    @SerialName("day_start_hour") val dayStartHour: Int = 0,
    /** When answer times started being recorded (ms since epoch); null before any. */
    @SerialName("time_recorded_since") val timeRecordedSince: Long? = null,
    val today: StatsToday = StatsToday(),
    val daily: List<StatsDaily> = emptyList(),
    @SerialName("true_retention") val trueRetention: PerKind<Map<String, TrueRetentionWindow>> = PerKind(emptyMap(), emptyMap()),
    @SerialName("future_due") val futureDue: FutureDue = FutureDue(),
    @SerialName("card_counts") val cardCounts: PerKind<CardCounts> = PerKind(CardCounts(), CardCounts()),
    val intervals: Histogram = Histogram(),
    val memory: Memory = Memory(),
    val hourly: PerKind<Hourly> = PerKind(Hourly(), Hourly()),
)

/** One value per way of studying; the screen adds them for "Both". */
@Serializable
data class PerKind<T>(val spelling: T, val listening: T)

@Serializable
data class TodayKind(
    val cards: Int = 0, val reviews: Int = 0, val again: Int = 0, val ms: Long = 0, val timed: Int = 0,
    val learning: Int = 0, val young: Int = 0, val mature: Int = 0, val relearning: Int = 0,
)

@Serializable
data class StatsToday(val day: String = "", val spelling: TodayKind = TodayKind(), val listening: TodayKind = TodayKind())

/** [good, again] answer counts. */
typealias GoodAgain = List<Int>

@Serializable
data class DailyKind(
    val learning: GoodAgain = listOf(0, 0), val young: GoodAgain = listOf(0, 0),
    val mature: GoodAgain = listOf(0, 0), val relearning: GoodAgain = listOf(0, 0),
    val ms: Long = 0, val timed: Int = 0, val added: Int = 0,
)

@Serializable
data class StatsDaily(val day: String, val spelling: DailyKind = DailyKind(), val listening: DailyKind = DailyKind())

/** Review-card answers in a window: young / mature as [good, again]. */
@Serializable
data class TrueRetentionWindow(val young: GoodAgain = listOf(0, 0), val mature: GoodAgain = listOf(0, 0))

@Serializable
data class FutureDue(val days: Int = 0, val spelling: List<Int> = emptyList(), val listening: List<Int> = emptyList())

@Serializable
data class CardCounts(val new: Int = 0, val learning: Int = 0, val relearning: Int = 0, val young: Int = 0, val mature: Int = 0, val suspended: Int = 0)

@Serializable
data class Histogram(val edges: List<Int> = emptyList(), val spelling: List<Int> = emptyList(), val listening: List<Int> = emptyList())

@Serializable
data class MemoryBins(val edges: List<Int> = emptyList(), val spelling: List<Int> = emptyList(), val listening: List<Int> = emptyList())

@Serializable
data class MemoryAvg(val n: Int = 0, val difficulty: Double = 0.0, val stability: Double = 0.0, val retrievability: Double = 0.0)

@Serializable
data class Memory(
    val difficulty: MemoryBins = MemoryBins(), val stability: MemoryBins = MemoryBins(), val retrievability: MemoryBins = MemoryBins(),
    val avg: PerKind<MemoryAvg> = PerKind(MemoryAvg(), MemoryAvg()),
)

@Serializable
data class Hourly(val reviews: List<Int> = List(24) { 0 }, val good: List<Int> = List(24) { 0 })

/** New / learning / review cards one way of studying has now (GET /overview). */
@Serializable
data class ModeCounts(val new: Int = 0, val learning: Int = 0, val review: Int = 0)

@Serializable
data class OverviewModes(val all: ModeCounts = ModeCounts(), val spelling: ModeCounts = ModeCounts(), val listening: ModeCounts = ModeCounts())

/** The home screen's numbers (GET /overview). */
@Serializable
data class Overview(
    val now: Long = 0,
    val day: String = "",
    val modes: OverviewModes = OverviewModes(),
    @SerialName("new_limit") val newLimit: Int = 0,
    @SerialName("introduced_today") val introducedToday: Int = 0,
    @SerialName("words_reviewed_today") val wordsReviewedToday: Int = 0,
    val known: Int = 0,
    @SerialName("reviews_done_today") val reviewsDoneToday: Int = 0,
    @SerialName("remaining_today") val remainingToday: Int = 0,
    @SerialName("minutes_left") val minutesLeft: Int = 0,
    @SerialName("streak_days") val streakDays: Int = 0,
    @SerialName("retention_30d") val retention30d: Retention = Retention(),
)

/** One card of a word on the Words page: [state] 0 new, 1 learning, 2 review, 3 relearning; [due] (ms) is null for a new card. */
@Serializable
data class WordCard(val kind: String = "", val state: Int = 0, val due: Long? = null, val reps: Int = 0, val lapses: Int = 0,
                    /** Turned off by hand (a spelling card of a word practised elsewhere); absent on an older Worker. */
                    val suspended: Boolean = false)

@Serializable
data class WordSentences(
    val servable: Int = 0,
    @SerialName("with_audio") val withAudio: Int = 0,
    @SerialName("without_audio") val withoutAudio: Int = 0,
    val bad: Int = 0,
)

/** One word of the Words page (GET /words). [issue] is null | suspended | no_cards | no_sentences | few_sentences | sentences_failed. */
@Serializable
data class WordRow(
    val lemma: String,
    val english: String = "",
    @SerialName("in_malmun") val inMalmun: Boolean = false,
    @SerialName("vocab_status") val vocabStatus: String = "",
    val state: String? = null, // new | active | suspended | null (not in Malmun)
    val reason: String? = null,
    val priority: Int = 0,
    val cards: List<WordCard> = emptyList(),
    val sentences: WordSentences = WordSentences(),
    val issue: String? = null,
    @SerialName("queue_position") val queuePosition: Int? = null,
    @SerialName("eta_day") val etaDay: String? = null,
    @SerialName("eta_days") val etaDays: Int? = null,
    /** Stage of this word in the newest generation run; absent on an older Worker. */
    val gen: GenStage? = null,
    /** The segment the Worker puts the word in (learning | review | next | creating | waiting | problems | suspended); null on an older Worker. */
    val segment: String? = null,
    /** A variant (one meaning learned on its own) has `lemma` = "<word>#<sense>", the real word here and its meaning in [senseGloss]. Absent on an older Worker. */
    val base: String? = null,
    @SerialName("sense_gloss") val senseGloss: String? = null,
    /** Sentences per sense of an ordinary word that spreads over senses; null for a variant, a plain word, or on an older Worker. */
    val senses: WordSenses? = null,
    /** The word's spelling card is turned off (only listening is practised); absent on an older Worker. */
    @SerialName("spelling_off") val spellingOff: Boolean = false,
    /** Learning priority 1..10 (10 = studied first) from the vocab API; null on an older Worker or vocab API (the control is then hidden). */
    @SerialName("learn_priority") val learnPriority: Int? = null,
    /** "auto" (the computed default) or "user"; null with [learnPriority]. */
    @SerialName("priority_source") val prioritySource: String? = null,
)

/** Active sentences written for each sense gloss of a word (`n`, of which with audio `audio`) and those with no sense. */
@Serializable
data class WordSenses(val items: List<SenseCount> = emptyList(), val unassigned: SenseNumbers = SenseNumbers())

@Serializable
data class SenseCount(
    val gloss: String = "", val n: Int = 0, val audio: Int = 0,
    /** Percent of the word's everyday use this sense accounts for (estimated by Gemini); null before it was estimated. */
    val share: Int? = null,
)

@Serializable
data class SenseNumbers(val n: Int = 0, val audio: Int = 0)

/** `gen` of a Words row: stage is queued | sentences | audio | uploading | done | failed. */
@Serializable
data class GenStage(val stage: String = "", val n: Int? = null, val total: Int? = null, val reason: String? = null)

/** The newest sentence/audio generation run (`sync.run` of GET /words). state: running | done | failed; source: cloud | mac. */
@Serializable
data class SyncRun(
    val id: String = "",
    val source: String = "",
    val state: String = "",
    @SerialName("started_at") val startedAt: Long = 0,
    @SerialName("updated_at") val updatedAt: Long = 0,
    @SerialName("finished_at") val finishedAt: Long? = null,
    val planned: Int = 0,
    val done: Int = 0,
    @SerialName("run_url") val runUrl: String? = null,
    val error: String? = null,
)

@Serializable
data class SyncInfo(
    val run: SyncRun? = null,
    val running: Boolean = false,
    @SerialName("can_dispatch") val canDispatch: Boolean = false,
)

@Serializable
data class WordCounts(
    val studying: Int = 0,
    val next: Int = 0,
    val waiting: Int = 0,
    val problems: Int = 0,
    val creating: Int = 0,
    @SerialName("learning_in_vocab") val learningInVocab: Int = 0,
)

/** The Words page: every learning word of the vocab API in one of four groups (GET /words). */
@Serializable
data class WordsPage(
    val now: Long = 0,
    val day: String = "",
    @SerialName("new_per_day") val newPerDay: Int = 0,
    @SerialName("new_limit") val newLimit: Int = 0,
    @SerialName("new_left") val newLeft: Int = 0,
    val counts: WordCounts = WordCounts(),
    val studying: List<WordRow> = emptyList(),
    val next: List<WordRow> = emptyList(),
    val waiting: List<WordRow> = emptyList(),
    val problems: List<WordRow> = emptyList(),
    /** Null on an older Worker. */
    val sync: SyncInfo? = null,
)

@Serializable
data class ErrorBody(
    val error: String = "",
    /** A short code the Worker adds to some failures; `d1_limit` = Cloudflare's daily database limit (then [resetsAt], ms, is when it lifts). */
    val code: String? = null,
    @SerialName("resets_at") val resetsAt: Long? = null,
)
