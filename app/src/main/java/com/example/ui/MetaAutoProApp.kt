package com.example.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Extension
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.zIndex
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.example.R
import com.example.engine.AutomationViewModel
import com.example.model.MainNavTab
import com.example.ui.theme.DeepSpaceBg
import com.example.ui.theme.DeepSpaceCard
import com.example.ui.theme.DeepSpaceSurface
import com.example.ui.theme.NeonPurple
import com.example.ui.theme.TextPrimary
import com.example.ui.theme.TextSecondary

@Composable
fun MetaAutoProApp(viewModel: AutomationViewModel = viewModel()) {
  val tabStates by viewModel.tabStates.collectAsStateWithLifecycle()
  val logs by viewModel.logs.collectAsStateWithLifecycle()
  val vaultAccounts by viewModel.vaultAccounts.collectAsStateWithLifecycle()
  val password by viewModel.password.collectAsStateWithLifecycle()
  val country by viewModel.country.collectAsStateWithLifecycle()
  val extensions by viewModel.extensions.collectAsStateWithLifecycle()
  val activeNavTab by viewModel.activeNavTab.collectAsStateWithLifecycle()
  val zoomedTabIndex by viewModel.zoomedTabIndex.collectAsStateWithLifecycle()
  val controlsExpanded by viewModel.controlsExpanded.collectAsStateWithLifecycle()
  val selectedPopupExtension by viewModel.selectedPopupExtension.collectAsStateWithLifecycle()
  val statusBanner by viewModel.statusBanner.collectAsStateWithLifecycle()

  val snackbarHostState = remember { SnackbarHostState() }

  // Initialize WebViews cleanly after the first UI frame commits for instant smooth cold launch
  LaunchedEffect(Unit) {
    viewModel.ensureSlotsInitialized()
  }

  LaunchedEffect(statusBanner) {
    val msg = statusBanner
    if (!msg.isNullOrBlank()) {
      snackbarHostState.showSnackbar(msg)
      viewModel.dismissBanner()
    }
  }

  Scaffold(
    containerColor = DeepSpaceBg,
    contentWindowInsets = WindowInsets.navigationBars,
    snackbarHost = {
      SnackbarHost(hostState = snackbarHostState) { data ->
        Snackbar(
          snackbarData = data,
          containerColor = DeepSpaceCard,
          contentColor = TextPrimary,
        )
      }
    },
    bottomBar = {
      NavigationBar(
        containerColor = DeepSpaceSurface,
        contentColor = TextPrimary,
      ) {
        NavigationBarItem(
          selected = activeNavTab == MainNavTab.BROWSER,
          onClick = { viewModel.selectNavTab(MainNavTab.BROWSER) },
          icon = { Icon(Icons.Default.GridView, contentDescription = null) },
          label = { Text(stringResource(R.string.nav_automation), style = MaterialTheme.typography.labelSmall) },
          colors =
            NavigationBarItemDefaults.colors(
              selectedIconColor = NeonPurple,
              selectedTextColor = TextPrimary,
              indicatorColor = NeonPurple.copy(alpha = 0.2f),
              unselectedIconColor = TextSecondary,
              unselectedTextColor = TextSecondary,
            ),
          modifier = Modifier.testTag("nav_browser"),
        )
        NavigationBarItem(
          selected = activeNavTab == MainNavTab.VAULT,
          onClick = { viewModel.selectNavTab(MainNavTab.VAULT) },
          icon = { Icon(Icons.Default.Storage, contentDescription = null) },
          label = {
            Text(
              text =
                if (vaultAccounts.isNotEmpty()) "${stringResource(R.string.nav_vault)} (${vaultAccounts.size})"
                else stringResource(R.string.nav_vault),
              style = MaterialTheme.typography.labelSmall,
            )
          },
          colors =
            NavigationBarItemDefaults.colors(
              selectedIconColor = NeonPurple,
              selectedTextColor = TextPrimary,
              indicatorColor = NeonPurple.copy(alpha = 0.2f),
              unselectedIconColor = TextSecondary,
              unselectedTextColor = TextSecondary,
            ),
          modifier = Modifier.testTag("nav_vault"),
        )
        NavigationBarItem(
          selected = activeNavTab == MainNavTab.EXTENSIONS,
          onClick = { viewModel.selectNavTab(MainNavTab.EXTENSIONS) },
          icon = { Icon(Icons.Default.Extension, contentDescription = null) },
          label = {
            Text(
              text =
                if (extensions.isNotEmpty()) "${stringResource(R.string.nav_extensions)} (${extensions.size})"
                else stringResource(R.string.nav_extensions),
              style = MaterialTheme.typography.labelSmall,
            )
          },
          colors =
            NavigationBarItemDefaults.colors(
              selectedIconColor = NeonPurple,
              selectedTextColor = TextPrimary,
              indicatorColor = NeonPurple.copy(alpha = 0.2f),
              unselectedIconColor = TextSecondary,
              unselectedTextColor = TextSecondary,
            ),
          modifier = Modifier.testTag("nav_extensions"),
        )
      }
    },
  ) { innerPadding ->
    Column(
      modifier =
        Modifier
          .fillMaxSize()
          .background(DeepSpaceBg)
          .windowInsetsPadding(WindowInsets.statusBars)
          .padding(innerPadding)
    ) {
      TopControlHeader(
        password = password,
        country = country,
        tabStates = tabStates,
        controlsExpanded = controlsExpanded,
        showControlsPanel = activeNavTab == MainNavTab.BROWSER && zoomedTabIndex == null,
        onToggleControls = { viewModel.toggleControlsExpanded() },
        onPasswordChange = { viewModel.updatePassword(it) },
        onCountrySelected = { viewModel.selectCountry(it) },
        onStartAll = { viewModel.startAllTabs() },
        onStopAll = { viewModel.stopAllTabs() },
        onSelectTabSlot = { slot ->
          viewModel.selectNavTab(MainNavTab.BROWSER)
          viewModel.toggleZoom(slot)
        },
      )

      Box(modifier = Modifier.fillMaxWidth().weight(1f)) {
        // Always keep WebGridScreen mounted underneath so 4 WebViews never reload or blank
        WebGridScreen(
          tabStates = tabStates,
          zoomedTabIndex = zoomedTabIndex,
          isGridVisible = activeNavTab == MainNavTab.BROWSER,
          tabBridge = viewModel.tabBridge,
          extHelper = viewModel.extHelper,
          onRunTab = { viewModel.startTab(it) },
          onStopTab = { viewModel.stopTab(it) },
          onWipeTab = { viewModel.wipeTab(it) },
          onToggleZoom = { viewModel.toggleZoom(it) },
          onExitZoom = { viewModel.exitZoom() },
          modifier = Modifier.zIndex(if (activeNavTab == MainNavTab.BROWSER) 1f else -1f),
        )

        if (activeNavTab == MainNavTab.VAULT) {
          VaultLogsScreen(
            accounts = vaultAccounts,
            logs = logs,
            onExportXlsx = { viewModel.exportVaultXlsx() },
            onShareXlsx = { viewModel.shareVaultXlsx() },
            onClearVault = { viewModel.clearVault() },
            onBackToBrowser = { viewModel.selectNavTab(MainNavTab.BROWSER) },
            modifier = Modifier.zIndex(2f),
          )
        }

        if (activeNavTab == MainNavTab.EXTENSIONS) {
          ExtensionsScreen(
            extensions = extensions,
            selectedPopupExtension = selectedPopupExtension,
            onInstallExtensionUri = { viewModel.installExtension(it) },
            onToggleExtension = { viewModel.toggleExtension(it) },
            onRemoveExtension = { viewModel.removeExtension(it) },
            onOpenPopup = { viewModel.openExtensionPopup(it) },
            onClosePopup = { viewModel.closeExtensionPopup() },
            createPopupWebView = { viewModel.createPopupWebView(it) },
            listExtensionFiles = { viewModel.listExtensionFiles(it) },
            onBackToBrowser = { viewModel.selectNavTab(MainNavTab.BROWSER) },
            modifier = Modifier.zIndex(2f),
          )
        }
      }
    }
  }
}
