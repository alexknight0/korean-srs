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

private const val COMMANDS = "stop · english · good · again · undo · repeat · exit"

private fun granted(ctx: android.content.Context, p: String) = ContextCompat.checkSelfPermission(ctx, p) == PackageManager.PERMISSION_GRANTED

/** One line of what the mode is doing now. */
fun hfStatus(s: HfState, pauseSec: Double): String = when (s.phase) {
    HfPhase.PLAYING, HfPhase.GAP, HfPhase.LOADING -> "Repeating the Korean with ${pauseSec.toString().removeSuffix(".0")} s pauses"
    HfPhase.STOPPED -> if (s.stoppedBy == StoppedBy.TIMEOUT) "No command heard for a while, so it stopped. Say repeat to go on." else "Stopped. Say repeat to go on."
    HfPhase.ENGLISH -> "Speaking the English"
    HfPhase.FOCUS_PAUSED -> "Paused: another app is playing"
    HfPhase.DONE -> s.message ?: "No more cards"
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
        if (granted(ctx, Manifest.permission.RECORD_AUDIO)) c.enterHandsFree() else c.toast = "Hands-free listening needs the microphone permission."
    }
    if (ask) AlertDialog(
        onDismissRequest = { ask = false },
        title = { Text("Hands-free listening") },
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

/** Over the dimmed review screen: says it is in listening mode, what it is doing, what it understands, and turns it off. Never dimmed. */
@Composable
fun HandsFreeBanner(c: Controller) {
    val s = c.hf
    val p = Pal
    val shape = RoundedCornerShape(20.dp)
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xFF4F8A6C), Color(0xFF4B8AA0))).let { if (p.dark) Brush.linearGradient(listOf(Color(0xFF24473A), Color(0xFF23455A))) else it }, shape)
            .border(1.dp, p.line, shape).padding(14.dp).testTag("hf-banner"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text("Hands-free listening mode", fontSize = 18.sp, fontWeight = FontWeight.Bold, color = Color.White)
        Text(hfStatus(s, c.handsFreePrefs.pauseSeconds), color = Color(0xFFE6EEF2), fontSize = 14.sp, modifier = Modifier.testTag("hf-status"))
        s.lastHeard?.let { Text("Heard: “$it”", color = Color(0xFFC9D8DF), fontSize = 12.sp, modifier = Modifier.testTag("hf-heard")) }
        s.micProblem?.let { Text(it, color = Color(0xFFFFD6A5), fontSize = 12.sp, modifier = Modifier.testTag("hf-problem")) }
        Text("Say: $COMMANDS", color = Color(0xFFE6EEF2), fontSize = 12.sp, modifier = Modifier.testTag("hf-commands"))
        Text("The controls below are switched off until you turn this off.", color = Color(0xFFC9D8DF), fontSize = 12.sp)
        Button({ c.stopHandsFree() }, Modifier.fillMaxWidth().padding(top = 6.dp).height(52.dp).testTag("hf-off")) {
            Text("Turn off listening mode", fontSize = 16.sp, fontWeight = FontWeight.Bold)
        }
    }
}

/** On the listening card: turns hands-free listening on for this and the following cards. */
@Composable
fun HandsFreeToggle(start: () -> Unit) {
    val p = Pal
    val shape = RoundedCornerShape(14.dp)
    Row(Modifier.padding(horizontal = 12.dp, vertical = 2.dp).clip(shape).cardLook(p, shape).clickable { start() }.padding(horizontal = 14.dp, vertical = 8.dp).testTag("hf-toggle"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("◉", color = p.accentText, fontSize = 14.sp)
        Text("Hands-free listening", color = p.ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        Text("Turn on", color = p.accentText, fontSize = 14.sp)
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
            Text("Hands-free listening is on", fontWeight = FontWeight.Bold, color = p.ink)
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
    Text("Hands-free listening", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 12.dp))
    OutlinedTextField(pause, { pause = it; it.toDoubleOrNull()?.let { v -> prefs.pauseSeconds = v } }, Modifier.fillMaxWidth().testTag("hf-pause"),
        label = { Text("Pause between repeats (seconds, 1-30)") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
    OutlinedTextField(timeout, { timeout = it; it.toDoubleOrNull()?.let { v -> prefs.timeoutMinutes = v } }, Modifier.fillMaxWidth().testTag("hf-timeout"),
        label = { Text("Stop repeating after (minutes without a command, 1-60)") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
    Text("These two are kept on this phone only.", style = MaterialTheme.typography.bodySmall)
}
