package io.github.alexknight0.koreansrs.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BarChart
import androidx.compose.material.icons.filled.School
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Screen

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun MalmunRoot(c: Controller) {
    val snack = remember { SnackbarHostState() }
    val toast = c.toast
    LaunchedEffect(toast) {
        if (toast != null) { snack.showSnackbar(toast); c.toast = null }
    }
    // Remember the tallest keyboard once it has settled (used to reserve its space on listening cards).
    val imeNow = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(imeNow) { if (imeNow > 0) { delay(400); c.noteIme(imeNow) } }
    BackHandler(enabled = c.screen == Screen.STATS || c.screen == Screen.SETTINGS) { c.open(Screen.REVIEW) }
    Scaffold(
        modifier = Modifier.fillMaxSize().imePadding().semantics { testTagsAsResourceId = true },
        snackbarHost = { SnackbarHost(snack) },
        topBar = {
            if (c.screen != Screen.PAIR) Surface(Modifier.fillMaxWidth().statusBarsPadding(), color = MaterialTheme.colorScheme.surfaceContainer) {
                Row(Modifier.fillMaxWidth().height(40.dp)) {
                    NavTab(c.screen == Screen.REVIEW, "Review", Icons.Filled.School, "nav-review", Modifier.weight(1f)) { c.open(Screen.REVIEW) }
                    NavTab(c.screen == Screen.STATS, "Stats", Icons.Filled.BarChart, "nav-stats", Modifier.weight(1f)) { c.open(Screen.STATS) }
                    NavTab(c.screen == Screen.SETTINGS, "Settings", Icons.Filled.Settings, "nav-settings", Modifier.weight(1f)) { c.open(Screen.SETTINGS) }
                }
            }
        },
    ) { pad ->
        Box(Modifier.padding(pad).fillMaxSize()) {
            when (c.screen) {
                Screen.PAIR -> PairScreen(c)
                Screen.REVIEW -> ReviewScreen(c)
                Screen.STATS -> StatsScreen(c)
                Screen.SETTINGS -> SettingsScreen(c)
            }
        }
    }
}

/** One small tab of the top bar; the selected one is tinted and underlined. */
@Composable
private fun NavTab(selected: Boolean, label: String, icon: ImageVector, tag: String, modifier: Modifier, onClick: () -> Unit) {
    val color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
    Column(modifier.fillMaxHeight().clickable(onClick = onClick).testTag(tag), horizontalAlignment = Alignment.CenterHorizontally) {
        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(icon, null, Modifier.size(18.dp), tint = color)
            Text(label, color = color, style = MaterialTheme.typography.labelLarge)
        }
        Box(Modifier.fillMaxWidth().height(3.dp).background(if (selected) color else Color.Transparent))
    }
}
