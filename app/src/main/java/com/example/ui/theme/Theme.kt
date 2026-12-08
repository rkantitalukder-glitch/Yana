package com.example.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable

private val DeepSpaceColorScheme =
  darkColorScheme(
    primary = NeonPurple,
    onPrimary = TextPrimary,
    primaryContainer = DeepBlue,
    onPrimaryContainer = TextPrimary,
    secondary = SolarOrange,
    onSecondary = TextPrimary,
    tertiary = ElectricBlue,
    onTertiary = TextPrimary,
    background = DeepSpaceBg,
    onBackground = TextPrimary,
    surface = DeepSpaceSurface,
    onSurface = TextPrimary,
    surfaceVariant = DeepSpaceCard,
    onSurfaceVariant = TextSecondary,
    outline = DeepSpaceCardBorder,
    error = NeonRed,
    onError = TextPrimary,
  )

@Composable
fun MetaAutoProTheme(content: @Composable () -> Unit) {
  MaterialTheme(
    colorScheme = DeepSpaceColorScheme,
    typography = Typography,
    content = content,
  )
}
