package io.github.alexknight0.koreansrs.ui

/**
 * Blank space (px) to keep at the bottom so the layout does not jump when the keyboard comes and goes: on a listening
 * card in All mode the keyboard is hidden but its tallest-seen height stays reserved, shrinking as the real keyboard
 * (imeNowPx) appears. Spelling-only and listening-only modes reserve nothing.
 */
fun reservedImeSpace(mode: String, listeningCard: Boolean, maxSeenPx: Int, imeNowPx: Int): Int =
    if (mode == "all" && listeningCard) maxOf(0, maxSeenPx - imeNowPx) else 0
