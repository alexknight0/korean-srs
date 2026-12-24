package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.handsfree.RestartAction
import io.github.alexknight0.koreansrs.handsfree.RestartPolicy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class RestartPolicyTest {
    @Test fun nothingHeardRestartsQuickly() {
        assertEquals(RestartAction.Restart(150), RestartPolicy.forError(7))
        assertEquals(RestartAction.Restart(150), RestartPolicy.forError(6))
        assertEquals(RestartAction.Restart(150), RestartPolicy.forError(0))
    }

    @Test fun busyAndClientRecreate() {
        assertEquals(RestartAction.Recreate(500), RestartPolicy.forError(8))
        assertEquals(RestartAction.Recreate(500), RestartPolicy.forError(5))
    }

    @Test fun permissionAndLanguageAreFatal() {
        for (code in listOf(9, 12, 13)) assertTrue(RestartPolicy.forError(code) is RestartAction.Fatal, "code $code")
    }

    @Test fun otherErrorsBackOffUpTo5s() {
        assertEquals(RestartAction.Restart(500), RestartPolicy.forError(2, failures = 1))
        assertEquals(RestartAction.Restart(2000), RestartPolicy.forError(2, failures = 4))
        assertEquals(RestartAction.Restart(5000), RestartPolicy.forError(2, failures = 12, firstFailureAgoMs = 30_000))
    }

    @Test fun tenFailuresInTenSecondsGiveUp() {
        assertTrue(RestartPolicy.forError(2, failures = 10, firstFailureAgoMs = 9_000) is RestartAction.Fatal)
        assertTrue(RestartPolicy.forError(8, failures = 10, firstFailureAgoMs = 9_000) is RestartAction.Fatal)
        assertTrue(RestartPolicy.forError(2, failures = 10, firstFailureAgoMs = 20_000) is RestartAction.Restart)
    }
}
