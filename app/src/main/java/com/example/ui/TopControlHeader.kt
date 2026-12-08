package com.example.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.R
import com.example.model.CountryOption
import com.example.model.TabSlotState
import com.example.ui.theme.DeepBlue
import com.example.ui.theme.DeepSpaceBg
import com.example.ui.theme.DeepSpaceCard
import com.example.ui.theme.DeepSpaceCardBorder
import com.example.ui.theme.DeepSpaceSurface
import com.example.ui.theme.ElectricBlue
import com.example.ui.theme.NeonGreen
import com.example.ui.theme.NeonPurple
import com.example.ui.theme.NeonRed
import com.example.ui.theme.SolarOrange
import com.example.ui.theme.SpaceGroteskFont
import com.example.ui.theme.TextMuted
import com.example.ui.theme.TextPrimary
import com.example.ui.theme.TextSecondary

@Composable
fun TopControlHeader(
  password: String,
  country: CountryOption,
  tabStates: List<TabSlotState>,
  controlsExpanded: Boolean,
  showControlsPanel: Boolean,
  onToggleControls: () -> Unit,
  onPasswordChange: (String) -> Unit,
  onCountrySelected: (CountryOption) -> Unit,
  onStartAll: () -> Unit,
  onStopAll: () -> Unit,
  onSelectTabSlot: (Int) -> Unit,
) {
  val anyRunning = tabStates.any { it.isRunning }
  val readyColor by
    animateColorAsState(
      targetValue = if (anyRunning) SolarOrange else NeonGreen,
      label = "ready_glow",
    )

  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .background(
          Brush.verticalGradient(
            colors = listOf(DeepSpaceSurface, DeepSpaceBg),
          )
        )
        .padding(horizontal = 12.dp, vertical = 6.dp)
  ) {
    // Top Brand Header: META AUTO PRO + Glowing READY/RUNNING pill
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Box(
          modifier =
            Modifier
              .size(10.dp)
              .clip(CircleShape)
              .background(
                Brush.linearGradient(listOf(NeonPurple, SolarOrange))
              )
        )
        Spacer(modifier = Modifier.width(8.dp))
        Text(
          text = "META AUTO PRO",
          style =
            TextStyle(
              fontFamily = SpaceGroteskFont,
              fontWeight = FontWeight.Bold,
              fontSize = 18.sp,
              letterSpacing = 1.2.sp,
              brush = Brush.horizontalGradient(listOf(NeonPurple, ElectricBlue, SolarOrange)),
            ),
          modifier = Modifier.testTag("app_brand_title"),
        )
      }

      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        // Glowing READY / RUNNING Badge
        Box(
          modifier =
            Modifier
              .testTag("ready_status_badge")
              .shadow(
                elevation = 10.dp,
                shape = RoundedCornerShape(999.dp),
                ambientColor = readyColor,
                spotColor = readyColor,
              )
              .clip(RoundedCornerShape(999.dp))
              .background(readyColor.copy(alpha = 0.16f))
              .border(1.dp, readyColor.copy(alpha = 0.85f), RoundedCornerShape(999.dp))
              .padding(horizontal = 12.dp, vertical = 4.dp),
          contentAlignment = Alignment.Center,
        ) {
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            Box(
              modifier =
                Modifier
                  .size(7.dp)
                  .clip(CircleShape)
                  .background(readyColor)
            )
            Text(
              text =
                if (anyRunning) stringResource(R.string.running_badge)
                else stringResource(R.string.ready_badge),
              style = MaterialTheme.typography.labelMedium,
              color = readyColor,
              fontWeight = FontWeight.Bold,
            )
          }
        }

        if (showControlsPanel) {
          IconButton(
            onClick = onToggleControls,
            modifier = Modifier.size(48.dp).testTag("toggle_controls_button"),
          ) {
            Icon(
              imageVector = if (controlsExpanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
              contentDescription = "Toggle control panel",
              tint = TextSecondary,
            )
          }
        }
      }
    }

    if (showControlsPanel) {
      AnimatedVisibility(
        visible = controlsExpanded,
        enter = expandVertically(),
        exit = shrinkVertically(),
      ) {
        ControlPanelCard(
          password = password,
          country = country,
          tabStates = tabStates,
          anyRunning = anyRunning,
          onPasswordChange = onPasswordChange,
          onCountrySelected = onCountrySelected,
          onStartAll = onStartAll,
          onStopAll = onStopAll,
          onSelectTabSlot = onSelectTabSlot,
        )
      }
    }
  }
}

@Composable
private fun ControlPanelCard(
  password: String,
  country: CountryOption,
  tabStates: List<TabSlotState>,
  anyRunning: Boolean,
  onPasswordChange: (String) -> Unit,
  onCountrySelected: (CountryOption) -> Unit,
  onStartAll: () -> Unit,
  onStopAll: () -> Unit,
  onSelectTabSlot: (Int) -> Unit,
) {
  var passwordVisible by remember { mutableStateOf(false) }

  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(top = 4.dp)
        .clip(RoundedCornerShape(14.dp))
        .background(DeepSpaceCard)
        .border(
          width = 1.dp,
          brush =
            Brush.linearGradient(
              listOf(NeonPurple.copy(alpha = 0.55f), DeepBlue.copy(alpha = 0.7f), SolarOrange.copy(alpha = 0.45f))
            ),
          shape = RoundedCornerShape(14.dp),
        )
        .padding(10.dp),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    // Account Password Input
    OutlinedTextField(
      value = password,
      onValueChange = onPasswordChange,
      singleLine = true,
      label = {
        Text(
          text = stringResource(R.string.account_password_label),
          style = MaterialTheme.typography.bodySmall,
        )
      },
      placeholder = {
        Text(
          text = stringResource(R.string.account_password_hint),
          style = MaterialTheme.typography.bodySmall,
          color = TextMuted,
        )
      },
      leadingIcon = {
        Icon(
          imageVector = Icons.Default.Key,
          contentDescription = null,
          tint = NeonPurple,
          modifier = Modifier.size(18.dp),
        )
      },
      trailingIcon = {
        IconButton(
          onClick = { passwordVisible = !passwordVisible },
          modifier = Modifier.size(48.dp).testTag("password_visibility_button"),
        ) {
          Icon(
            imageVector = if (passwordVisible) Icons.Default.VisibilityOff else Icons.Default.Visibility,
            contentDescription = stringResource(R.string.cd_toggle_password),
            tint = TextSecondary,
            modifier = Modifier.size(18.dp),
          )
        }
      },
      visualTransformation = if (passwordVisible) VisualTransformation.None else PasswordVisualTransformation(),
      keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
      textStyle = MaterialTheme.typography.bodyMedium.copy(color = TextPrimary),
      colors =
        OutlinedTextFieldDefaults.colors(
          focusedBorderColor = NeonPurple,
          unfocusedBorderColor = DeepSpaceCardBorder,
          focusedContainerColor = DeepSpaceBg.copy(alpha = 0.65f),
          unfocusedContainerColor = DeepSpaceBg.copy(alpha = 0.65f),
          focusedLabelColor = NeonPurple,
          unfocusedLabelColor = TextSecondary,
        ),
      shape = RoundedCornerShape(10.dp),
      modifier = Modifier.fillMaxWidth().testTag("account_password_input"),
    )

    // 4 Tab Status Badges (T1, T2, T3, T4)
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      tabStates.forEach { slot ->
        val dotColor =
          when {
            slot.lastError != null -> NeonRed
            slot.isRunning -> SolarOrange
            slot.isWorkerReady -> NeonGreen
            else -> TextMuted
          }
        Box(
          modifier =
            Modifier
              .weight(1f)
              .heightIn(min = 38.dp)
              .clip(RoundedCornerShape(8.dp))
              .background(DeepSpaceBg.copy(alpha = 0.7f))
              .border(
                1.dp,
                if (slot.isRunning) SolarOrange.copy(alpha = 0.75f) else DeepSpaceCardBorder,
                RoundedCornerShape(8.dp),
              )
              .clickable { onSelectTabSlot(slot.tabIndex) }
              .padding(horizontal = 6.dp, vertical = 4.dp)
              .testTag("status_badge_t${slot.tabIndex + 1}"),
          contentAlignment = Alignment.Center,
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
              Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(dotColor))
              Text(
                text = slot.label,
                style = MaterialTheme.typography.labelMedium,
                color = TextPrimary,
                fontWeight = FontWeight.Bold,
              )
            }
            Text(
              text = if (slot.completedCount > 0) "${slot.currentStep} (${slot.completedCount})" else slot.currentStep,
              style = MaterialTheme.typography.labelSmall,
              color = if (slot.isRunning) SolarOrange else TextSecondary,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
          }
        }
      }
    }

    // Country Selector (US +1, BD +880, CA +1, JP +81)
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      CountryOption.entries.forEach { option ->
        val selected = option == country
        Box(
          modifier =
            Modifier
              .weight(1f)
              .heightIn(min = 40.dp)
              .clip(RoundedCornerShape(8.dp))
              .background(
                if (selected) {
                  Brush.horizontalGradient(listOf(NeonPurple.copy(alpha = 0.35f), ElectricBlue.copy(alpha = 0.35f)))
                } else {
                  Brush.horizontalGradient(listOf(DeepSpaceBg, DeepSpaceBg))
                }
              )
              .border(
                width = 1.dp,
                color = if (selected) NeonPurple else DeepSpaceCardBorder,
                shape = RoundedCornerShape(8.dp),
              )
              .clickable { onCountrySelected(option) }
              .padding(horizontal = 4.dp, vertical = 6.dp)
              .testTag("country_${option.code.lowercase()}"),
          contentAlignment = Alignment.Center,
        ) {
          Text(
            text = option.label,
            style = MaterialTheme.typography.labelMedium,
            color = if (selected) TextPrimary else TextSecondary,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
          )
        }
      }
    }

    // Large Gradient Start / Stop Automation Button
    Button(
      onClick = if (anyRunning) onStopAll else onStartAll,
      colors = ButtonDefaults.buttonColors(containerColor = Color.Transparent),
      contentPadding = PaddingValues(0.dp),
      shape = RoundedCornerShape(12.dp),
      modifier =
        Modifier
          .fillMaxWidth()
          .height(48.dp)
          .shadow(
            elevation = 10.dp,
            shape = RoundedCornerShape(12.dp),
            ambientColor = if (anyRunning) NeonRed else NeonPurple,
            spotColor = if (anyRunning) SolarOrange else SolarOrange,
          )
          .background(
            brush =
              if (anyRunning) {
                Brush.horizontalGradient(listOf(NeonRed, SolarOrange))
              } else {
                Brush.horizontalGradient(listOf(NeonPurple, ElectricBlue, SolarOrange))
              },
            shape = RoundedCornerShape(12.dp),
          )
          .testTag("start_automation_button"),
    ) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
      ) {
        Icon(
          imageVector = if (anyRunning) Icons.Default.Stop else Icons.Default.PlayArrow,
          contentDescription = null,
          tint = TextPrimary,
          modifier = Modifier.size(20.dp),
        )
        Spacer(modifier = Modifier.width(6.dp))
        Text(
          text =
            if (anyRunning) stringResource(R.string.stop_automation)
            else stringResource(R.string.start_automation),
          style = MaterialTheme.typography.titleMedium,
          color = TextPrimary,
          fontWeight = FontWeight.Bold,
        )
      }
    }
  }
}
