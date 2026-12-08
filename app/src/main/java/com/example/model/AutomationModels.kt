package com.example.model

enum class CountryOption(val code: String, val label: String, val dialCode: String) {
  US("US", "US +1", "+1"),
  BD("BD", "BD +880", "+880"),
  CA("CA", "CA +1", "+1"),
  JP("JP", "JP +81", "+81");

  companion object {
    fun fromCode(code: String?): CountryOption {
      val upper = code?.trim()?.uppercase().orEmpty()
      return entries.firstOrNull { it.code == upper } ?: US
    }
  }
}

enum class MainNavTab {
  BROWSER,
  VAULT,
  EXTENSIONS,
}

data class LogLine(
  val id: Long,
  val tabIndex: Int,
  val timestamp: String,
  val message: String,
)

data class TabSlotState(
  val tabIndex: Int,
  val label: String = "T${tabIndex + 1}",
  val isRunning: Boolean = false,
  val isWorkerReady: Boolean = false,
  val currentStep: String = "idle",
  val completedCount: Int = 0,
  val currentUrl: String = "",
  val pageProgress: Int = 100,
  val isLoading: Boolean = false,
  val lastError: String? = null,
)

data class VaultAccount(
  val phone: String,
  val password: String,
  val twoFaKey: String,
  val initialGmail: String,
  val email: String,
  val username: String,
  val country: String,
  val createdAt: String,
)

data class ContentScriptRule(
  val matches: List<String>,
  val excludeMatches: List<String>,
  val jsFiles: List<String>,
  val cssFiles: List<String>,
  val runAt: String,
  val allFrames: Boolean,
)

data class DnrQueryRedirectRule(
  val regexFilter: String,
  val resourceTypes: List<String> = emptyList(),
  val queryParams: Map<String, String> = emptyMap(),
)

data class InstalledExtension(
  val id: String,
  val name: String,
  val version: String,
  val description: String,
  val enabled: Boolean,
  val directoryPath: String,
  val popupPath: String?,
  val backgroundScripts: List<String>,
  val contentScripts: List<ContentScriptRule>,
  val iconPath: String? = null,
  val optionsPath: String? = null,
  val fileCount: Int = 0,
  val totalSizeBytes: Long = 0L,
  val backgroundModule: Boolean = false,
  val backgroundPage: String? = null,
  val dnrRedirectRules: List<DnrQueryRedirectRule> = emptyList(),
)

