package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.github.alexknight0.koreansrs.BuildConfig
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Loaded
import io.github.alexknight0.koreansrs.Screen
import io.github.alexknight0.koreansrs.model.Settings

@Composable
fun SettingsScreen(c: Controller) {
    LaunchedEffect(Unit) { if (c.screen == Screen.SETTINGS && c.settings is Loaded.Loading) c.loadSettings() }
    var unpair by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Settings", style = MaterialTheme.typography.headlineSmall)
        when (val s = c.settings) {
            Loaded.Loading -> Text("Loading…")
            is Loaded.Failed -> Text(s.message, color = MaterialTheme.colorScheme.error)
            is Loaded.Ok -> SettingsForm(c, s.value)
        }
        Text("Phone", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 12.dp))
        Text("Server: ${c.device?.api ?: ""}\nVersion ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall)
        OutlinedButton({ unpair = true }, Modifier.testTag("unpair")) { Text("Unpair this phone") }
    }
    if (unpair) AlertDialog(
        onDismissRequest = { unpair = false },
        title = { Text("Unpair this phone?") },
        text = { Text("The saved cards and any answers not yet sent are deleted from this phone. Revoke the token on the website too.") },
        confirmButton = { TextButton({ unpair = false; c.unpair() }) { Text("Unpair") } },
        dismissButton = { TextButton({ unpair = false }) { Text("Cancel") } },
    )
}

@Composable
private fun SettingsForm(c: Controller, cur: Settings) {
    // One text per field so half-typed numbers are allowed; parsed on save.
    var newPerDay by remember(cur) { mutableStateOf(cur.newPerDay.toString()) }
    var extra by remember(cur) { mutableStateOf(cur.extraNewStep.toString()) }
    var steps by remember(cur) { mutableStateOf(cur.learningSteps.joinToString(", ")) }
    var retention by remember(cur) { mutableStateOf(cur.desiredRetention.toString()) }
    var known by remember(cur) { mutableStateOf(cur.knownThreshold.toString()) }
    var revert by remember(cur) { mutableStateOf(cur.revertThreshold.toString()) }
    var dayStart by remember(cur) { mutableStateOf(cur.dayStartHour.toString()) }
    var tz by remember(cur) { mutableStateOf(cur.timezone) }
    var slow by remember(cur) { mutableStateOf(cur.slowReplayRate.toString()) }
    var lose by remember(cur) { mutableStateOf(cur.loseCreditForAllWords) }
    var err by remember(cur) { mutableStateOf("") }

    @Composable
    fun Field(label: String, v: String, tag: String, number: Boolean = true, set: (String) -> Unit) = OutlinedTextField(
        v, set, Modifier.fillMaxWidth().testTag(tag), label = { Text(label) }, singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = if (number) KeyboardType.Decimal else KeyboardType.Text),
    )
    Field("New cards per day (0-500)", newPerDay, "set-new_per_day") { newPerDay = it }
    Field("Extra new cards per \"Study more\" press (1-200)", extra, "set-extra_new_step") { extra = it }
    Field("Learning steps (1m, 10m, 1h, 1d)", steps, "set-learning_steps", false) { steps = it }
    Field("Desired retention (0.7-0.99)", retention, "set-desired_retention") { retention = it }
    Field("Known: both cards need stability of at least (days)", known, "set-known_threshold") { known = it }
    Field("Back to learning: either card below (days)", revert, "set-revert_threshold") { revert = it }
    Field("Day starts at (hour, 0-12)", dayStart, "set-day_start_hour") { dayStart = it }
    Field("Time zone", tz, "set-timezone", false) { tz = it }
    Field("Slow replay speed (0.3-1)", slow, "set-slow_replay_rate") { slow = it }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Switch(lose, { lose = it }, Modifier.testTag("set-lose_credit_for_all_words"))
        Text("An Again on a sentence also takes credit from its other known words (off: only Good gives credit)", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
    }
    val msg = err.ifEmpty { c.settingsMsg }
    if (msg.isNotEmpty()) Text(msg, modifier = Modifier.testTag("settings-msg"))
    Button({
        val n = newPerDay.toIntOrNull(); val e = extra.toIntOrNull(); val r = retention.toDoubleOrNull(); val k = known.toDoubleOrNull()
        val v = revert.toDoubleOrNull(); val d = dayStart.toIntOrNull(); val sr = slow.toDoubleOrNull()
        val list = steps.split(",").map { it.trim() }.filter { it.isNotEmpty() }
        if (n == null || e == null || r == null || k == null || v == null || d == null || sr == null || list.isEmpty()) err = "Check the numbers."
        else { err = ""; c.saveSettings(Settings(list, n, e, r, k, v, d, tz.trim(), lose, sr)) }
    }, Modifier.testTag("settings-save")) { Text("Save settings") }
}
