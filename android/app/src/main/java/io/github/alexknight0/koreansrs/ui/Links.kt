package io.github.alexknight0.koreansrs.ui

import java.net.URLEncoder
import java.text.Normalizer

/** Links into Alex's dictionary site (the same ones the Smarter Subtitles extension and the website use). */
const val DICT_URL = "https://alexknight0.github.io/korean-dict/"

private fun enc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

/** The dictionary's page for a word: the key is the headword with spaces, `^` and `-` removed (NFC). */
fun dictLink(lemma: String) = "$DICT_URL#w=" + enc(Normalizer.normalize(lemma.substringBefore('#'), Normalizer.Form.NFC).replace(Regex("[\\s^-]"), ""))

/** The dictionary's page for a hanja character (the words written with it). */
fun hanjaLink(c: String) = "$DICT_URL#h=" + enc(c)
