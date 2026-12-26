package io.github.alexknight0.koreansrs

import androidx.compose.ui.text.font.FontWeight
import io.github.alexknight0.koreansrs.net.ChatEvent
import io.github.alexknight0.koreansrs.net.ChatTurn
import io.github.alexknight0.koreansrs.net.parseChatEvent
import io.github.alexknight0.koreansrs.ui.chatMarkdown
import io.github.alexknight0.koreansrs.ui.plain
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatTest {
    @Test fun parsesStreamEvents() {
        assertEquals(ChatEvent.Text("책을"), parseChatEvent("""{"d":"책을"}"""))
        assertEquals(ChatEvent.Done("gemini-3.5-flash-lite"), parseChatEvent("""{"done":true,"model":"gemini-3.5-flash-lite"}"""))
        assertEquals(ChatEvent.Failed("quota"), parseChatEvent("""{"error":"quota","code":"THROTTLED"}"""))
        assertNull(parseChatEvent("not json"))
        assertNull(parseChatEvent("""{"other":1}"""))
    }

    @Test fun turnsLeaveOutFailedAnswers() {
        val msgs = listOf(ChatMsg("model", "answer"), ChatMsg("user", "why?"), ChatMsg("model", "Can't reach the server.", error = true))
        assertEquals(listOf(ChatTurn("model", "answer"), ChatTurn("user", "why?")), chatTurns(msgs))
    }

    /** Regression: stopping before any answer text arrived left the question unanswered; the next question made two user turns in a row and the Worker/Gemini refused ("must take turns"). */
    @Test fun aStoppedQuestionDoesNotBreakTheTurns() {
        val afterStop = listOf(ChatMsg("model", "answer"), ChatMsg("user", "first question, stopped at once"))
        val sent = chatTurns(afterStop + ChatMsg("user", "second question"))
        assertEquals(listOf(ChatTurn("model", "answer"), ChatTurn("user", "second question")), sent)
        // a stopped answer with some text stays: the model did say it
        val partial = listOf(ChatMsg("model", "answer"), ChatMsg("user", "q1"), ChatMsg("model", "half an ans", stopped = true), ChatMsg("user", "q2"))
        assertEquals(listOf("model", "user", "model", "user"), chatTurns(partial).map { it.role })
    }

    @Test fun markdownStylesWithoutMarkers() {
        val b = chatMarkdown("1. **Meaning here**: *book*\n\n- the object marker `을`\n  - nested\n# Heading")
        assertEquals("1. Meaning here: book\n• the object marker 을\n• nested\nHeading", b.plain())
        assertEquals(listOf(false, true, false, false), b.map { it.gap })
        assertEquals(listOf(0, 0, 1, 0), b.map { it.level })
        assertTrue(b[3].heading)
        val first = b[0].text
        assertEquals(listOf("Meaning here"), first.spanStyles.filter { it.item.fontWeight == FontWeight.Bold }.map { first.text.substring(it.start, it.end) })
    }

    @Test fun unmatchedMarkersStay() {
        assertEquals("2 * 3 = 6 and **open", chatMarkdown("2 * 3 = 6 and **open").plain())
        assertEquals("snake_case_word", chatMarkdown("snake_case_word").plain())
    }

    private fun conv(key: String, t: Long, vararg m: ChatMsg, lemma: String? = "책") = ChatConv(key, "s1", 0, 2, lemma, "책을", "", m.toList(), streaming = true, t = t)

    @Test fun savedChatsAreTheNewestWithAnAnswer() {
        val packed = packChats(listOf(
            conv("a", 1, ChatMsg("model", "A")),
            conv("b", 3, ChatMsg("model", "B"), ChatMsg("user", "q"), ChatMsg("model", "boom", error = true)),
            conv("c", 2),
            conv("d", 4, ChatMsg("user", "x")),
            conv("e", 5, ChatMsg("model", "E"), lemma = null),
        ), cap = 2)
        assertEquals(listOf("e", "b"), packed.map { it.key })
        assertEquals(listOf(ChatMsg("model", "B"), ChatMsg("user", "q")), packed[1].messages)
        assertTrue(packed.none { it.streaming })
        assertTrue(packed[0].whole)
    }

    @Test fun chatsSurviveTheAppBeingKilled() {
        val dir = java.nio.file.Files.createTempDirectory("malmun-chats").toFile()
        val chats = packChats(listOf(conv("s1:0:책", 2, ChatMsg("model", "A"), ChatMsg("user", "q")), conv("s1:all", 3, ChatMsg("model", "S"), lemma = null)))
        io.github.alexknight0.koreansrs.store.OfflineStore(dir).saveChats(chats)
        assertEquals(chats, io.github.alexknight0.koreansrs.store.OfflineStore(dir).loadChats()) // a new store = the app started again
        java.io.File(dir, "chats.json").writeText("{ not json")
        assertTrue(io.github.alexknight0.koreansrs.store.OfflineStore(dir).loadChats().isEmpty())
    }

    @Test fun wholeSentenceRequestHasNoWord() {
        val j = io.github.alexknight0.koreansrs.model.MalmunJson.encodeToString(io.github.alexknight0.koreansrs.net.ChatRequest.serializer(), io.github.alexknight0.koreansrs.net.ChatRequest("s1", messages = emptyList()))
        assertEquals("""{"sentence":"s1","messages":[]}""", j)
    }
}
