package io.github.alexknight0.koreansrs.ui

import io.github.alexknight0.koreansrs.model.GenStage
import io.github.alexknight0.koreansrs.model.SyncRun
import java.time.Instant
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
