package io.github.alexknight0.koreansrs.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.handsfree.HfPhase
import io.github.alexknight0.koreansrs.handsfree.HfState
import io.github.alexknight0.koreansrs.handsfree.StoppedBy

private const val COMMANDS = "stop · english · good · again · undo · repeat (or start, resume) · exit"

private fun granted(ctx: android.content.Context, p: String) = ContextCompat.checkSelfPermission(ctx, p) == PackageManager.PERMISSION_GRANTED

/** One line of what the mode is doing now. */
fun hfStatus(s: HfState, pauseSec: Double): String = when (s.phase) {
    HfPhase.PLAYING, HfPhase.GAP, HfPhase.LOADING -> "Repeating the Korean with ${pauseSec.toString().removeSuffix(".0")} s pauses"
    HfPhase.STOPPED -> if (s.stoppedBy == StoppedBy.TIMEOUT) "No command heard for a while, so it stopped. Say repeat, start or resume to go on." else "Stopped. Say repeat, start or resume to go on."
    HfPhase.ENGLISH -> "Speaking the English"
    HfPhase.FOCUS_PAUSED -> "Paused: another app is playing"
    HfPhase.DONE -> s.message ?: "No more cards"
    HfPhase.SPELLING -> "Spelling card: waiting for a listening card"
    HfPhase.OFF -> ""
}

/**
 * Returns what to call to turn hands-free listening on: asks for the microphone (and notification) permission first,
 * with an explanation, then starts. The service has to be started from the visible app (Android's rule for the microphone).
 */
@Composable
fun rememberHandsFreeStarter(c: Controller): () -> Unit {
    val ctx = LocalContext.current
    var ask by remember { mutableStateOf(false) }
    val perms = remember { if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS) else arrayOf(Manifest.permission.RECORD_AUDIO) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        // Without the notification permission it still runs (the Turn off button just isn't shown on the lock screen).
        if (granted(ctx, Manifest.permission.RECORD_AUDIO)) c.enterHandsFree() else c.toast = "Voice control needs the microphone permission."
    }
    if (ask) AlertDialog(
        onDismissRequest = { ask = false },
        title = { Text("Voice control") },
        text = { Text("It hears your voice through the phone's microphone to catch \"good\", \"again\", \"stop\" and the other commands. The recognition happens on the phone.\n\nNotifications are needed to show the Turn off button on the lock screen while it runs.") },
        confirmButton = { TextButton({ ask = false; launcher.launch(perms) }, Modifier.testTag("hf-permission-ok")) { Text("Continue") } },
        dismissButton = { TextButton({ ask = false }) { Text("Cancel") } },
        containerColor = Pal.sheet,
    )
    return {
        when {
            !granted(ctx, Manifest.permission.RECORD_AUDIO) -> ask = true
            Build.VERSION.SDK_INT >= 33 && !granted(ctx, Manifest.permission.POST_NOTIFICATIONS) -> launcher.launch(perms)
            else -> c.enterHandsFree()
        }
    }
}

/**
 * Floats over the review screen (nothing is pushed or dimmed; every button stays usable): a small pill saying voice
 * control is on. A tap opens a panel under it with what it is doing, what it understands and the off button.
 */
@Composable
fun VoiceControlChip(c: Controller, modifier: Modifier = Modifier) {
    val s = c.hf
    val p = Pal
    var open by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(18.dp)
    val fill = if (p.dark) Color(0xF2203F34) else Color(0xF2356F59)
    Column(modifier, horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.clip(RoundedCornerShape(50)).background(fill, RoundedCornerShape(50)).border(1.dp, p.line, RoundedCornerShape(50))
            .clickable { open = !open }.padding(horizontal = 12.dp, vertical = 6.dp).testTag("hf-chip"),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("◉", color = Color(0xFF9BE3B8), fontSize = 12.sp)
            Text("Voice control on", color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Text(if (open) "▴" else "▾", color = Color(0xFFC9D8DF), fontSize = 12.sp)
        }
        if (open) Column(
            Modifier.widthIn(max = 300.dp).clip(shape).background(fill, shape).border(1.dp, p.line, shape).padding(14.dp).testTag("hf-banner"),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(hfStatus(s, c.handsFreePrefs.pauseSeconds), color = Color(0xFFE6EEF2), fontSize = 14.sp, modifier = Modifier.testTag("hf-status"))
            s.lastHeard?.let { Text("Heard: “$it”", color = Color(0xFFC9D8DF), fontSize = 12.sp, modifier = Modifier.testTag("hf-heard")) }
            s.micProblem?.let { Text(it, color = Color(0xFFFFD6A5), fontSize = 12.sp, modifier = Modifier.testTag("hf-problem")) }
            Text("Say: $COMMANDS", color = Color(0xFFE6EEF2), fontSize = 12.sp, modifier = Modifier.testTag("hf-commands"))
            Text("The buttons work as usual too.", color = Color(0xFFC9D8DF), fontSize = 12.sp)
            Button({ open = false; c.stopHandsFree() }, Modifier.fillMaxWidth().padding(top = 6.dp).height(44.dp).testTag("hf-off")) {
                Text("Turn off voice control", fontSize = 15.sp, fontWeight = FontWeight.Bold)
            }
        }
    }
}

/** On the home screen while it runs. */
@Composable
fun HandsFreeHomeBanner(c: Controller) {
    val p = Pal
    val shape = RoundedCornerShape(20.dp)
    Row(Modifier.fillMaxWidth().clip(shape).background(Brush.linearGradient(listOf(Color(0x334F8A6C), Color(0x334B8AA0))), shape).border(1.dp, p.line, shape).padding(14.dp).testTag("hf-home-banner"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Text("Voice control is on", fontWeight = FontWeight.Bold, color = p.ink)
            Text(hfStatus(c.hf, c.handsFreePrefs.pauseSeconds), fontSize = 12.sp, color = p.sub)
        }
        OutlinedButton({ c.open(io.github.alexknight0.koreansrs.Screen.REVIEW) }, Modifier.testTag("hf-home-open")) { Text("Open") }
        Button({ c.stopHandsFree() }, Modifier.testTag("hf-home-off")) { Text("Turn off") }
    }
}

/** Options: the pause between repeats and the minutes without a command. Local to this phone, saved as typed. */
@Composable
fun HandsFreeSettings(c: Controller) {
    val prefs = c.handsFreePrefs
    var pause by remember { mutableStateOf(prefs.pauseSeconds.toString().removeSuffix(".0")) }
    var timeout by remember { mutableStateOf(prefs.timeoutMinutes.toString().removeSuffix(".0")) }
    Text("Voice control", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 12.dp))
    OutlinedTextField(pause, { pause = it; it.toDoubleOrNull()?.let { v -> prefs.pauseSeconds = v } }, Modifier.fillMaxWidth().testTag("hf-pause"),
        label = { Text("Pause between repeats (seconds, 1-30)") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
    OutlinedTextField(timeout, { timeout = it; it.toDoubleOrNull()?.let { v -> prefs.timeoutMinutes = v } }, Modifier.fillMaxWidth().testTag("hf-timeout"),
        label = { Text("Stop repeating after (minutes without a command, 1-60)") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
    Text("These two are kept on this phone only.", style = MaterialTheme.typography.bodySmall)
}
