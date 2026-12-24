package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.GenStage
import io.github.alexknight0.koreansrs.net.ApiError
import io.github.alexknight0.koreansrs.net.ErrorKind
import io.github.alexknight0.koreansrs.model.SyncRun
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** "Writing sentences 8/15", "Failed: reason" and so on: the stage line of a word in the newest generation run. */
fun genText(g: GenStage): String {
    val frac = if (g.n != null && (g.total ?: 0) > 0) " ${g.n}/${g.total}" else ""
    return when (g.stage) {
        "queued" -> "Queued"
        "sentences" -> "Writing sentences$frac"
        "audio" -> "Making audio$frac"
        "uploading" -> "Uploading"
        "done" -> "Done"
        "failed" -> "Failed" + (g.reason?.takeIf { it.isNotBlank() }?.let { ": $it" } ?: "")
        else -> g.stage
    }
}

/** "45 s", "1 min 35 s", "2 h 5 min". */
fun durationText(ms: Long): String {
    val s = maxOf(0L, Math.round(ms / 1000.0))
    return when {
        s < 60 -> "$s s"
        s < 3600 -> "${s / 60} min ${s % 60} s"
        else -> "${s / 3600} h ${(s % 3600) / 60} min"
    }
}

fun runChipText(r: SyncRun?): String = when (r?.state) { null -> "No runs yet"; "running" -> "Running"; "done" -> "Done"; else -> "Failed" }

fun runSourceText(r: SyncRun): String = if (r.source == "cloud") "Cloud" else "Mac"

/** "Started 08:21 pm · 1 min 35 s · 2/5 words"; the duration is live ([now]) while the run is running. */
fun runInfoText(r: SyncRun, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val end = if (r.state == "running") now else r.finishedAt ?: r.updatedAt
    val at = DateTimeFormatter.ofPattern("hh:mm a").format(Instant.ofEpochMilli(r.startedAt).atZone(zone)).lowercase()
    return "Started $at · ${durationText(end - r.startedAt)} · ${r.done}/${r.planned} words"
}

/** What the run panel says about a failed run: the reason the tools or the Worker gave (a plain sentence), else a pointer to the log. */
fun runErrorText(r: SyncRun): String? =
    if (r.state != "failed") null else r.error?.takeIf { it.isNotBlank() } ?: if (r.runUrl != null) "Failed: see the log" else "Failed"

/** The line under a word in the list when the newest run failed on it ("Failed: Gemini's free daily limit reached, resumes tomorrow"), else null. */
fun wordFailText(g: GenStage?): String? = if (g != null && g.stage == "failed" && !g.reason.isNullOrBlank()) genText(g) else null

/** "10:00 am" (today), "10:00 am tomorrow" or "10:00 am Tue, 29 Dec": when Cloudflare's daily limit lifts, in the viewer's time zone. */
fun resetText(resetsAt: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val at = Instant.ofEpochMilli(resetsAt).atZone(zone)
    val clock = DateTimeFormatter.ofPattern("h:mm a", java.util.Locale.ENGLISH).format(at).lowercase()
    val days = java.time.temporal.ChronoUnit.DAYS.between(Instant.ofEpochMilli(now).atZone(zone).toLocalDate(), at.toLocalDate())
    return when {
        days <= 0 -> clock
        days == 1L -> "$clock tomorrow"
        else -> "$clock ${DateTimeFormatter.ofPattern("EEE, d MMM", java.util.Locale.ENGLISH).format(at)}"
    }
}

/** What the Words page says when GET /words failed (it keeps the last copy when it has one): the cause in plain words. Same texts as the website. */
fun wordsFailureNote(e: ApiError, hasCopy: Boolean, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): String {
    val copy = if (hasCopy) " This is the last copy." else ""
    if (e.isD1Limit) {
        val whenText = e.resetsAt?.let { " after ${resetText(it, now, zone)}" } ?: " tomorrow"
        return "Cloudflare's daily database limit is reached; Malmun works again$whenText.$copy"
    }
    if (e.kind == ErrorKind.NETWORK) return if (hasCopy) "Can't reach the server.$copy" else "Can't reach the server. The Words page needs a connection."
    val msg = (e.message ?: "Something went wrong").trimEnd('.') + "."
    return msg + copy
}
