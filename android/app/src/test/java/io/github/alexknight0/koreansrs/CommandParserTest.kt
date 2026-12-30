package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.handsfree.Command
import io.github.alexknight0.koreansrs.handsfree.parseCommand
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class CommandParserTest {
    private fun p(vararg s: String) = parseCommand(s.toList())

    @Test fun mainWords() {
        assertEquals(Command.STOP, p("stop"))
        assertEquals(Command.ENGLISH, p("english"))
        assertEquals(Command.GOOD, p("good"))
        assertEquals(Command.AGAIN, p("again"))
        assertEquals(Command.AGAIN, p("fail"))
        assertEquals(Command.UNDO, p("undo"))
        assertEquals(Command.REPEAT, p("repeat"))
        assertEquals(Command.EXIT, p("exit"))
        assertEquals(Command.EXIT, p("end"))
    }

    @Test fun synonyms() {
        for (w in listOf("wrong", "failed", "incorrect", "nope")) assertEquals(Command.AGAIN, p(w), w)
        for (w in listOf("great", "correct", "yes", "perfect")) assertEquals(Command.GOOD, p(w), w)
        for (w in listOf("pause", "halt", "wait", "enough")) assertEquals(Command.STOP, p(w), w)
        for (w in listOf("play", "resume", "replay", "continue", "start", "restart")) assertEquals(Command.REPEAT, p(w), w)
        for (w in listOf("translate", "translation", "meaning")) assertEquals(Command.ENGLISH, p(w), w)
        for (w in listOf("quit", "leave")) assertEquals(Command.EXIT, p(w), w)
    }

    @Test fun misHearingsOnlyWhenAlone() {
        assertEquals(Command.GOOD, p("could"))
        assertEquals(Command.GOOD, p("gut"))
        assertEquals(Command.AGAIN, p("fell"))
        assertEquals(Command.AGAIN, p("no"))
        assertEquals(Command.AGAIN, p("gain"))
        assertEquals(Command.STOP, p("stock"))
        assertEquals(Command.GOOD, p("gud"))
        assertEquals(Command.AGAIN, p("agin"))
        assertEquals(Command.ENGLISH, p("inglish"))
        assertEquals(Command.UNDO, p("undue"))
        assertNull(p("could you"))
        assertNull(p("no way home"))
    }

    @Test fun oneLetterOffLongWordsAreGuessed() {
        assertEquals(Command.ENGLISH, p("englsh"))
        assertEquals(Command.REPEAT, p("repeet"))
        assertEquals(Command.REPEAT, p("resumed"))
        assertEquals(Command.REPEAT, p("restar"))
        assertNull(p("treat"), "short words are never guessed")
        assertNull(p("englsh class today now"), "a guess is only made for a single word")
        assertNull(p("repeating")) // (two letters away)
    }

    @Test fun fiveWordUtterancesStillCount() {
        assertEquals(Command.REPEAT, p("okay please repeat that one"))
        assertNull(p("this is a long sentence now"))
    }

    @Test fun phrasesBeatWords() {
        assertEquals(Command.EXIT, p("stop listening"))
        assertEquals(Command.STOP, p("stop"))
        assertEquals(Command.REPEAT, p("play again"))
        assertEquals(Command.AGAIN, p("again"))
        assertEquals(Command.UNDO, p("go back"))
        assertEquals(Command.UNDO, p("and do"))
        assertEquals(Command.EXIT, p("turn off"))
        assertEquals(Command.REPEAT, p("start over"))
        assertEquals(Command.STOP, p("shut up"))
        assertEquals(Command.GOOD, p("got it"))
        assertEquals(Command.ENGLISH, p("in english"))
    }

    @Test fun twoCommandsMeanNone() {
        assertNull(p("good again"))
        assertNull(p("stop english"))
    }

    @Test fun punctuationAndCase() {
        assertEquals(Command.GOOD, p("Good."))
        assertEquals(Command.AGAIN, p("AGAIN!"))
        assertEquals(Command.STOP, p("  Stop, "))
    }

    @Test fun longSpeechIsNotACommand() {
        assertNull(p("this is a good sentence indeed"))
        assertNull(p("good morning everyone how are you"))
        assertNull(p(""))
        assertNull(p("banana"))
    }

    @Test fun firstAlternativeWithACommandWins() {
        assertEquals(Command.GOOD, p("good morning everyone how are you", "good"))
        assertEquals(Command.STOP, p("stop", "good"))
        assertEquals(Command.AGAIN, p("banana", "wrong", "good"))
    }
}
