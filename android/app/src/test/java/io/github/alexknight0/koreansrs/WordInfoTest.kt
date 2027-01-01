package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.model.LearnResult
import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.model.MeaningV
import io.github.alexknight0.koreansrs.model.VariantRef
import io.github.alexknight0.koreansrs.model.WordInfo
import io.github.alexknight0.koreansrs.model.WordInfoFull
import io.github.alexknight0.koreansrs.ui.MeaningAction
import io.github.alexknight0.koreansrs.ui.glossMatches
import io.github.alexknight0.koreansrs.ui.learnMessage
import io.github.alexknight0.koreansrs.ui.learningLabel
import io.github.alexknight0.koreansrs.ui.meaningAction
import io.github.alexknight0.koreansrs.ui.popupData
import io.github.alexknight0.koreansrs.ui.senseRows
import io.github.alexknight0.koreansrs.ui.stopConfirmText
import io.github.alexknight0.koreansrs.ui.variantFor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** GET /words/:lemma/info and POST /words/:base/variants: parsing, what the popup shows and what each meaning offers. */
class WordInfoTest {
    private val infoJson = """{"lemma":"인포","base":null,"found":true,"source":"sentence","en":"info","hanja":[{"sp":"情報","ch":[["情","정","feeling"]]}],
      "meanings":[{"g":"info","p":"n.","d":["Facts."],"h":"情報"},{"g":"pocket; money","p":"n.","variant":{"key":"인포#kr1.1","sense":"kr1.1","status":"learning","priority":7,"priority_source":"user"}},{"g":"news"}],
      "state":"learning","priority":7,"priority_source":"user","variants":[{"key":"인포#kr1.1","sense":"kr1.1","gloss":"pocket","status":"learning","priority":7,"priority_source":"user","custom":false}],"extra":1}"""

    @Test fun theInfoRouteAnswerParses() {
        val i = MalmunJson.decodeFromString<WordInfoFull>(infoJson)
        assertTrue(i.found); assertEquals("sentence", i.source); assertEquals(3, i.meanings.size)
        assertEquals("情報", i.hanja[0].sp); assertEquals(7, i.priority); assertEquals("user", i.prioritySource)
        assertEquals("인포#kr1.1", i.meanings[1].variant?.key); assertNull(i.meanings[2].variant)
        assertEquals("pocket", i.variants[0].gloss)
    }

    @Test fun anEmptyAnswerIsNotFound() {
        val i = MalmunJson.decodeFromString<WordInfoFull>("""{"lemma":"x","found":false,"meanings":[],"state":"unknown","priority":null,"variants":[]}""")
        assertFalse(i.found); assertTrue(i.meanings.isEmpty()); assertNull(i.priority)
    }

    @Test fun theLearnAnswerParses() {
        val r = MalmunJson.decodeFromString<LearnResult>("""{"lemma":"인포#c1","sense":"c1","status":"learning","applied":true,"priority":5,"priority_source":"auto","variant":{"key":"인포#c1","gloss":"news","status":"learning","custom":true}}""")
        assertTrue(r.applied); assertEquals(5, r.priority); assertEquals("auto", r.prioritySource); assertEquals("news", r.variant?.gloss)
        assertFalse(MalmunJson.decodeFromString<LearnResult>("""{"lemma":"a#b","applied":false,"dry":true}""").applied)
    }

    @Test fun routeDataWinsButTheSentenceDataIsTheFallback() {
        val remote = MalmunJson.decodeFromString<WordInfoFull>(infoJson)
        val local = WordInfo(en = "local", meanings = listOf(io.github.alexknight0.koreansrs.model.Meaning("only local")), state = "learning")
        val both = popupData(local, remote)
        assertEquals(3, both.meanings.size); assertEquals("info", both.en); assertTrue(both.remote); assertEquals(7, both.priority)
        val offline = popupData(local, null)
        assertEquals(listOf("only local"), offline.meanings.map { it.g }); assertFalse(offline.remote); assertNull(offline.priority)
        assertEquals("unknown", popupData(null, null).state)
        assertEquals("known", popupData(null, remote.copy(state = "known")).state)
    }

    @Test fun thePriorityShowsOnlyWhileTheWordIsLearning() {
        val remote = MalmunJson.decodeFromString<WordInfoFull>(infoJson)
        assertNull(popupData(WordInfo(state = "known"), remote).priority)
        assertEquals(7, popupData(WordInfo(state = "learning"), remote).priority)
        assertNull(popupData(null, remote.copy(priority = null)).priority)
    }

    @Test fun eachMeaningOffersLearnLearningOrNothing() {
        val learn = MeaningV("news")
        val studied = MeaningV("pocket", variant = VariantRef("인포#kr1.1", status = "learning", priority = 7, prioritySource = "user"))
        val stopped = MeaningV("old", variant = VariantRef("인포#c2", status = "unknown"))
        assertEquals(MeaningAction.Learn, meaningAction(learn, "인포", remote = true))
        assertEquals(MeaningAction.Learning("인포#kr1.1", 7, "user"), meaningAction(studied, "인포", remote = true))
        assertEquals(MeaningAction.Learn, meaningAction(stopped, "인포", remote = true))
        assertEquals(MeaningAction.Hidden, meaningAction(learn, "인포", remote = false)) // offline: nothing to write to
        assertEquals(MeaningAction.Hidden, meaningAction(studied, "인포#kr1.1", remote = true)) // a separate meaning's own popup
    }

    @Test fun glossMatchingIsTheWorkersRule() {
        assertTrue(glossMatches("Apple", "apple")); assertTrue(glossMatches("pocket; money", "pocket")); assertTrue(glossMatches("pocket", "pocket; money"))
        assertFalse(glossMatches("pocket", "pock")); assertFalse(glossMatches("", "")); assertFalse(glossMatches("to eat", "eat"))
    }

    @Test fun aLearningVariantBeatsAStoppedOne() {
        val vs = listOf(VariantRef("a#1", gloss = "news", status = "unknown"), VariantRef("a#2", gloss = "News", status = "learning"))
        assertEquals("a#2", variantFor("news", vs)?.key)
        assertEquals("a#1", variantFor("news", vs.take(1))?.key)
        assertNull(variantFor("other", vs))
    }

    @Test fun theWordsPageSensesGetLearnOrLearning() {
        val vs = listOf(VariantRef("사과#c1", gloss = "apology", status = "learning", priority = 6, prioritySource = "auto"))
        val rows = senseRows(listOf("apple", "apology"), vs, remote = true)
        assertEquals(MeaningAction.Learn, rows[0].action)
        assertEquals(MeaningAction.Learning("사과#c1", 6, "auto"), rows[1].action)
        assertTrue(senseRows(listOf("apple"), vs, remote = false).all { it.action == MeaningAction.Hidden })
    }

    @Test fun theLabelsAndMessages() {
        assertEquals("Learning · Priority 6", learningLabel(6)); assertEquals("Learning", learningLabel(null))
        assertTrue(learnMessage("done").contains("next sync"))
        assertTrue(learnMessage("failed").contains("nothing changed") && learnMessage("failed").contains("try again"))
        assertTrue(learnMessage("offline").contains("online"))
        assertEquals("", learnMessage(null)); assertEquals("", learnMessage("busy"))
        assertTrue(stopConfirmText("news").contains("“news”") && stopConfirmText("news").contains("kept"))
    }
}
