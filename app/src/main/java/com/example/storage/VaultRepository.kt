package com.example.storage

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import androidx.core.content.FileProvider
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.example.model.CountryOption
import com.example.model.VaultAccount
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private val Context.metaAutoDataStore: DataStore<Preferences> by
  preferencesDataStore(name = "meta_auto_pro_prefs")

class VaultRepository(private val context: Context) {

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val lock = Any()

  private val passwordKey = stringPreferencesKey("account_password")
  private val countryKey = stringPreferencesKey("selected_country")

  private val sharedStore = ConcurrentHashMap<String, String>()
  private val slotStores = Array(4) { ConcurrentHashMap<String, String>() }

  private val vaultDir = File(context.filesDir, "vault").apply { mkdirs() }
  private val vaultJsonFile = File(vaultDir, "saved_accounts.json")
  private val xlsxFile = File(vaultDir, "meta_vault.xlsx")

  private val _accounts = MutableStateFlow<List<VaultAccount>>(emptyList())
  val accounts: StateFlow<List<VaultAccount>> = _accounts.asStateFlow()

  private val _password = MutableStateFlow("")
  val password: StateFlow<String> = _password.asStateFlow()

  private val _country = MutableStateFlow(CountryOption.US)
  val country: StateFlow<CountryOption> = _country.asStateFlow()

  init {
    loadInitialSync()
  }

  private fun loadInitialSync() {
    if (vaultJsonFile.exists()) {
      runCatching {
        val raw = vaultJsonFile.readText(Charsets.UTF_8)
        val parsed = parseAccountsJson(raw)
        synchronized(lock) {
          sharedStore["savedAccounts"] = raw
          sharedStore["savedCredentials"] = raw
          _accounts.value = parsed
        }
      }
    }
    scope.launch {
      runCatching {
        val prefs = context.metaAutoDataStore.data.first()
        val pw = prefs[passwordKey].orEmpty()
        val cc = CountryOption.fromCode(prefs[countryKey])
        synchronized(lock) {
          if (pw.isNotEmpty()) {
            sharedStore["accountPassword"] = JSONObject.quote(pw)
            _password.value = pw
          }
          sharedStore["selectedCountry"] = JSONObject.quote(cc.code)
          _country.value = cc
        }
      }
    }
  }

  fun setPassword(newPassword: String) {
    _password.value = newPassword
    synchronized(lock) { sharedStore["accountPassword"] = JSONObject.quote(newPassword) }
    scope.launch { context.metaAutoDataStore.edit { it[passwordKey] = newPassword } }
  }

  fun setCountry(option: CountryOption) {
    _country.value = option
    synchronized(lock) { sharedStore["selectedCountry"] = JSONObject.quote(option.code) }
    scope.launch { context.metaAutoDataStore.edit { it[countryKey] = option.code } }
  }

  fun storageGet(slotIndex: Int, keysJson: String): String {
    val sharedKeys =
      setOf(
        "accountPassword",
        "selectedCountry",
        "savedAccounts",
        "savedCredentials",
        "latestCredentials",
      )
    val result = JSONObject()
    val slotMap = slotStores.getOrNull(slotIndex) ?: return "{}"

    synchronized(lock) {
      val trimmed = keysJson.trim()
      if (trimmed == "null" || trimmed.isEmpty()) {
        for ((k, v) in slotMap) {
          runCatching { result.put(k, parseJsonValue(v)) }
        }
        for ((k, v) in sharedStore) {
          runCatching { result.put(k, parseJsonValue(v)) }
        }
        return result.toString()
      }

      val requestedKeys = mutableListOf<String>()
      if (trimmed.startsWith("[")) {
        val arr = JSONArray(trimmed)
        for (i in 0 until arr.length()) {
          requestedKeys.add(arr.optString(i))
        }
      } else if (trimmed.startsWith("{")) {
        val defaults = JSONObject(trimmed)
        val it = defaults.keys()
        while (it.hasNext()) {
          val k = it.next()
          requestedKeys.add(k)
          result.put(k, defaults.get(k))
        }
      } else {
        requestedKeys.add(trimmed.trim('"'))
      }

      for (key in requestedKeys) {
        if (key.isEmpty()) continue
        val raw = if (key in sharedKeys) sharedStore[key] else slotMap[key]
        if (raw != null) {
          runCatching { result.put(key, parseJsonValue(raw)) }
        }
      }
    }
    return result.toString()
  }

  fun storageSet(slotIndex: Int, objJson: String) {
    val sharedKeys =
      setOf(
        "accountPassword",
        "selectedCountry",
        "savedAccounts",
        "savedCredentials",
        "latestCredentials",
      )
    val slotMap = slotStores.getOrNull(slotIndex) ?: return
    val obj = runCatching { JSONObject(objJson) }.getOrNull() ?: return

    var accountsUpdated: List<VaultAccount>? = null

    synchronized(lock) {
      val keys = obj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        val value = obj.get(key)
        val serialized =
          when (value) {
            is String -> JSONObject.quote(value)
            JSONObject.NULL -> "null"
            else -> value.toString()
          }
        if (key in sharedKeys) {
          if (key == "savedAccounts" && value is JSONArray) {
            val merged = mergeVaultAccounts(value)
            val mergedJson = serializeAccounts(merged)
            sharedStore["savedAccounts"] = mergedJson
            sharedStore["savedCredentials"] = mergedJson
            accountsUpdated = merged
          } else if (key == "savedCredentials" && !obj.has("savedAccounts") && value is JSONArray) {
            val merged = mergeVaultAccounts(value)
            val mergedJson = serializeAccounts(merged)
            sharedStore["savedAccounts"] = mergedJson
            sharedStore["savedCredentials"] = mergedJson
            accountsUpdated = merged
          } else {
            sharedStore[key] = serialized
          }
        } else {
          slotMap[key] = serialized
        }
      }
    }

    accountsUpdated?.let { list ->
      _accounts.value = list
      scope.launch {
        runCatching {
          vaultJsonFile.writeText(serializeAccounts(list), Charsets.UTF_8)
          val xlsxBytes = VaultXlsxGenerator.buildAccountsXlsxBytes(list)
          xlsxFile.writeBytes(xlsxBytes)
        }
      }
    }
  }

  fun storageRemove(slotIndex: Int, keysJson: String) {
    val slotMap = slotStores.getOrNull(slotIndex) ?: return
    val arr = runCatching { JSONArray(keysJson) }.getOrNull() ?: return
    var clearedVault = false
    synchronized(lock) {
      for (i in 0 until arr.length()) {
        val key = arr.optString(i)
        slotMap.remove(key)
        if (key == "savedAccounts" || key == "savedCredentials" || key == "latestCredentials") {
          sharedStore.remove(key)
          clearedVault = true
        }
      }
    }
    if (clearedVault) {
      _accounts.value = emptyList()
      scope.launch {
        runCatching {
          if (vaultJsonFile.exists()) vaultJsonFile.delete()
          if (xlsxFile.exists()) xlsxFile.delete()
        }
      }
    }
  }

  fun clearVault() {
    synchronized(lock) {
      sharedStore.remove("savedAccounts")
      sharedStore.remove("savedCredentials")
      sharedStore.remove("latestCredentials")
    }
    _accounts.value = emptyList()
    scope.launch {
      runCatching {
        if (vaultJsonFile.exists()) vaultJsonFile.delete()
        if (xlsxFile.exists()) xlsxFile.delete()
      }
    }
  }

  fun saveDataUrlDownload(dataUrl: String, filename: String): Int {
    val bytes =
      if (dataUrl.startsWith("data:") && dataUrl.contains("base64,")) {
        val b64 = dataUrl.substringAfter("base64,")
        Base64.decode(b64, Base64.DEFAULT)
      } else {
        VaultXlsxGenerator.buildAccountsXlsxBytes(_accounts.value)
      }
    scope.launch { writeExportBytes(bytes, filename.ifBlank { "meta_vault.xlsx" }) }
    return (System.currentTimeMillis() and 0x7FFFFFFFL).toInt().coerceAtLeast(1)
  }

  suspend fun exportXlsxNow(): Result<String> =
    withContext(Dispatchers.IO) {
      runCatching {
        val list = _accounts.value
        require(list.isNotEmpty()) { "No saved accounts in vault yet" }
        val bytes = VaultXlsxGenerator.buildAccountsXlsxBytes(list)
        writeExportBytes(bytes, "meta_vault.xlsx")
      }
    }

  suspend fun getShareableXlsxUri(): Result<Uri> =
    withContext(Dispatchers.IO) {
      runCatching {
        val list = _accounts.value
        require(list.isNotEmpty()) { "No saved accounts in vault yet" }
        val bytes = VaultXlsxGenerator.buildAccountsXlsxBytes(list)
        xlsxFile.writeBytes(bytes)
        FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", xlsxFile)
      }
    }

  private fun writeExportBytes(bytes: ByteArray, filename: String): String {
    val safeName = filename.substringAfterLast('/').ifBlank { "meta_vault.xlsx" }
    xlsxFile.writeBytes(bytes)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val values =
        ContentValues().apply {
          put(MediaStore.Downloads.DISPLAY_NAME, safeName)
          put(
            MediaStore.Downloads.MIME_TYPE,
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          )
          put(
            MediaStore.Downloads.RELATIVE_PATH,
            "${Environment.DIRECTORY_DOWNLOADS}/MetaAutoPro",
          )
          put(MediaStore.Downloads.IS_PENDING, 1)
        }
      val resolver = context.contentResolver
      val existingUri =
        resolver.query(
          MediaStore.Downloads.EXTERNAL_CONTENT_URI,
          arrayOf(MediaStore.Downloads._ID),
          "${MediaStore.Downloads.DISPLAY_NAME}=?",
          arrayOf(safeName),
          null,
        )?.use { cursor ->
          if (cursor.moveToFirst()) {
            val id = cursor.getLong(0)
            Uri.withAppendedPath(MediaStore.Downloads.EXTERNAL_CONTENT_URI, id.toString())
          } else {
            null
          }
        }
      val uri =
        existingUri
          ?: resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
          ?: return xlsxFile.absolutePath

      resolver.openOutputStream(uri, "wt")?.use { out -> out.write(bytes) }
      val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
      resolver.update(uri, done, null, null)
      return "Downloads/MetaAutoPro/$safeName"
    }

    return xlsxFile.absolutePath
  }

  private fun mergeVaultAccounts(incomingArray: JSONArray): List<VaultAccount> {
    val existing = _accounts.value.toMutableList()
    val byKey = LinkedHashMap<String, VaultAccount>()
    for (item in existing) {
      byKey["${item.phone}|${item.twoFaKey}"] = item
    }
    for (i in 0 until incomingArray.length()) {
      val obj = incomingArray.optJSONObject(i) ?: continue
      val acc =
        VaultAccount(
          phone = obj.optString("phone"),
          password = obj.optString("password"),
          twoFaKey = obj.optString("twoFaKey", obj.optString("secret2fa")),
          initialGmail = obj.optString("initialGmail", obj.optString("gmail")),
          email = obj.optString("email", obj.optString("tempMail")),
          username = obj.optString("username"),
          country = obj.optString("country", "US"),
          createdAt = obj.optString("createdAt"),
        )
      if (acc.phone.isNotBlank() && acc.twoFaKey.isNotBlank()) {
        byKey["${acc.phone}|${acc.twoFaKey}"] = acc
      }
    }
    return byKey.values.toList()
  }

  private fun parseAccountsJson(raw: String): List<VaultAccount> {
    val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return emptyList()
    val list = mutableListOf<VaultAccount>()
    for (i in 0 until arr.length()) {
      val obj = arr.optJSONObject(i) ?: continue
      list.add(
        VaultAccount(
          phone = obj.optString("phone"),
          password = obj.optString("password"),
          twoFaKey = obj.optString("twoFaKey"),
          initialGmail = obj.optString("initialGmail"),
          email = obj.optString("email"),
          username = obj.optString("username"),
          country = obj.optString("country", "US"),
          createdAt = obj.optString("createdAt"),
        )
      )
    }
    return list
  }

  private fun serializeAccounts(list: List<VaultAccount>): String {
    val arr = JSONArray()
    for (acc in list) {
      arr.put(
        JSONObject().apply {
          put("phone", acc.phone)
          put("password", acc.password)
          put("twoFaKey", acc.twoFaKey)
          put("initialGmail", acc.initialGmail)
          put("email", acc.email)
          put("username", acc.username)
          put("country", acc.country)
          put("createdAt", acc.createdAt)
        }
      )
    }
    return arr.toString()
  }

  private fun parseJsonValue(raw: String): Any {
    val t = raw.trim()
    return when {
      t == "null" -> JSONObject.NULL
      t == "true" -> true
      t == "false" -> false
      t.startsWith("{") -> JSONObject(t)
      t.startsWith("[") -> JSONArray(t)
      t.startsWith("\"") && t.endsWith("\"") -> JSONObject("{\"v\":$t}").getString("v")
      t.toLongOrNull() != null -> t.toLong()
      t.toDoubleOrNull() != null -> t.toDouble()
      else -> t
    }
  }
}
