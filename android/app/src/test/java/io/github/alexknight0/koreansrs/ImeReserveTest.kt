package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.ui.reservedImeSpace
import kotlin.test.Test
import kotlin.test.assertEquals

class ImeReserveTest {
    @Test fun allModeListeningReservesTheRemembered() = assertEquals(900, reservedImeSpace("all", true, 900, 0))
    @Test fun realKeyboardUsesUpTheReserve() {
        assertEquals(300, reservedImeSpace("all", true, 900, 600))
        assertEquals(0, reservedImeSpace("all", true, 900, 900))
        assertEquals(0, reservedImeSpace("all", true, 900, 1000))
    }
    @Test fun otherCasesReserveNothing() {
        assertEquals(0, reservedImeSpace("listening", true, 900, 0))
        assertEquals(0, reservedImeSpace("spelling", false, 900, 0))
        assertEquals(0, reservedImeSpace("all", false, 900, 0))
        assertEquals(0, reservedImeSpace("all", true, 0, 0))
    }
}
