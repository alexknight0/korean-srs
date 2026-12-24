package io.github.alexknight0.koreansrs.handsfree

/** What the recognizer adapter does after a result or an error (SpeechRecognizer.ERROR_* codes). */
sealed interface RestartAction {
    /** Listen again after [delayMs]. */
    data class Restart(val delayMs: Long) : RestartAction
    /** Throw the recognizer away and make a new one after [delayMs]. */
    data class Recreate(val delayMs: Long) : RestartAction
    /** Give up: [message] is shown. */
    data class Fatal(val message: String) : RestartAction
}

object RestartPolicy {
    private const val NO_MATCH = 7
    private const val SPEECH_TIMEOUT = 6
    private const val BUSY = 8
    private const val CLIENT = 5
    private const val INSUFFICIENT_PERMISSIONS = 9
    private const val LANGUAGE_NOT_SUPPORTED = 12
    private const val LANGUAGE_UNAVAILABLE = 13
    const val MAX_FAILURES = 10
    const val FAILURE_WINDOW_MS = 10_000L

    /** [code] 0 = a normal result. [failures]: errors in a row that were not "heard nothing" (including this one). */
    fun forError(code: Int, failures: Int = 1, firstFailureAgoMs: Long = 0): RestartAction {
        if (code == INSUFFICIENT_PERMISSIONS) return RestartAction.Fatal("Microphone permission is missing")
        if (code == LANGUAGE_NOT_SUPPORTED) return RestartAction.Fatal("English speech recognition isn't available on this phone")
        if (code == LANGUAGE_UNAVAILABLE) return RestartAction.Fatal("The English speech pack isn't installed")
        if (code == 0 || code == NO_MATCH || code == SPEECH_TIMEOUT) return RestartAction.Restart(150)
        if (failures >= MAX_FAILURES && firstFailureAgoMs <= FAILURE_WINDOW_MS) return RestartAction.Fatal("Voice recognition isn't working")
        if (code == BUSY || code == CLIENT) return RestartAction.Recreate(500)
        return RestartAction.Restart((500L * failures).coerceAtMost(5_000))
    }
}
