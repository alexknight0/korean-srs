package io.github.alexknight0.koreansrs.ui

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext

private val Green = Color(0xFF2E5E4E)
private val LightScheme = lightColorScheme(primary = Green, onPrimary = Color.White, background = Color(0xFFFFFBFE), surface = Color(0xFFFFFBFE))
private val DarkScheme = darkColorScheme(primary = Color(0xFF8FD0B8), onPrimary = Color(0xFF00382A), background = Color(0xFF141218), surface = Color(0xFF141218))

/** Material 3 with the phone's dynamic colours (Android 12+), falling back to a green scheme; follows the system dark mode. */
@Composable
fun MalmunTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val ctx = LocalContext.current
    val scheme = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> if (dark) dynamicDarkColorScheme(ctx) else dynamicLightColorScheme(ctx)
        dark -> DarkScheme
        else -> LightScheme
    }
    MaterialTheme(colorScheme = scheme, content = content)
}

/** Diff colours that stay readable on both themes. */
object DiffColors {
    val wrong = Color(0xFFD94B4B)
    val missing = Color(0xFF2E9E6B)
    /** Whole answer right: text and tint. */
    val correct = Color(0xFF2E9E6B)
}

/** Word state colours for the answer sentence (same hues as the website); [dark] picks the variant readable on the theme. */
object WordColors {
    fun unknown(dark: Boolean) = if (dark) Color(0xFFFFD65C) else Color(0xFF9A6B00)
    fun learning(dark: Boolean) = if (dark) Color(0xFF7EE2B8) else Color(0xFF0B7A55)
}
