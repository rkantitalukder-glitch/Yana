package com.example.engine

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.webkit.WebView
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.example.model.CountryOption
import com.example.model.InstalledExtension
import com.example.model.LogLine
import com.example.model.MainNavTab
import com.example.model.TabSlotState
import com.example.model.VaultAccount
import com.example.storage.ExtensionRepository
import com.example.storage.VaultRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

class AutomationViewModel(application: Application) : AndroidViewModel(application) {

  val vaultRepo = VaultRepository(application)
  val extensionRepo = ExtensionRepository(application)
  val extHelper = ExtensionInjectionHelper(application, extensionRepo)
  val tabBridge = TabRuntimeBridge(application, vaultRepo, extHelper)

  val tabStates: StateFlow<List<TabSlotState>> = tabBridge.tabStates
  val logs: StateFlow<List<LogLine>> = tabBridge.logs
  val vaultAccounts: StateFlow<List<VaultAccount>> = vaultRepo.accounts
  val password: StateFlow<String> = vaultRepo.password
  val country: StateFlow<CountryOption> = vaultRepo.country
  val extensions: StateFlow<List<InstalledExtension>> = extensionRepo.extensions

  private val _activeNavTab = MutableStateFlow(MainNavTab.BROWSER)
  val activeNavTab: StateFlow<MainNavTab> = _activeNavTab.asStateFlow()

  private val _zoomedTabIndex = MutableStateFlow<Int?>(null)
  val zoomedTabIndex: StateFlow<Int?> = _zoomedTabIndex.asStateFlow()

  private val _controlsExpanded = MutableStateFlow(true)
  val controlsExpanded: StateFlow<Boolean> = _controlsExpanded.asStateFlow()

  private val _selectedPopupExtension = MutableStateFlow<InstalledExtension?>(null)
  val selectedPopupExtension: StateFlow<InstalledExtension?> = _selectedPopupExtension.asStateFlow()

  private val _statusBanner = MutableStateFlow<String?>(null)
  val statusBanner: StateFlow<String?> = _statusBanner.asStateFlow()

  private var slotsInitialized = false

  fun ensureSlotsInitialized() {
    if (slotsInitialized) return
    slotsInitialized = true
    tabBridge.initializeAllSlots()
  }

  fun selectNavTab(tab: MainNavTab) {
    _activeNavTab.value = tab
  }

  fun toggleControlsExpanded() {
    _controlsExpanded.value = !_controlsExpanded.value
  }

  fun updatePassword(newPassword: String) {
    vaultRepo.setPassword(newPassword)
  }

  fun selectCountry(option: CountryOption) {
    tabBridge.setCountryOnWorkers(option)
  }

  fun startTab(slotIndex: Int) {
    val pw = password.value.trim()
    if (pw.length < 6) {
      _statusBanner.value = "Enter an Account Password (at least 6 characters)"
      return
    }
    ensureSlotsInitialized()
    tabBridge.startTab(slotIndex, pw, country.value)
  }

  fun stopTab(slotIndex: Int) {
    tabBridge.stopTab(slotIndex)
  }

  fun startAllTabs() {
    val pw = password.value.trim()
    if (pw.length < 6) {
      _statusBanner.value = "Enter an Account Password (at least 6 characters)"
      return
    }
    ensureSlotsInitialized()
    val currentCountry = country.value
    for (slot in 0 until TabRuntimeBridge.TAB_COUNT) {
      tabBridge.startTab(slot, pw, currentCountry)
    }
  }

  fun stopAllTabs() {
    for (slot in 0 until TabRuntimeBridge.TAB_COUNT) {
      tabBridge.stopTab(slot)
    }
  }

  fun wipeTab(slotIndex: Int) {
    ensureSlotsInitialized()
    tabBridge.wipeTab(slotIndex)
  }

  fun refreshTab(slotIndex: Int) {
    tabBridge.refreshTab(slotIndex)
  }

  fun toggleZoom(slotIndex: Int) {
    _zoomedTabIndex.value = if (_zoomedTabIndex.value == slotIndex) null else slotIndex
  }

  fun exitZoom() {
    _zoomedTabIndex.value = null
  }

  fun installExtension(uri: Uri) {
    viewModelScope.launch {
      val res = extensionRepo.installFromUri(uri)
      res.fold(
        onSuccess = { ext ->
          extHelper.syncBackgroundRunners()
          _statusBanner.value = "Installed ${ext.name} v${ext.version}"
        },
        onFailure = { err ->
          _statusBanner.value = err.message ?: "Failed to install extension archive"
        },
      )
    }
  }

  fun toggleExtension(id: String) {
    extensionRepo.toggleExtension(id)
    extHelper.syncBackgroundRunners()
  }

  fun removeExtension(id: String) {
    if (_selectedPopupExtension.value?.id == id) {
      _selectedPopupExtension.value = null
    }
    extensionRepo.removeExtension(id)
    extHelper.syncBackgroundRunners()
  }

  fun openExtensionPopup(ext: InstalledExtension) {
    _selectedPopupExtension.value = ext
  }

  fun closeExtensionPopup() {
    _selectedPopupExtension.value = null
  }

  fun createPopupWebView(ext: InstalledExtension): WebView = extHelper.createPopupWebView(ext)

  fun listExtensionFiles(ext: InstalledExtension): List<Pair<String, Long>> =
    extensionRepo.listExtensionFiles(ext)

  fun exportVaultXlsx() {
    viewModelScope.launch {
      val res = vaultRepo.exportXlsxNow()
      res.fold(
        onSuccess = { path -> _statusBanner.value = "Saved Excel file to $path" },
        onFailure = { err -> _statusBanner.value = err.message ?: "Export failed" },
      )
    }
  }

  fun shareVaultXlsx() {
    viewModelScope.launch {
      val res = vaultRepo.getShareableXlsxUri()
      res.fold(
        onSuccess = { uri ->
          val ctx = getApplication<Application>()
          val shareIntent =
            Intent(Intent.ACTION_SEND).apply {
              type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              putExtra(Intent.EXTRA_STREAM, uri)
              addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
          ctx.startActivity(Intent.createChooser(shareIntent, "Share meta_vault.xlsx").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          })
        },
        onFailure = { err -> _statusBanner.value = err.message ?: "Share failed" },
      )
    }
  }

  fun clearVault() {
    vaultRepo.clearVault()
    _statusBanner.value = "Vault cleared"
  }

  fun dismissBanner() {
    _statusBanner.value = null
  }

  override fun onCleared() {
    super.onCleared()
    tabBridge.destroyAll()
    extHelper.destroyAll()
  }
}
