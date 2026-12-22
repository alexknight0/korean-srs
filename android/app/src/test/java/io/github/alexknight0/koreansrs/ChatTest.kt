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
}
