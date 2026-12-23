package io.github.alexknight0.koreansrs.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The "calm with gradients" palette. Fixed colours (no wallpaper colours) in a light and a dark variant. */
class Palette(
    val dark: Boolean,
    val bg1: Color, val bg2: Color,
    val card: Color, val line: Color, val ink: Color, val sub: Color,
    val a1: Color, val a2: Color, val soft: Color,
    /** An opaque surface for dialogs (the card colour is see-through). */
    val sheet: Color,
    /** Accent for text and links (the slate is too dark for text on the dark theme). */
    val accentText: Color,
    /** Hanja characters in origins (green since 2026-12-23; named gold from the first design). */
    val gold: Color,
    val againBrush: Brush, val againText: Color, val goodBrush: Brush, val goodText: Color,
    val showBrush: Brush, val showText: Color,
) {
    val accent get() = Brush.linearGradient(listOf(a1, a2))
    val background get() = Brush.verticalGradient(listOf(bg1, bg2))
}

private val LightPalette = Palette(
    false, Color(0xFFF7F6F3), Color(0xFFECEFF3), Color(0xD1FFFFFF), Color(0x1F3C465A), Color(0xFF20242B), Color(0xFF686E79),
    Color(0xFF4D6D8F), Color(0xFF3F8A8C), Color(0xFFE8EDF2), Color(0xFFFBFBFA), Color(0xFF3F6A8A), Color(0xFF2F7A5A),
    Brush.linearGradient(listOf(Color(0xFFF7E3DF), Color(0xFFEFD0CA))), Color(0xFF963B34),
    Brush.linearGradient(listOf(Color(0xFFE1F0E5), Color(0xFFCBE5D3))), Color(0xFF2C6B3E),
    Brush.linearGradient(listOf(Color(0xFF2A3038), Color(0xFF1B1F25))), Color(0xFFF2F3F5),
)
private val DarkPalette = Palette(
    true, Color(0xFF171A20), Color(0xFF101216), Color(0x0BFFFFFF), Color(0x14FFFFFF), Color(0xFFEBECEF), Color(0xFF9DA2AD),
    Color(0xFF3B5877), Color(0xFF2F6F70), Color(0x0FFFFFFF), Color(0xFF1E2229), Color(0xFF8FB7CF), Color(0xFF8FD1B2),
    Brush.linearGradient(listOf(Color(0xFF432A29), Color(0xFF331F1F))), Color(0xFFF2B6AF),
    Brush.linearGradient(listOf(Color(0xFF24392B), Color(0xFF1A2B20))), Color(0xFFA9DCB6),
    Brush.linearGradient(listOf(Color(0xFFEEF0F3), Color(0xFFD9DEE4))), Color(0xFF16191E),
)

val LocalPalette = staticCompositionLocalOf { LightPalette }

/** The current palette (inside [MalmunTheme]). */
val Pal: Palette @Composable @ReadOnlyComposable get() = LocalPalette.current

/** A translucent card with a thin border, as in the design. */
fun Modifier.cardLook(p: Palette, shape: Shape = RoundedCornerShape(20.dp)): Modifier =
    this.background(p.card, shape).border(1.dp, p.line, shape)

/** Fixed palette (follows the system dark mode, no dynamic colours) mapped onto Material 3, on the soft gradient background. */
@Composable
fun MalmunTheme(content: @Composable () -> Unit) {
    val p = if (isSystemInDarkTheme()) DarkPalette else LightPalette
    val opaqueCard = if (p.dark) Color(0xFF1C2027) else Color(0xFFFCFCFB)
    val scheme = if (p.dark) darkColorScheme(
        primary = Color(0xFF8FB7CF), onPrimary = Color(0xFF0E1A24), primaryContainer = Color(0xFF27384A), onPrimaryContainer = p.ink,
        secondary = p.a2, onSecondary = Color.White, secondaryContainer = Color(0xFF262B33), onSecondaryContainer = p.ink,
        tertiary = Color(0xFF86D3E0),
        background = p.bg2, onBackground = p.ink, surface = p.bg2, onSurface = p.ink, onSurfaceVariant = p.sub,
        surfaceVariant = Color(0xFF262B33), outline = Color(0x40FFFFFF), outlineVariant = p.line,
        surfaceContainer = opaqueCard, surfaceContainerLow = p.card, surfaceContainerHigh = p.card, surfaceContainerHighest = p.card,
        inverseSurface = Color(0xFFE6E8EC), inverseOnSurface = Color(0xFF16191E), inversePrimary = Color(0xFF3F6A8A),
    ) else lightColorScheme(
        primary = p.a1, onPrimary = Color.White, primaryContainer = Color(0xFFDBE5EE), onPrimaryContainer = p.ink,
        secondary = p.a2, onSecondary = Color.White, secondaryContainer = Color(0xFFE8EDF2), onSecondaryContainer = p.ink,
        tertiary = Color(0xFF3F8A8C),
        background = p.bg2, onBackground = p.ink, surface = p.bg1, onSurface = p.ink, onSurfaceVariant = p.sub,
        surfaceVariant = Color(0xFFE8EDF2), outline = Color(0x663C465A), outlineVariant = p.line,
        surfaceContainer = opaqueCard, surfaceContainerLow = p.card, surfaceContainerHigh = p.card, surfaceContainerHighest = p.card,
        inverseSurface = Color(0xFF2A3038), inverseOnSurface = Color(0xFFF2F3F5), inversePrimary = Color(0xFF9CC3DE),
    )
    CompositionLocalProvider(LocalPalette provides p, androidx.compose.material3.LocalContentColor provides p.ink) {
        MaterialTheme(colorScheme = scheme) {
            Box(Modifier.fillMaxSize().background(p.background)) { content() }
        }
    }
}

/** Diff colours that stay readable on both themes. */
object DiffColors {
    val wrong = Color(0xFFD94B4B)
    val missing = Color(0xFF2E9E6B)
    val answerMissed = Color(0xFFE0A030)
}

/** Word state colours for the answer sentence (same hues as the website); [dark] picks the variant readable on the theme. */
object WordColors {
    fun unknown(dark: Boolean) = if (dark) Color(0xFFFFD65C) else Color(0xFF9A6B00)
    fun learning(dark: Boolean) = if (dark) Color(0xFF7EE2B8) else Color(0xFF0B7A55)
}

/** Colours of the Words page segments (donut slices, legend, chips, row dots); the same hues as the website. */
object SegColors {
    fun of(id: String, dark: Boolean): Color = when (id) {
        "learning" -> CountColors.learning(dark)
        "review" -> CountColors.review(dark)
        "next" -> CountColors.new(dark)
        "creating" -> if (dark) Color(0xFF7FD3DA) else Color(0xFF2A9AA6)
        "waiting" -> if (dark) Color(0xFFE6C670) else Color(0xFFC99A2E)
        "problems" -> if (dark) Color(0xFFD79BC8) else Color(0xFF9A4F8C)
        else -> if (dark) Color(0xFF7B808A) else Color(0xFF8B909A)
    }
}
