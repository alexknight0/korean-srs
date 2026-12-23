package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.ui.dictLink
import io.github.alexknight0.koreansrs.ui.hanjaLink
import kotlin.test.Test
import kotlin.test.assertEquals

class LinksTest {
    @Test
    fun dictionaryLinksMatchTheWebsite() {
        assertEquals("https://alexknight0.github.io/korean-dict/#w=%EC%B1%85", dictLink("책"))
        assertEquals("https://alexknight0.github.io/korean-dict/#h=%E5%86%8A", hanjaLink("冊"))
        // spaces, ^ and - are not part of a dictionary key
        assertEquals(dictLink("조심하다"), dictLink("조심 하다"))
        assertEquals(dictLink("가"), dictLink("-가"))
        // a variant key links to its word
        assertEquals(dictLink("사과"), dictLink("사과#kr15830.1"))
    }
}
