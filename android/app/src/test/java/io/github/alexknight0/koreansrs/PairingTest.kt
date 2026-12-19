package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.net.DEFAULT_API
import io.github.alexknight0.koreansrs.store.PairInfo
import io.github.alexknight0.koreansrs.store.Pairing
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PairingTest {
    private val tok = "mlm_AbCd1234-_efGH5678"

    @Test
    fun parsesLinkWithEncodedApi() {
        val p = Pairing.parse("korean-srs://pair?token=$tok&api=http%3A%2F%2F10.0.2.2%3A8787")
        assertEquals(PairInfo(tok, "http://10.0.2.2:8787"), p)
    }

    @Test
    fun linkWithoutApiUsesTheDefault() {
        assertEquals(PairInfo(tok, DEFAULT_API), Pairing.parse("  korean-srs://pair?token=$tok\n"))
    }

    @Test
    fun pastedBareTokenAndApiField() {
        assertEquals(PairInfo(tok, DEFAULT_API), Pairing.parse(" $tok "))
        assertEquals(PairInfo(tok, "https://my.example.dev"), Pairing.parse(tok, "https://my.example.dev/"))
        assertEquals(PairInfo(tok, "http://localhost:8787"), Pairing.parse("korean-srs://pair?token=$tok&api=https%3A%2F%2Fother.dev", "http://localhost:8787"), "the field wins over the link")
    }

    @Test
    fun rejectsBadInput() {
        assertNull(Pairing.parse(""))
        assertNull(Pairing.parse("hello world"))
        assertNull(Pairing.parse("korean-srs://pair?api=https%3A%2F%2Fa.dev"), "no token")
        assertNull(Pairing.parse("korean-srs://other?token=$tok"))
        assertNull(Pairing.parse("https://evil.example/?token=$tok"))
        assertNull(Pairing.parse(tok, "http://evil.example"), "cleartext only for the emulator/localhost")
        assertNull(Pairing.parse(tok, "https://a.dev/path"), "base URL only")
        assertNull(Pairing.parse(tok, "ftp://a.dev"))
        assertNull(Pairing.parse("mlm_short"))
    }
}
