package io.github.alexknight0.koreansrs.typein

import java.text.Normalizer

// Type-in grading and the syllable diff. Same algorithm as docs/typein.js; both are tested against shared/typein-cases.json.

enum class Op { OK, WRONG, MISSING, EXTRA }

/** [typed] and [answer] are one character each (or "" when absent); see [TypeIn.diff]. */
data class DiffOp(val op: Op, val typed: String, val answer: String)

object TypeIn {
    private val spaces = Regex("\\s+")

    /** NFC, trim, collapse runs of whitespace to one space. */
    fun normalize(s: String?): String =
        Normalizer.normalize(s ?: "", Normalizer.Form.NFC).trim().replace(spaces, " ")

    /** Exact match of the whole typed word after normalising both sides. Spaces do not count, so a phrase
     *  (자체 휴강) is right typed with or without its space. */
    fun grade(typed: String?, answer: String?): Boolean = normalize(typed).replace(" ", "") == normalize(answer).replace(" ", "")

    private fun chars(s: String): List<String> {
        val out = ArrayList<String>()
        var i = 0
        while (i < s.length) { // by code point, like [...string] in JS
            val n = Character.charCount(s.codePointAt(i))
            out.add(s.substring(i, i + n))
            i += n
        }
        return out
    }

    /**
     * Syllable-level diff in answer order. Alignment is the longest common subsequence; backtracking from the end
     * prefers to skip an answer syllable over a typed one when the table is tied. Between two matched syllables the
     * unmatched typed and answer syllables are paired by position as WRONG, the leftovers are EXTRA (typed longer)
     * or MISSING (answer longer).
     */
    fun diff(typed: String?, answer: String?): List<DiffOp> {
        val t = chars(normalize(typed))
        val a = chars(normalize(answer))
        val dp = Array(a.size + 1) { IntArray(t.size + 1) }
        for (i in 1..a.size) for (j in 1..t.size) {
            dp[i][j] = if (a[i - 1] == t[j - 1]) dp[i - 1][j - 1] + 1 else maxOf(dp[i - 1][j], dp[i][j - 1])
        }
        val pairs = ArrayList<Pair<Int, Int>>() // matched (answerIndex, typedIndex), built backwards
        var i = a.size
        var j = t.size
        while (i > 0 && j > 0) {
            if (a[i - 1] == t[j - 1]) { pairs.add((i - 1) to (j - 1)); i--; j-- }
            else if (dp[i - 1][j] >= dp[i][j - 1]) i--
            else j--
        }
        pairs.reverse()
        pairs.add(a.size to t.size) // sentinel closes the last gap
        val ops = ArrayList<DiffOp>()
        var ai = 0
        var ti = 0
        for ((ma, mt) in pairs) {
            val ga = a.subList(ai, ma)
            val gt = t.subList(ti, mt)
            for (k in 0 until maxOf(ga.size, gt.size)) {
                when {
                    k < ga.size && k < gt.size -> ops.add(DiffOp(Op.WRONG, gt[k], ga[k]))
                    k < gt.size -> ops.add(DiffOp(Op.EXTRA, gt[k], ""))
                    else -> ops.add(DiffOp(Op.MISSING, "", ga[k]))
                }
            }
            if (ma < a.size) ops.add(DiffOp(Op.OK, a[ma], a[ma]))
            ai = ma + 1
            ti = mt + 1
        }
        return ops
    }
}
