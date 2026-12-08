package com.example.ui

import android.graphics.BitmapFactory
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AddCircleOutline
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Extension
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.example.R
import com.example.model.InstalledExtension
import com.example.ui.theme.DeepSpaceBg
import com.example.ui.theme.DeepSpaceCard
import com.example.ui.theme.DeepSpaceCardBorder
import com.example.ui.theme.DeepSpaceSurface
import com.example.ui.theme.ElectricBlue
import com.example.ui.theme.NeonCyan
import com.example.ui.theme.NeonGreen
import com.example.ui.theme.NeonPurple
import com.example.ui.theme.NeonRed
import com.example.ui.theme.TextMuted
import com.example.ui.theme.TextPrimary
import com.example.ui.theme.TextSecondary
import java.io.File
import java.util.Locale

@Composable
fun ExtensionsScreen(
  extensions: List<InstalledExtension>,
  selectedPopupExtension: InstalledExtension?,
  onInstallExtensionUri: (android.net.Uri) -> Unit,
  onToggleExtension: (String) -> Unit,
  onRemoveExtension: (String) -> Unit,
  onOpenPopup: (InstalledExtension) -> Unit,
  onClosePopup: () -> Unit,
  createPopupWebView: (InstalledExtension) -> WebView,
  listExtensionFiles: (InstalledExtension) -> List<Pair<String, Long>> = { emptyList() },
  onBackToBrowser: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var selectedFilesExtension by remember { mutableStateOf<InstalledExtension?>(null) }

  BackHandler(enabled = selectedPopupExtension == null && selectedFilesExtension == null) {
    onBackToBrowser()
  }

  val filePickerLauncher =
    rememberLauncherForActivityResult(
      contract = ActivityResultContracts.OpenDocument()
    ) { uri ->
      if (uri != null) {
        onInstallExtensionUri(uri)
      }
    }

  val activeCount = extensions.count { it.enabled }

  Column(
    modifier =
      modifier
        .fillMaxSize()
        .background(DeepSpaceBg)
        .padding(horizontal = 14.dp, vertical = 10.dp),
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    // Top Header: Browser Extensions + Active Status Pill
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
        Text(
          text = "Browser Extensions",
          style = MaterialTheme.typography.titleLarge,
          fontWeight = FontWeight.SemiBold,
          color = TextPrimary,
        )
        Text(
          text = "Lemur-style MV3/MV2 runtime active across all 4 WebView tabs",
          style = MaterialTheme.typography.bodySmall,
          color = TextSecondary,
        )
      }

      Box(
        modifier =
          Modifier
            .clip(RoundedCornerShape(50))
            .background(NeonGreen.copy(alpha = 0.14f))
            .border(1.dp, NeonGreen.copy(alpha = 0.45f), RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 5.dp)
            .testTag("extensions_active_badge"),
      ) {
        Text(
          text = "$activeCount Active • 4 Tabs",
          style = MaterialTheme.typography.labelSmall,
          color = NeonGreen,
          fontWeight = FontWeight.SemiBold,
        )
      }
    }

    // Full-width Emerald Add Extension Button
    Button(
      onClick = {
        filePickerLauncher.launch(
          arrayOf(
            "application/zip",
            "application/x-zip-compressed",
            "application/x-chrome-extension",
            "application/octet-stream",
            "*/*",
          )
        )
      },
      colors = ButtonDefaults.buttonColors(containerColor = NeonGreen),
      contentPadding = PaddingValues(horizontal = 16.dp),
      shape = RoundedCornerShape(14.dp),
      modifier =
        Modifier
          .fillMaxWidth()
          .height(50.dp)
          .testTag("add_extension_button"),
    ) {
      Icon(
        imageVector = Icons.Default.AddCircleOutline,
        contentDescription = null,
        tint = Color(0xFF04261B),
        modifier = Modifier.size(20.dp),
      )
      Spacer(modifier = Modifier.width(8.dp))
      Text(
        text = stringResource(R.string.add_extension_btn),
        style = MaterialTheme.typography.titleSmall,
        color = Color(0xFF04261B),
        fontWeight = FontWeight.Bold,
      )
    }

    if (extensions.isEmpty()) {
      Box(
        modifier =
          Modifier
            .fillMaxSize()
            .clip(RoundedCornerShape(16.dp))
            .background(DeepSpaceCard)
            .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(16.dp))
            .padding(24.dp),
        contentAlignment = Alignment.Center,
      ) {
        Column(
          horizontalAlignment = Alignment.CenterHorizontally,
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          Icon(
            imageVector = Icons.Default.Extension,
            contentDescription = null,
            tint = TextMuted,
            modifier = Modifier.size(40.dp),
          )
          Text(
            text = "No User Extensions Installed",
            style = MaterialTheme.typography.titleMedium,
            color = TextPrimary,
          )
          Text(
            text = "Tap \"Add Extension (.zip / .crx)\" above to load your Captcha Solver extension. It auto-syncs into all 4 tabs and reCAPTCHA iframes.",
            style = MaterialTheme.typography.bodySmall,
            color = TextSecondary,
          )
        }
      }
    } else {
      LazyColumn(
        modifier = Modifier.fillMaxSize().testTag("extensions_list"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
      ) {
        items(extensions, key = { it.id }) { ext ->
          ExtensionItemCard(
            ext = ext,
            onToggle = { onToggleExtension(ext.id) },
            onOpenSettings = { onOpenPopup(ext) },
            onOpenFiles = { selectedFilesExtension = ext },
            onRemove = {
              if (selectedFilesExtension?.id == ext.id) selectedFilesExtension = null
              onRemoveExtension(ext.id)
            },
          )
        }
      }
    }
  }

  if (selectedPopupExtension != null) {
    ExtensionPopupDialog(
      ext = selectedPopupExtension,
      createPopupWebView = createPopupWebView,
      onDismiss = onClosePopup,
    )
  }

  if (selectedFilesExtension != null) {
    ExtensionFilesDialog(
      ext = selectedFilesExtension!!,
      files = remember(selectedFilesExtension?.id) { listExtensionFiles(selectedFilesExtension!!) },
      onDismiss = { selectedFilesExtension = null },
    )
  }
}

@Composable
private fun ExtensionItemCard(
  ext: InstalledExtension,
  onToggle: () -> Unit,
  onOpenSettings: () -> Unit,
  onOpenFiles: () -> Unit,
  onRemove: () -> Unit,
) {
  val iconBitmap =
    remember(ext.id, ext.iconPath) {
      ext.iconPath?.let { rel ->
        runCatching {
          val file = File(ext.directoryPath, rel.trimStart('/'))
          if (file.exists() && file.isFile) {
            BitmapFactory.decodeFile(file.absolutePath)?.asImageBitmap()
          } else {
            null
          }
        }.getOrNull()
      }
    }

  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(16.dp))
        .background(DeepSpaceCard)
        .border(
          1.dp,
          if (ext.enabled) NeonGreen.copy(alpha = 0.45f) else DeepSpaceCardBorder,
          RoundedCornerShape(16.dp),
        )
        .padding(14.dp)
        .testTag("extension_card_${ext.id}"),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    // Top Row: Icon + Title/Version/Desc + Toggle Switch
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Box(
        modifier =
          Modifier
            .size(48.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(DeepSpaceSurface)
            .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(12.dp)),
        contentAlignment = Alignment.Center,
      ) {
        if (iconBitmap != null) {
          Image(
            bitmap = iconBitmap,
            contentDescription = "${ext.name} icon",
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
          )
        } else {
          Icon(
            imageVector = Icons.Default.Extension,
            contentDescription = null,
            tint = NeonPurple,
            modifier = Modifier.size(26.dp),
          )
        }
      }

      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          Text(
            text = ext.name,
            style = MaterialTheme.typography.titleMedium,
            color = TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          Box(
            modifier =
              Modifier
                .clip(RoundedCornerShape(6.dp))
                .background(NeonCyan.copy(alpha = 0.16f))
                .padding(horizontal = 6.dp, vertical = 2.dp),
          ) {
            Text(
              text = "v${ext.version}",
              style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
              color = NeonCyan,
              fontWeight = FontWeight.Medium,
            )
          }
        }
        if (ext.description.isNotBlank()) {
          Text(
            text = ext.description,
            style = MaterialTheme.typography.bodySmall,
            color = TextSecondary,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }

      Switch(
        checked = ext.enabled,
        onCheckedChange = { onToggle() },
        colors =
          SwitchDefaults.colors(
            checkedThumbColor = Color(0xFF06291D),
            checkedTrackColor = NeonGreen,
            uncheckedThumbColor = TextSecondary,
            uncheckedTrackColor = DeepSpaceBg,
          ),
        modifier = Modifier.testTag("extension_toggle_${ext.id}"),
      )
    }

    // Middle Metadata Chips Row
    Row(
      modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(
        modifier =
          Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(
              if (ext.enabled) NeonGreen.copy(alpha = 0.14f) else DeepSpaceSurface
            )
            .border(
              1.dp,
              if (ext.enabled) NeonGreen.copy(alpha = 0.35f) else DeepSpaceCardBorder,
              RoundedCornerShape(8.dp),
            )
            .padding(horizontal = 8.dp, vertical = 4.dp),
      ) {
        Text(
          text = if (ext.enabled) "4 Tabs Active" else "Paused",
          style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
          color = if (ext.enabled) NeonGreen else TextMuted,
          fontWeight = FontWeight.SemiBold,
        )
      }

      MetadataChip(text = "${ext.contentScripts.size} Script Rule(s)")
      if (ext.fileCount > 0) {
        MetadataChip(text = "${ext.fileCount} Files • ${formatBytes(ext.totalSizeBytes)}")
      }
    }

    // Bottom Actions Row: [Settings] [Files] [Delete]
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Button(
        onClick = onOpenSettings,
        colors =
          ButtonDefaults.buttonColors(
            containerColor = ElectricBlue.copy(alpha = 0.22f),
            contentColor = Color(0xFF93C5FD),
          ),
        shape = RoundedCornerShape(10.dp),
        contentPadding = PaddingValues(horizontal = 12.dp),
        modifier =
          Modifier
            .weight(1f)
            .height(48.dp)
            .testTag("extension_settings_${ext.id}"),
      ) {
        Icon(
          imageVector = Icons.Default.Tune,
          contentDescription = null,
          modifier = Modifier.size(18.dp),
        )
        Spacer(modifier = Modifier.width(6.dp))
        Text("Settings", style = MaterialTheme.typography.labelLarge)
      }

      OutlinedButton(
        onClick = onOpenFiles,
        shape = RoundedCornerShape(10.dp),
        contentPadding = PaddingValues(horizontal = 12.dp),
        modifier =
          Modifier
            .weight(1f)
            .height(48.dp)
            .testTag("extension_files_${ext.id}"),
      ) {
        Icon(
          imageVector = Icons.Default.FolderOpen,
          contentDescription = null,
          tint = NeonPurple,
          modifier = Modifier.size(18.dp),
        )
        Spacer(modifier = Modifier.width(6.dp))
        Text("Files", color = Color(0xFFC4B5FD), style = MaterialTheme.typography.labelLarge)
      }

      IconButton(
        onClick = onRemove,
        modifier = Modifier.size(48.dp).testTag("extension_delete_${ext.id}"),
      ) {
        Icon(
          imageVector = Icons.Default.DeleteOutline,
          contentDescription = stringResource(R.string.cd_delete_extension),
          tint = NeonRed,
          modifier = Modifier.size(22.dp),
        )
      }
    }
  }
}

@Composable
private fun MetadataChip(text: String) {
  Box(
    modifier =
      Modifier
        .clip(RoundedCornerShape(8.dp))
        .background(DeepSpaceSurface)
        .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(8.dp))
        .padding(horizontal = 8.dp, vertical = 4.dp),
  ) {
    Text(
      text = text,
      style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
      color = TextSecondary,
    )
  }
}

@Composable
private fun ExtensionPopupDialog(
  ext: InstalledExtension,
  createPopupWebView: (InstalledExtension) -> WebView,
  onDismiss: () -> Unit,
) {
  val hasPopupPage = !ext.popupPath.isNullOrBlank() || !ext.optionsPath.isNullOrBlank()
  val popupWebView = if (hasPopupPage) remember(ext.id) { createPopupWebView(ext) } else null

  if (popupWebView != null) {
    DisposableEffect(ext.id) {
      onDispose {
        (popupWebView.parent as? ViewGroup)?.removeView(popupWebView)
        runCatching {
          popupWebView.stopLoading()
          popupWebView.destroy()
        }
      }
    }
  }

  Dialog(
    onDismissRequest = onDismiss,
    properties = DialogProperties(usePlatformDefaultWidth = false),
  ) {
    Column(
      modifier =
        Modifier
          .fillMaxWidth(0.92f)
          .heightIn(min = 380.dp, max = 560.dp)
          .clip(RoundedCornerShape(16.dp))
          .background(DeepSpaceSurface)
          .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(16.dp))
    ) {
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .background(DeepSpaceCard)
            .padding(start = 16.dp, end = 6.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Column(modifier = Modifier.weight(1f)) {
          Text(
            text = "${ext.name} • Popup",
            style = MaterialTheme.typography.titleMedium,
            color = TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
          Text(
            text = "Changes sync live to all 4 tabs",
            style = MaterialTheme.typography.labelSmall,
            color = NeonGreen,
          )
        }
        IconButton(
          onClick = onDismiss,
          modifier = Modifier.size(48.dp).testTag("close_extension_popup"),
        ) {
          Icon(Icons.Default.Close, contentDescription = "Close extension popup", tint = TextPrimary)
        }
      }

      if (popupWebView != null) {
        AndroidView(
          factory = {
            popupWebView.also { wv ->
              (wv.parent as? ViewGroup)?.removeView(wv)
            }
          },
          modifier = Modifier.fillMaxWidth().height(480.dp),
        )
      } else {
        Column(
          modifier = Modifier.fillMaxWidth().padding(18.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          Text(
            text = "No popup HTML page declared in manifest.json. Content scripts and background workers remain active across all 4 tabs.",
            style = MaterialTheme.typography.bodySmall,
            color = TextSecondary,
          )
          Text(
            text = "Content script rules: ${ext.contentScripts.size}\nBackground workers: ${ext.backgroundScripts.size}",
            style = MaterialTheme.typography.labelMedium,
            color = TextPrimary,
          )
        }
      }
    }
  }
}

@Composable
private fun ExtensionFilesDialog(
  ext: InstalledExtension,
  files: List<Pair<String, Long>>,
  onDismiss: () -> Unit,
) {
  Dialog(
    onDismissRequest = onDismiss,
    properties = DialogProperties(usePlatformDefaultWidth = false),
  ) {
    Column(
      modifier =
        Modifier
          .fillMaxWidth(0.92f)
          .heightIn(min = 260.dp, max = 520.dp)
          .clip(RoundedCornerShape(16.dp))
          .background(DeepSpaceSurface)
          .border(1.dp, DeepSpaceCardBorder, RoundedCornerShape(16.dp))
    ) {
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .background(DeepSpaceCard)
            .padding(start = 16.dp, end = 6.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Column(modifier = Modifier.weight(1f)) {
          Text(
            text = "${ext.name} • Files",
            style = MaterialTheme.typography.titleMedium,
            color = TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
          Text(
            text = "${files.size} extracted files • ${formatBytes(ext.totalSizeBytes)}",
            style = MaterialTheme.typography.labelSmall,
            color = NeonCyan,
          )
        }
        IconButton(
          onClick = onDismiss,
          modifier = Modifier.size(48.dp).testTag("close_extension_files"),
        ) {
          Icon(Icons.Default.Close, contentDescription = "Close extension files", tint = TextPrimary)
        }
      }

      LazyColumn(
        modifier = Modifier.fillMaxWidth().padding(12.dp).testTag("extension_files_list"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        items(files) { (path, bytes) ->
          Row(
            modifier =
              Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(DeepSpaceCard)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
          ) {
            Row(
              modifier = Modifier.weight(1f).padding(end = 8.dp),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
              Icon(
                imageVector = Icons.Default.Description,
                contentDescription = null,
                tint = TextSecondary,
                modifier = Modifier.size(16.dp),
              )
              Text(
                text = path,
                style = MaterialTheme.typography.bodySmall,
                color = TextPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
            }
            Text(
              text = formatBytes(bytes),
              style = MaterialTheme.typography.labelSmall,
              color = TextMuted,
            )
          }
        }
      }
    }
  }
}

private fun formatBytes(bytes: Long): String {
  if (bytes < 1024L) return "$bytes B"
  val kb = bytes / 1024.0
  if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
  val mb = kb / 1024.0
  return String.format(Locale.US, "%.1f MB", mb)
}
