package io.github.alexknight0.koreansrs.net

import io.github.alexknight0.koreansrs.model.MalmunJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.concurrent.TimeUnit

@Serializable
data class ChatTurn(val role: String, val text: String) // role: "model" | "user"

@Serializable
data class ChatRequest(val sentence: String, val start: Int? = null, val end: Int? = null, val lemma: String? = null, val messages: List<ChatTurn>) // no word = the whole sentence

/** One event of the Worker's answer stream (POST /chat): a piece of text, the end, or an error. */
sealed interface ChatEvent {
    data class Text(val text: String) : ChatEvent
    data class Done(val model: String) : ChatEvent
    data class Failed(val message: String) : ChatEvent
}

/** Parses one `data:` payload of the stream; null for anything else. */
fun parseChatEvent(payload: String): ChatEvent? {
    val o = runCatching { MalmunJson.parseToJsonElement(payload) as JsonObject }.getOrNull() ?: return null
    o["d"]?.jsonPrimitive?.contentOrNull?.let { return ChatEvent.Text(it) }
    if (o["done"]?.jsonPrimitive?.booleanOrNull == true) return ChatEvent.Done(o["model"]?.jsonPrimitive?.contentOrNull ?: "")
    o["error"]?.jsonPrimitive?.contentOrNull?.let { return ChatEvent.Failed(it) }
    return null
}

/** Ask AI: streams Gemini's answer from the Worker, calling [onEvent] for each piece (on the IO thread). */
class ChatClient(private val base: String, private val token: String) {
    suspend fun ask(req: ChatRequest, onEvent: suspend (ChatEvent) -> Unit) = withContext(Dispatchers.IO) {
        val http = Request.Builder().url(base.trimEnd('/') + "/chat")
            .header("Authorization", "Bearer $token")
            .post(MalmunJson.encodeToString(req).toRequestBody("application/json".toMediaType()))
            .build()
        val call = client.newCall(http)
        // Stop reading (and close the connection) as soon as the chat is closed or stopped.
        val watch = currentCoroutineContext()[kotlinx.coroutines.Job]?.invokeOnCompletion { call.cancel() }
        try {
            call.execute().use { res ->
                if (!res.isSuccessful) {
                    val msg = runCatching { (MalmunJson.parseToJsonElement(res.body.string()) as JsonObject)["error"]?.jsonPrimitive?.contentOrNull }.getOrNull()
                    onEvent(ChatEvent.Failed(msg ?: "The server answered ${res.code}.")); return@use
                }
                val src = res.body.source()
                var ended = false
                while (!ended) {
                    currentCoroutineContext().ensureActive()
                    val line = src.readUtf8Line() ?: break
                    if (!line.startsWith("data:")) continue
                    val ev = parseChatEvent(line.removePrefix("data:").trim()) ?: continue
                    onEvent(ev)
                    ended = ev !is ChatEvent.Text
                }
                if (!ended) onEvent(ChatEvent.Failed("The answer was cut off."))
            }
        } catch (e: IOException) {
            if (currentCoroutineContext().isActiveSafe()) onEvent(ChatEvent.Failed("Can't reach the server."))
        } finally {
            watch?.dispose()
            call.cancel()
        }
    }

    private fun kotlin.coroutines.CoroutineContext.isActiveSafe() = this[kotlinx.coroutines.Job]?.isActive != false

    companion object {
        private val client: OkHttpClient by lazy {
            OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()
        }
    }
}
