package io.github.alexknight0.koreansrs.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import io.github.alexknight0.koreansrs.Controller
import io.github.alexknight0.koreansrs.Screen

/** No navigation bar: the home screen (like Anki's deck list) leads to studying, stats and options, and Back returns to it. */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun MalmunRoot(c: Controller) {
    val snack = remember { SnackbarHostState() }
    val toast = c.toast
    LaunchedEffect(toast) {
        if (toast != null) { snack.showSnackbar(toast); c.toast = null }
    }
    BackHandler(enabled = c.screen == Screen.REVIEW || c.screen == Screen.STATS || c.screen == Screen.WORDS || c.screen == Screen.SETTINGS) { c.open(Screen.HOME) }
    BackHandler(enabled = c.screen == Screen.CHANGES) { c.open(Screen.WORDS) }
    Scaffold(
        containerColor = androidx.compose.ui.graphics.Color.Transparent,
        modifier = Modifier.fillMaxSize().imePadding().semantics { testTagsAsResourceId = true },
        snackbarHost = { SnackbarHost(snack) },
    ) { pad ->
        Box(Modifier.padding(pad).fillMaxSize()) {
            when (c.screen) {
                Screen.PAIR -> PairScreen(c)
                Screen.HOME -> HomeScreen(c)
                Screen.REVIEW -> ReviewScreen(c)
                Screen.STATS -> StatsScreen(c)
                Screen.WORDS -> WordsScreen(c)
                Screen.CHANGES -> ChangesScreen(c)
                Screen.SETTINGS -> SettingsScreen(c)
            }
        }
    }
}
