package com.example.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.example.R
import com.example.model.LogLine
import com.example.model.VaultAccount
import com.example.storage.TotpCodeGenerator
import com.example.ui.theme.DeepSpaceBg
import com.example.ui.theme.DeepSpaceCard
import com.example.ui.theme.DeepSpaceCardBorder
import com.example.ui.theme.ElectricBlue
import com.example.ui.theme.JetBrainsMonoFont
import com.example.ui.theme.NeonCyan
import com.example.ui.theme.NeonGreen
import com.example.ui.theme.NeonPurple
import com.example.ui.theme.NeonRed
import com.example.ui.theme.SolarOrange
import com.example.ui.theme.TextMuted
import com.example.ui.theme.TextPrimary
import com.example.ui.theme.TextSecondary
import kotlinx.coroutines.delay

@Composable
fun VaultLogsScreen(
  accounts: List<VaultAccount>,
  logs: List<LogLine>,
  onExportXlsx: () -> Unit,
  onShareXlsx: () -> Unit,
  onClearVault: () -> Unit,
  onBackToBrowser: () -> Unit,
  modifier: Modifier = Modifier,
) {
  BackHandler { onBackToBrowser() }

  val context = LocalContext.current
  var showVaultTab by remember { mutableStateOf(true) }
  var logFilterSlot by remember { mutableIntStateOf(-1) }
  var confirmClearDialog by remember { mutableStateOf(false) }
  var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

  LaunchedEffect(Unit) {
    while (true) {
      delay(1000L)
      nowMs = System.currentTimeMillis()
    }
  }

  Column(
    modifier =
      modifier
        .fillMaxSize()
        .background(DeepSpaceBg)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    // Sub-switch: Vault vs Live Logs
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      SubSegmentButton(
        label = "Saved Vault (${accounts.size})",
        selected = showVaultTab,
        onClick = { showVaultTab = true },
        modifier = Modifier.weight(1f).testTag("segment_vault"),
      )
      SubSegmentButton(
        label = "Live Logs (${logs.size})",
        selected = !showVaultTab,
        onClick = { showVaultTab = false },
        modifier = Modifier.weight(1f).testTag("segment_logs"),
      )
    }

    if (showVaultTab) {
      // Export + Share + Clear Toolbar
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Button(
          onClick = onExportXlsx,
          enabled = accounts.isNotEmpty(),
          colors = ButtonDefaults.buttonColors(containerColor = Color.Transparent),
          contentPadding = PaddingValues(0.dp),
          shape = RoundedCornerShape(10.dp),
          modifier =
            Modifier
              .weight(1f)
              .height(48.dp)
              .background(
                brush =
                  if (accounts.isNotEmpty()) {
                    Brush.horizontalGradient(listOf(NeonPurple, ElectricBlue))
                  } else {
                    Brush.horizontalGradient(listOf(DeepSpaceCard, DeepSpaceCard))
                  },
                shape = RoundedCornerShape(10.dp),
              )
              .testTag("download_xlsx_button"),
        ) {
          Icon(Icons.Default.Download, contentDescription = null, modifier = Modifier.size(18.dp))
          Spacer(modifier = Modifier.width(6.dp))
          Text(
            text = stringResource(R.string.download_xlsx_btn),
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
          )
        }

        OutlinedButton(
          onClick = onShareXlsx,
          enabled = accounts.isNotEmpty(),
          shape = RoundedCornerShape(10.dp),
          modifier = Modifier.height(48.dp).testTag("share_xlsx_button"),
        ) {
          Icon(Icons.Default.Share, contentDescription = "Share Excel", modifier = Modifier.size(18.dp))
        }

        OutlinedButton(
          onClick = { confirmClearDialog = true },
          enabled = accounts.isNotEmpty(),
          shape = RoundedCornerShape(10.dp),
          modifier = Modifier.height(48.dp).testTag("clear_vault_button"),
        ) {
          Icon(
            Icons.Default.DeleteOutline,
            contentDescription = stringResource(R.string.clear_vault_btn),
            tint = if (accounts.isNotEmpty()) NeonRed else TextMuted,
            modifier = Modifier.size(18.dp),
          )
        }
      }

      if (accounts.isEmpty()) {
        Box(
          modifier =
            Modifier
              .fillMaxSize()
              .clip(RoundedCornerShape(14.dp))
              .background(DeepSpaceCard)
              .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(14.dp))
              .padding(24.dp),
          contentAlignment = Alignment.Center,
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
              text = "No Saved Accounts Yet",
              style = MaterialTheme.typography.titleMedium,
              color = TextPrimary,
            )
            Text(
              text = "Completed Meta accounts automatically save credentials, 2FA TOTP secrets, and meta_vault.xlsx here.",
              style = MaterialTheme.typography.bodySmall,
              color = TextSecondary,
            )
          }
        }
      } else {
        LazyColumn(
          modifier = Modifier.fillMaxSize().testTag("vault_accounts_list"),
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          items(accounts.reversed(), key = { "${it.phone}_${it.twoFaKey}_${it.createdAt}" }) { acc ->
            VaultAccountCard(
              account = acc,
              nowMs = nowMs,
              onCopy = { label, value ->
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText(label, value))
              },
            )
          }
        }
      }
    } else {
      // Live Logs Filter Row
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        val filters = listOf(-1 to "All", 0 to "T1", 1 to "T2", 2 to "T3", 3 to "T4")
        filters.forEach { (slot, label) ->
          val active = logFilterSlot == slot
          Box(
            modifier =
              Modifier
                .weight(1f)
                .heightIn(min = 38.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(if (active) NeonPurple.copy(alpha = 0.25f) else DeepSpaceCard)
                .border(1.dp, if (active) NeonPurple else DeepSpaceCardBorder, RoundedCornerShape(8.dp))
                .clickable { logFilterSlot = slot }
                .padding(vertical = 6.dp)
                .testTag("log_filter_$label"),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = label,
              style = MaterialTheme.typography.labelMedium,
              color = if (active) TextPrimary else TextSecondary,
            )
          }
        }
      }

      val filteredLogs =
        remember(logs, logFilterSlot) {
          val base = if (logFilterSlot < 0) logs else logs.filter { it.tabIndex == logFilterSlot }
          base.asReversed()
        }

      if (filteredLogs.isEmpty()) {
        Box(
          modifier =
            Modifier
              .fillMaxSize()
              .clip(RoundedCornerShape(14.dp))
              .background(DeepSpaceCard)
              .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(14.dp)),
          contentAlignment = Alignment.Center,
        ) {
          Text(
            text = "No logs recorded yet",
            style = MaterialTheme.typography.bodyMedium,
            color = TextMuted,
          )
        }
      } else {
        LazyColumn(
          modifier =
            Modifier
              .fillMaxSize()
              .clip(RoundedCornerShape(12.dp))
              .background(DeepSpaceCard)
              .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(12.dp))
              .padding(8.dp)
              .testTag("live_logs_list"),
          verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
          items(filteredLogs, key = { it.id }) { line ->
            Row(
              modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
              horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
              Text(
                text = "[${line.timestamp}] T${line.tabIndex + 1}",
                style = MaterialTheme.typography.labelSmall,
                color = SolarOrange,
              )
              Text(
                text = line.message,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = JetBrainsMonoFont),
                color = TextPrimary,
              )
            }
          }
        }
      }
    }
  }

  if (confirmClearDialog) {
    AlertDialog(
      onDismissRequest = { confirmClearDialog = false },
      containerColor = DeepSpaceCard,
      title = { Text("Clear Saved Vault?", color = TextPrimary) },
      text = { Text("This deletes all saved Meta account credentials from local storage.", color = TextSecondary) },
      confirmButton = {
        TextButton(
          onClick = {
            confirmClearDialog = false
            onClearVault()
          }
        ) {
          Text("Clear", color = NeonRed)
        }
      },
      dismissButton = {
        TextButton(onClick = { confirmClearDialog = false }) {
          Text("Cancel", color = TextSecondary)
        }
      },
    )
  }
}

@Composable
private fun VaultAccountCard(
  account: VaultAccount,
  nowMs: Long,
  onCopy: (String, String) -> Unit,
) {
  val code = TotpCodeGenerator.generateCode(account.twoFaKey, nowMs)
  val secsLeft = TotpCodeGenerator.secondsRemaining(nowMs)

  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(12.dp))
        .background(DeepSpaceCard)
        .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(12.dp))
        .padding(12.dp),
    verticalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Column(modifier = Modifier.weight(1f)) {
        Text(
          text = account.phone.ifBlank { "No phone" },
          style = MaterialTheme.typography.titleMedium,
          color = TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        Text(
          text = "${account.country} • ${account.username.ifBlank { account.email }}",
          style = MaterialTheme.typography.bodySmall,
          color = TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }

      // Live TOTP Badge
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier =
          Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(NeonCyan.copy(alpha = 0.14f))
            .border(1.dp, NeonCyan.copy(alpha = 0.6f), RoundedCornerShape(8.dp))
            .clickable { onCopy("TOTP", code) }
            .padding(horizontal = 10.dp, vertical = 6.dp),
      ) {
        Text(
          text = "$code (${secsLeft}s)",
          style = MaterialTheme.typography.labelMedium,
          color = NeonCyan,
          fontWeight = FontWeight.Bold,
        )
      }
    }

    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Text(
        text = "2FA: ${account.twoFaKey}",
        style = MaterialTheme.typography.labelSmall,
        color = NeonGreen,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f),
      )
      IconButton(
        onClick = { onCopy("2FA Key", account.twoFaKey) },
        modifier = Modifier.size(48.dp),
      ) {
        Icon(
          Icons.Default.ContentCopy,
          contentDescription = "Copy 2FA key",
          tint = TextSecondary,
          modifier = Modifier.size(16.dp),
        )
      }
    }
  }
}

@Composable
private fun SubSegmentButton(
  label: String,
  selected: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Box(
    modifier =
      modifier
        .heightIn(min = 44.dp)
        .clip(RoundedCornerShape(10.dp))
        .background(
          if (selected) {
            Brush.horizontalGradient(listOf(NeonPurple.copy(alpha = 0.35f), ElectricBlue.copy(alpha = 0.3f)))
          } else {
            Brush.horizontalGradient(listOf(DeepSpaceCard, DeepSpaceCard))
          }
        )
        .border(1.dp, if (selected) NeonPurple else DeepSpaceCardBorder, RoundedCornerShape(10.dp))
        .clickable(onClick = onClick)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = label,
      style = MaterialTheme.typography.titleSmall,
      color = if (selected) TextPrimary else TextSecondary,
    )
  }
}
