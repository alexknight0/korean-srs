package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.net.DEFAULT_API

@Composable
fun PairScreen(c: Controller) {
    var token by rememberSaveable { mutableStateOf("") }
    var api by rememberSaveable { mutableStateOf("") }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Malmun 말문", style = MaterialTheme.typography.headlineMedium)
        Text("Pair this phone: open the website's \"Pair a phone\" page, create a token and either tap its link on this phone or paste the token here.",
            style = MaterialTheme.typography.bodyMedium)
        OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth().testTag("pair-token"), label = { Text("Token or pairing link") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), singleLine = true)
        OutlinedTextField(api, { api = it }, Modifier.fillMaxWidth().testTag("pair-api"), label = { Text("Server URL (optional)") },
            placeholder = { Text(DEFAULT_API) }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), singleLine = true)
        c.pairError?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("pair-error")) }
        Button({ c.pair(token, api) }, Modifier.testTag("pair-button"), enabled = token.isNotBlank() && !c.pairing) {
            Text(if (c.pairing) "Checking…" else "Pair")
        }
        if (c.ss.pendingCount() > 0) Text("${c.ss.pendingCount()} answers are saved on this phone and will be sent after pairing.", style = MaterialTheme.typography.bodySmall)
    }
}

private fun io.github.alexknight0.koreansrs.session.SessionState.pendingCount() = events.size + ops.size
