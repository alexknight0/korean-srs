package io.github.alexknight0.koreansrs.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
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
    val imeUp = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    BackHandler(enabled = c.screen == Screen.STATS || c.screen == Screen.SETTINGS) { c.open(Screen.REVIEW) }
    Scaffold(
        modifier = Modifier.fillMaxSize().imePadding().semantics { testTagsAsResourceId = true },
        snackbarHost = { SnackbarHost(snack) },
        bottomBar = {
            if (c.screen != Screen.PAIR && !imeUp) NavigationBar {
                NavigationBarItem(c.screen == Screen.REVIEW, { c.open(Screen.REVIEW) }, { Icon(Icons.Filled.School, null) }, label = { Text("Review") })
                NavigationBarItem(c.screen == Screen.STATS, { c.open(Screen.STATS) }, { Icon(Icons.Filled.BarChart, null) }, label = { Text("Stats") })
                NavigationBarItem(c.screen == Screen.SETTINGS, { c.open(Screen.SETTINGS) }, { Icon(Icons.Filled.Settings, null) }, label = { Text("Settings") })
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
