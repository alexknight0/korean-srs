package io.github.alexknight0.koreansrs.net

import io.github.alexknight0.koreansrs.model.Batch
import io.github.alexknight0.koreansrs.model.DeleteInfo
import io.github.alexknight0.koreansrs.model.ErrorBody
import io.github.alexknight0.koreansrs.model.Event
import io.github.alexknight0.koreansrs.model.ExtraNewResponse
import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.Overview
import io.github.alexknight0.koreansrs.model.PriorityResult
import io.github.alexknight0.koreansrs.model.ReviewsRequest
import io.github.alexknight0.koreansrs.model.ReviewsResponse
import io.github.alexknight0.koreansrs.model.SentenceWords
import io.github.alexknight0.koreansrs.model.SentenceWordsResponse
import io.github.alexknight0.koreansrs.model.Settings
import io.github.alexknight0.koreansrs.model.SettingsResponse
import io.github.alexknight0.koreansrs.model.StateResult
import io.github.alexknight0.koreansrs.model.SplitFixRequest
import io.github.alexknight0.koreansrs.model.SplitFixResponse
import io.github.alexknight0.koreansrs.model.Stats
import io.github.alexknight0.koreansrs.model.LearnResult
import io.github.alexknight0.koreansrs.model.WordInfoFull
import io.github.alexknight0.koreansrs.model.WordsPage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

const val DEFAULT_API = "https://korean-srs.alexknight0.workers.dev"

enum class ErrorKind { NETWORK, UNAUTHORIZED, FORBIDDEN, NOTFOUND, BAD, SERVER }

/** [kind] decides what the app does: NETWORK keeps the queue for later, UNAUTHORIZED/FORBIDDEN go back to pairing (except a 403 from a call outside /sync/: [isRefusedCall]). */
class ApiError(val kind: ErrorKind, val status: Int, message: String, val code: String? = null, val resetsAt: Long? = null,
                /** The path that was called ("" when unknown). */
                val route: String = "") : Exception(message) {
    val isAuth get() = kind == ErrorKind.UNAUTHORIZED || kind == ErrorKind.FORBIDDEN
    /** A 403 from a call that is not about syncing: the token works but may not do this one thing, so the token is not dead. */
    val isRefusedCall get() = kind == ErrorKind.FORBIDDEN && route.isNotEmpty() && !route.startsWith("/sync/")
    /** Cloudflare's daily database limit is reached (the Worker answers 503 with code d1_limit). */
    val isD1Limit get() = code == "d1_limit"
}

/** The [ApiError] for a non-2xx answer: the Worker's own message and short code when its JSON body has them, else a plain one. */
fun apiErrorFor(status: Int, body: String, route: String = ""): ApiError {
    val parsed = runCatching { MalmunJson.decodeFromString<ErrorBody>(body) }.getOrNull()
    val message = parsed?.error?.takeIf { it.isNotBlank() } ?: "The server answered $status."
    val kind = when (status) {
        400 -> ErrorKind.BAD; 401 -> ErrorKind.UNAUTHORIZED; 403 -> ErrorKind.FORBIDDEN; 404 -> ErrorKind.NOTFOUND
        else -> ErrorKind.SERVER
    }
    return ApiError(kind, status, message, parsed?.code?.takeIf { it.matches(Regex("[a-z0-9_]{1,30}")) }, parsed?.resetsAt, route)
}

/** The Worker calls the app uses (all allowed for a device token). Audio paths are relative, e.g. "/audio/sa1". */
interface MalmunApi {
    suspend fun getBatch(limit: Int = 30, kind: String? = null): Batch // kind: spelling | listening | null = both
    suspend fun postReviews(events: List<Event>): ReviewsResponse
    suspend fun extraNew(n: Int? = null): ExtraNewResponse
    suspend fun wordAction(lemma: String, action: String) // action: suspend | known | unsuspend
    suspend fun spellingOff(lemma: String, off: Boolean) // POST /words/:lemma/spelling: turns the word's spelling card off / on (404 = no such word or card)
    suspend fun postSplitFix(req: SplitFixRequest): SplitFixResponse // fixes (or resets) how a chunk of a listening sentence is split into words
    suspend fun setWordState(lemma: String, status: String, at: Long? = null): StateResult // status: known | learning | unknown; at = when the user changed it
    suspend fun deleteInfo(lemma: String): DeleteInfo // what a delete would remove (404 = nothing under that name)
    suspend fun deleteWord(lemma: String) // deletes the word everywhere (404 = already gone); a base word takes its variants
    suspend fun getSentenceWords(ids: List<String>): Map<String, SentenceWords> // word data of those sentences (missing ones have none)
    suspend fun markBad(sentenceId: String)
    suspend fun getSettings(): Settings
    suspend fun putSettings(s: Settings): Settings
    suspend fun getStats(): Stats
    suspend fun getOverview(): Overview
    suspend fun getWords(): WordsPage // the Words page: learning words in groups
    suspend fun runSync() // "Run now": 409 already running, 503 not set up on the Worker
    /** PUT /words/:lemma/priority (1..10, source "user"); 502 = the vocab API has no priorities (nothing changed). */
    suspend fun setPriority(lemma: String, priority: Int): PriorityResult = throw UnsupportedOperationException()
    /** DELETE /words/:lemma/priority: back to the automatic priority. */
    suspend fun resetPriority(lemma: String): PriorityResult = throw UnsupportedOperationException()
    /** GET /words/:lemma/info: meanings, state, priority and variants of a word by lemma (the spelling answer popup has no sentence to read them from). */
    suspend fun getWordInfo(lemma: String): WordInfoFull = throw UnsupportedOperationException()
    /** POST /words/:base/variants: "Learn this meaning" (creates the variant in the vocab API; 502 = nothing changed). */
    suspend fun learnMeaning(base: String, gloss: String, pos: String = "", detail: String = ""): LearnResult = throw UnsupportedOperationException()
    suspend fun wordFront(lemma: String) // move to the front of the new-card queue
    suspend fun audio(path: String): ByteArray
}

@kotlinx.serialization.Serializable
private data class LearnBody(val gloss: String, val pos: String? = null, val detail: String? = null)

@kotlinx.serialization.Serializable
private data class SentenceIdsRequest(val ids: List<String>)

class HttpMalmunApi(
    private val base: String,
    private val token: String,
    private val device: String = "android",
    private val client: OkHttpClient = defaultClient,
) : MalmunApi {
    private val json = "application/json".toMediaType()

    /** Runs the request on an IO thread and maps failures to [ApiError]. */
    private suspend fun call(path: String, method: String = "GET", body: String? = null): ByteArray = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(base.trimEnd('/') + path)
            .header("Authorization", "Bearer $token")
            .method(method, if (method == "GET") null else (body ?: "").toRequestBody(json))
            .build()
        try {
            client.newCall(req).execute().use { res ->
                val bytes = res.body.bytes()
                if (res.isSuccessful) return@use bytes
                throw apiErrorFor(res.code, String(bytes), path)
            }
        } catch (e: IOException) {
            throw ApiError(ErrorKind.NETWORK, 0, "Can't reach the server.")
        }
    }

    private suspend inline fun <reified T> get(path: String): T = MalmunJson.decodeFromString(String(call(path)))
    private fun q(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    override suspend fun getBatch(limit: Int, kind: String?): Batch =
        get("/sync/batch?limit=$limit&device=${q(device)}${if (kind != null) "&kind=${q(kind)}" else ""}")
    override suspend fun postReviews(events: List<Event>): ReviewsResponse =
        MalmunJson.decodeFromString(String(call("/sync/reviews", "POST", MalmunJson.encodeToString(ReviewsRequest(device, events)))))
    override suspend fun extraNew(n: Int?): ExtraNewResponse =
        MalmunJson.decodeFromString(String(call("/cards/extra-new", "POST", if (n == null) "{}" else """{"n":$n}""")))
    override suspend fun wordAction(lemma: String, action: String) { call("/words/${q(lemma)}/$action", "POST") }
    override suspend fun spellingOff(lemma: String, off: Boolean) { call("/words/${q(lemma)}/spelling", "POST", """{"off":$off}""") }
    override suspend fun postSplitFix(req: SplitFixRequest): SplitFixResponse =
        MalmunJson.decodeFromString(String(call("/split-fixes", "POST", MalmunJson.encodeToString(req))))
    override suspend fun setWordState(lemma: String, status: String, at: Long?): StateResult =
        MalmunJson.decodeFromString(String(call("/words/${q(lemma)}/state", "POST", """{"status":"$status"${if (at != null) ""","at":$at""" else ""}}""")))
    override suspend fun deleteInfo(lemma: String): DeleteInfo = get("/words/${q(lemma)}/delete-info")
    override suspend fun deleteWord(lemma: String) { call("/words/${q(lemma)}", "DELETE") }
    override suspend fun getSentenceWords(ids: List<String>): Map<String, SentenceWords> =
        MalmunJson.decodeFromString<SentenceWordsResponse>(String(call("/sentences/words", "POST", MalmunJson.encodeToString(SentenceIdsRequest(ids))))).sentences
    override suspend fun markBad(sentenceId: String) { call("/sentences/${q(sentenceId)}/bad", "POST") }
    override suspend fun getSettings(): Settings = get<SettingsResponse>("/settings").settings
    override suspend fun putSettings(s: Settings): Settings =
        MalmunJson.decodeFromString<SettingsResponse>(String(call("/settings", "PUT", MalmunJson.encodeToString(s)))).settings
    override suspend fun getStats(): Stats = get("/stats")
    override suspend fun getOverview(): Overview = get("/overview")
    override suspend fun getWords(): WordsPage = get("/words")
    override suspend fun runSync() { call("/sync/run", "POST") }
    override suspend fun setPriority(lemma: String, priority: Int): PriorityResult =
        MalmunJson.decodeFromString(String(call("/words/${q(lemma)}/priority", "PUT", """{"priority":$priority}""")))
    override suspend fun resetPriority(lemma: String): PriorityResult =
        MalmunJson.decodeFromString(String(call("/words/${q(lemma)}/priority", "DELETE")))
    override suspend fun getWordInfo(lemma: String): WordInfoFull = get("/words/${q(lemma)}/info")
    override suspend fun learnMeaning(base: String, gloss: String, pos: String, detail: String): LearnResult =
        MalmunJson.decodeFromString(String(call("/words/${q(base)}/variants", "POST", MalmunJson.encodeToString(LearnBody(gloss, pos.ifEmpty { null }, detail.ifEmpty { null })))))
    override suspend fun wordFront(lemma: String) { call("/words/${q(lemma)}/front", "POST") }
    override suspend fun audio(path: String): ByteArray = call(path)

    companion object {
        val defaultClient: OkHttpClient by lazy {
            OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).build()
        }
    }
}
