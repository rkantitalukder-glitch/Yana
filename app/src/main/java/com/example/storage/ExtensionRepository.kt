package com.example.storage

import android.content.Context
import android.net.Uri
import com.example.model.ContentScriptRule
import com.example.model.DnrQueryRedirectRule
import com.example.model.InstalledExtension
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.zip.ZipInputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

class ExtensionRepository(private val context: Context) {

  private val baseDir = File(context.filesDir, "user_extensions").apply { mkdirs() }
  private val registryFile = File(baseDir, "registry.json")

  private val _extensions = MutableStateFlow<List<InstalledExtension>>(emptyList())
  val extensions: StateFlow<List<InstalledExtension>> = _extensions.asStateFlow()

  init {
    loadRegistry()
  }

  private fun loadRegistry() {
    if (!registryFile.exists()) return
    runCatching {
      val arr = JSONArray(registryFile.readText(Charsets.UTF_8))
      val list = mutableListOf<InstalledExtension>()
      for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        val dirPath = obj.optString("directoryPath")
        if (dirPath.isBlank() || !File(dirPath).exists()) continue
        val hasDnrField = obj.has("dnrRedirectRules")
        val dnrRules =
          if (hasDnrField) {
            parseDnrRules(obj.optJSONArray("dnrRedirectRules"))
          } else {
            val rootDir = File(dirPath)
            val mFile = findManifestFile(rootDir)
            if (mFile != null) {
              runCatching { parseDnrRulesFromManifest(rootDir, JSONObject(mFile.readText(Charsets.UTF_8))) }
                .getOrDefault(emptyList())
            } else {
              emptyList()
            }
          }
        list.add(
          InstalledExtension(
            id = obj.optString("id"),
            name = obj.optString("name", "Extension"),
            version = obj.optString("version", "1.0"),
            description = obj.optString("description", ""),
            enabled = obj.optBoolean("enabled", true),
            directoryPath = dirPath,
            popupPath = obj.optString("popupPath").takeIf { it.isNotBlank() },
            backgroundScripts = jsonToList(obj.optJSONArray("backgroundScripts")),
            contentScripts = parseRules(obj.optJSONArray("contentScripts")),
            iconPath = obj.optString("iconPath").takeIf { it.isNotBlank() },
            optionsPath = obj.optString("optionsPath").takeIf { it.isNotBlank() },
            fileCount = obj.optInt("fileCount", computeDirStats(File(dirPath)).first),
            totalSizeBytes = obj.optLong("totalSizeBytes", computeDirStats(File(dirPath)).second),
            backgroundModule = obj.optBoolean("backgroundModule", false),
            backgroundPage = obj.optString("backgroundPage").takeIf { it.isNotBlank() },
            dnrRedirectRules = dnrRules,
          )
        )
      }
      _extensions.value = list
    }
  }

  private fun saveRegistry(list: List<InstalledExtension>) {
    val arr = JSONArray()
    for (ext in list) {
      arr.put(
        JSONObject().apply {
          put("id", ext.id)
          put("name", ext.name)
          put("version", ext.version)
          put("description", ext.description)
          put("enabled", ext.enabled)
          put("directoryPath", ext.directoryPath)
          put("popupPath", ext.popupPath.orEmpty())
          put("iconPath", ext.iconPath.orEmpty())
          put("optionsPath", ext.optionsPath.orEmpty())
          put("fileCount", ext.fileCount)
          put("totalSizeBytes", ext.totalSizeBytes)
          put("backgroundModule", ext.backgroundModule)
          put("backgroundPage", ext.backgroundPage.orEmpty())
          put("backgroundScripts", JSONArray(ext.backgroundScripts))
          val csArr = JSONArray()
          for (cs in ext.contentScripts) {
            csArr.put(
              JSONObject().apply {
                put("matches", JSONArray(cs.matches))
                put("excludeMatches", JSONArray(cs.excludeMatches))
                put("jsFiles", JSONArray(cs.jsFiles))
                put("cssFiles", JSONArray(cs.cssFiles))
                put("runAt", cs.runAt)
                put("allFrames", cs.allFrames)
              }
            )
          }
          put("contentScripts", csArr)
          val dnrArr = JSONArray()
          for (dnr in ext.dnrRedirectRules) {
            dnrArr.put(
              JSONObject().apply {
                put("regexFilter", dnr.regexFilter)
                put("resourceTypes", JSONArray(dnr.resourceTypes))
                put("queryParams", JSONObject(dnr.queryParams))
              }
            )
          }
          put("dnrRedirectRules", dnrArr)
        }
      )
    }
    registryFile.writeText(arr.toString(), Charsets.UTF_8)
  }

  suspend fun installFromUri(uri: Uri): Result<InstalledExtension> =
    withContext(Dispatchers.IO) {
      runCatching {
        val rawBytes =
          context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
            ?: error("Unable to read selected file")
        installFromBytes(rawBytes).getOrThrow()
      }
    }

  fun installFromBytes(rawBytes: ByteArray): Result<InstalledExtension> = runCatching {
    val zipOffset = findZipOffset(rawBytes)
    val id = UUID.randomUUID().toString().take(12)
    val targetDir = File(baseDir, id).apply { mkdirs() }

    try {
      ZipInputStream(ByteArrayInputStream(rawBytes, zipOffset, rawBytes.size - zipOffset)).use { zis ->
        var entry = zis.nextEntry
        while (entry != null) {
          val cleanName = entry.name.replace('\\', '/').trimStart('/')
          if (cleanName.isNotEmpty()) {
            val outFile = File(targetDir, cleanName)
            val canonicalTarget = targetDir.canonicalPath + File.separator
            val canonicalOut = outFile.canonicalPath
            if (!canonicalOut.startsWith(canonicalTarget) && canonicalOut != targetDir.canonicalPath) {
              error("Unsafe path inside extension archive: $cleanName")
            }
            if (entry.isDirectory) {
              outFile.mkdirs()
            } else {
              outFile.parentFile?.mkdirs()
              outFile.outputStream().use { zis.copyTo(it) }
            }
          }
          zis.closeEntry()
          entry = zis.nextEntry
        }
      }

      val manifestFile = findManifestFile(targetDir) ?: error("manifest.json not found in archive")
      val rootDir = manifestFile.parentFile ?: targetDir
      val manifest = JSONObject(manifestFile.readText(Charsets.UTF_8))

      val name = manifest.optString("name", "Custom Extension").ifBlank { "Custom Extension" }
      val version = manifest.optString("version", "1.0.0")
      val description = manifest.optString("description", "")

      val popupPath =
        manifest.optJSONObject("action")?.optString("default_popup")?.takeIf { it.isNotBlank() }
          ?: manifest
            .optJSONObject("browser_action")
            ?.optString("default_popup")
            ?.takeIf { it.isNotBlank() }

      val optionsPath =
        manifest.optJSONObject("options_ui")?.optString("page")?.takeIf { it.isNotBlank() }
          ?: manifest.optString("options_page").takeIf { it.isNotBlank() }

      val iconsObj = manifest.optJSONObject("icons")
      val iconPath =
        if (iconsObj != null) {
          iconsObj
            .keys()
            .asSequence()
            .mapNotNull { key ->
              val path = iconsObj.optString(key)
              if (path.isNotBlank()) (key.toIntOrNull() ?: 0) to path else null
            }
            .maxByOrNull { it.first }
            ?.second
        } else {
          null
        }

      val (fileCount, totalSizeBytes) = computeDirStats(rootDir)

      val bgScripts = mutableListOf<String>()
      var bgModule = false
      var bgPage: String? = null
      val bgObj = manifest.optJSONObject("background")
      if (bgObj != null) {
        val sw = bgObj.optString("service_worker")
        if (sw.isNotBlank()) bgScripts.add(sw.trim().removePrefix("./"))
        bgModule = bgObj.optString("type").equals("module", ignoreCase = true)
        bgPage = bgObj.optString("page").takeIf { it.isNotBlank() }?.trim()?.removePrefix("./")
        val scriptsArr = bgObj.optJSONArray("scripts")
        if (scriptsArr != null) {
          for (i in 0 until scriptsArr.length()) {
            val s = scriptsArr.optString(i)
            if (s.isNotBlank()) bgScripts.add(s.trim().removePrefix("./"))
          }
        }
      } else {
        val bgPageStr = manifest.optString("background_page")
        if (bgPageStr.isNotBlank()) bgPage = bgPageStr.trim().removePrefix("./")
      }

      val rules = mutableListOf<ContentScriptRule>()
      val csArray = manifest.optJSONArray("content_scripts")
      if (csArray != null) {
        for (i in 0 until csArray.length()) {
          val cs = csArray.optJSONObject(i) ?: continue
          rules.add(
            ContentScriptRule(
              matches = jsonToList(cs.optJSONArray("matches")),
              excludeMatches = jsonToList(cs.optJSONArray("exclude_matches")),
              jsFiles = jsonToList(cs.optJSONArray("js")).map { it.removePrefix("./") },
              cssFiles = jsonToList(cs.optJSONArray("css")).map { it.removePrefix("./") },
              runAt = cs.optString("run_at", "document_idle"),
              allFrames = cs.optBoolean("all_frames", false),
            )
          )
        }
      }

      val dnrRules = parseDnrRulesFromManifest(rootDir, manifest)

      val installed =
        InstalledExtension(
          id = id,
          name = name,
          version = version,
          description = description,
          enabled = true,
          directoryPath = rootDir.absolutePath,
          popupPath = popupPath ?: optionsPath,
          backgroundScripts = bgScripts,
          contentScripts = rules,
          iconPath = iconPath?.removePrefix("./"),
          optionsPath = optionsPath?.removePrefix("./"),
          fileCount = fileCount,
          totalSizeBytes = totalSizeBytes,
          backgroundModule = bgModule,
          backgroundPage = bgPage,
          dnrRedirectRules = dnrRules,
        )

      val updated = _extensions.value + installed
      _extensions.value = updated
      saveRegistry(updated)
      installed
    } catch (t: Throwable) {
      targetDir.deleteRecursively()
      throw t
    }
  }

  fun toggleExtension(id: String) {
    val updated =
      _extensions.value.map { if (it.id == id) it.copy(enabled = !it.enabled) else it }
    _extensions.value = updated
    saveRegistry(updated)
  }

  fun removeExtension(id: String) {
    val target = _extensions.value.firstOrNull { it.id == id }
    val updated = _extensions.value.filterNot { it.id == id }
    _extensions.value = updated
    saveRegistry(updated)
    if (target != null) {
      runCatching { File(target.directoryPath).deleteRecursively() }
    }
  }

  fun readExtensionFile(ext: InstalledExtension, relativePath: String): String? {
    return readExtensionBytes(ext, relativePath)?.toString(Charsets.UTF_8)
  }

  fun readExtensionBytes(ext: InstalledExtension, relativePath: String): ByteArray? {
    val decoded = Uri.decode(relativePath.substringBefore('?').substringBefore('#'))
    val clean = decoded.replace('\\', '/').trimStart('/').removePrefix("./")
    if (clean.isBlank()) return null
    val root = File(ext.directoryPath)
    val file = File(root, clean)
    if (!file.exists() || !file.isFile) return null
    val canonicalRoot = root.canonicalPath + File.separator
    if (!file.canonicalPath.startsWith(canonicalRoot)) return null
    return runCatching { file.readBytes() }.getOrNull()
  }

  fun listExtensionFiles(ext: InstalledExtension): List<Pair<String, Long>> {
    val root = File(ext.directoryPath)
    if (!root.exists()) return emptyList()
    val prefix = root.absolutePath.trimEnd(File.separatorChar) + File.separator
    return root
      .walkTopDown()
      .filter { it.isFile }
      .map { f -> f.absolutePath.removePrefix(prefix).replace('\\', '/') to f.length() }
      .sortedBy { it.first }
      .toList()
  }

  private fun computeDirStats(dir: File): Pair<Int, Long> {
    if (!dir.exists()) return 0 to 0L
    var count = 0
    var bytes = 0L
    dir.walkTopDown().filter { it.isFile }.forEach {
      count++
      bytes += it.length()
    }
    return count to bytes
  }

  fun matchingRulesForUrl(
    url: String,
    runAtFilter: String? = null,
    requireAllFrames: Boolean = false,
  ): List<Pair<InstalledExtension, ContentScriptRule>> {
    if (!url.startsWith("http://") && !url.startsWith("https://")) return emptyList()
    val result = mutableListOf<Pair<InstalledExtension, ContentScriptRule>>()
    for (ext in _extensions.value) {
      if (!ext.enabled) continue
      for (rule in ext.contentScripts) {
        if (matchesRuleForUrl(rule, url, runAtFilter, requireAllFrames)) {
          result.add(ext to rule)
        }
      }
    }
    return result
  }

  fun rewriteUrlForDnr(
    url: String,
    resourceType: String = "sub_frame",
    extraRules: List<DnrQueryRedirectRule> = emptyList(),
  ): String {
    if (!url.startsWith("http://") && !url.startsWith("https://")) return url
    var current = url
    val allRuleSets =
      _extensions.value
        .filter { it.enabled && it.dnrRedirectRules.isNotEmpty() }
        .flatMap { it.dnrRedirectRules } + extraRules
    for (rule in allRuleSets) {
      if (
        rule.resourceTypes.isNotEmpty() &&
          rule.resourceTypes.none { it.equals(resourceType, ignoreCase = true) }
      ) {
        continue
      }
      val regex = runCatching { Regex(rule.regexFilter, RegexOption.IGNORE_CASE) }.getOrNull() ?: continue
      if (!regex.containsMatchIn(current)) continue
      if (rule.queryParams.isNotEmpty()) {
        current = replaceOrAddQueryParams(current, rule.queryParams)
      }
    }
    return current
  }

  companion object {
    fun matchesRuleForUrl(
      rule: ContentScriptRule,
      url: String,
      runAtFilter: String? = null,
      requireAllFrames: Boolean = false,
    ): Boolean {
      if (!url.startsWith("http://") && !url.startsWith("https://")) return false
      val isExplicitCaptchaRule =
        rule.matches.any { m ->
          m.contains("recaptcha", ignoreCase = true) ||
            m.contains("hcaptcha", ignoreCase = true) ||
            m.contains("challenges.cloudflare", ignoreCase = true) ||
            m.contains("arkoselabs", ignoreCase = true) ||
            m.contains("funcaptcha", ignoreCase = true) ||
            m.contains("geetest", ignoreCase = true)
        }
      if (requireAllFrames && !rule.allFrames && !isExplicitCaptchaRule) return false
      if (runAtFilter != null && !matchesRunAt(rule.runAt, runAtFilter)) return false
      val included =
        rule.matches.any { pattern ->
          val candidates = linkedSetOf(pattern)
          if (pattern.contains("/recaptcha/api2", ignoreCase = true)) {
            candidates.add(pattern.replace("/recaptcha/api2", "/recaptcha/enterprise", ignoreCase = true))
          }
          if (pattern.contains("/recaptcha/enterprise", ignoreCase = true)) {
            candidates.add(pattern.replace("/recaptcha/enterprise", "/recaptcha/api2", ignoreCase = true))
          }
          if (pattern.contains("google.com/recaptcha", ignoreCase = true)) {
            candidates.addAll(candidates.toList().map { it.replace("google.com/recaptcha", "recaptcha.net/recaptcha", ignoreCase = true) })
          }
          if (pattern.contains("recaptcha.net/recaptcha", ignoreCase = true)) {
            candidates.addAll(candidates.toList().map { it.replace("recaptcha.net/recaptcha", "google.com/recaptcha", ignoreCase = true) })
          }
          candidates.any { matchGlobPattern(it, url) }
        }
      val excluded = rule.excludeMatches.any { matchGlobPattern(it, url) }
      return included && !excluded
    }

    private fun matchesRunAt(ruleRunAt: String, targetRunAt: String): Boolean {
      val normRule = ruleRunAt.trim().lowercase(java.util.Locale.US)
      val normTarget = targetRunAt.trim().lowercase(java.util.Locale.US)
      return when (normTarget) {
        "document_start" -> normRule == "document_start"
        "document_idle" -> normRule != "document_start"
        else -> normRule == normTarget
      }
    }

    fun findZipOffset(bytes: ByteArray): Int {
      require(bytes.size >= 4) { "File too small to be a valid .zip or .crx extension" }
      // Direct ZIP: PK\x03\x04
      if (
        bytes[0] == 0x50.toByte() &&
          bytes[1] == 0x4B.toByte() &&
          bytes[2] == 0x03.toByte() &&
          bytes[3] == 0x04.toByte()
      ) {
        return 0
      }

      // Chrome CRX header: Cr24
      if (
        bytes[0] == 0x43.toByte() &&
          bytes[1] == 0x72.toByte() &&
          bytes[2] == 0x32.toByte() &&
          bytes[3] == 0x34.toByte() &&
          bytes.size >= 16
      ) {
        val bb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val version = bb.getInt(4)
        if (version == 3) {
          val headerSize = bb.getInt(8)
          val offset = 12 + headerSize
          if (offset in 12 until bytes.size - 4) return offset
        } else if (version == 2) {
          val pubKeyLen = bb.getInt(8)
          val sigLen = bb.getInt(12)
          val offset = 16 + pubKeyLen + sigLen
          if (offset in 16 until bytes.size - 4) return offset
        }
      }

      // Fallback scan for ZIP local file header
      val limit = minOf(bytes.size - 4, 131072)
      for (i in 0..limit) {
        if (
          bytes[i] == 0x50.toByte() &&
            bytes[i + 1] == 0x4B.toByte() &&
            bytes[i + 2] == 0x03.toByte() &&
            bytes[i + 3] == 0x04.toByte()
        ) {
          return i
        }
      }
      error("Unsupported file format: expected .zip or .crx extension")
    }

    fun matchGlobPattern(pattern: String, url: String): Boolean {
      val p = pattern.trim()
      if (p == "<all_urls>" || p == "*") return true
      val parsed = parseMatchPattern(p) ?: return false
      return parsed.matches(url)
    }

    private fun parseMatchPattern(pattern: String): Regex? {
      val schemeSep = pattern.indexOf("://")
      if (schemeSep <= 0) return null
      val scheme = pattern.substring(0, schemeSep)
      val rest = pattern.substring(schemeSep + 3)
      val slashIdx = rest.indexOf('/')
      val host = if (slashIdx >= 0) rest.substring(0, slashIdx) else rest
      val path = if (slashIdx >= 0) rest.substring(slashIdx) else "/*"

      val schemeRegex =
        when (scheme) {
          "*" -> "https?"
          "http" -> "http"
          "https" -> "https"
          else -> Regex.escape(scheme)
        }

      val hostRegex =
        when {
          host == "*" -> "[^/]+"
          host.startsWith("*.") -> "(?:[^/]+\\.)?${Regex.escape(host.removePrefix("*."))}"
          else -> Regex.escape(host)
        }

      val pathRegex =
        buildString {
          for (ch in path) {
            if (ch == '*') append(".*") else append(Regex.escape(ch.toString()))
          }
        }

      return Regex("^$schemeRegex://$hostRegex$pathRegex$", RegexOption.IGNORE_CASE)
    }
  }

  private fun findManifestFile(dir: File): File? {
    val direct = File(dir, "manifest.json")
    if (direct.exists()) return direct
    return dir.walkTopDown().maxDepth(3).firstOrNull { it.isFile && it.name == "manifest.json" }
  }

  private fun jsonToList(arr: JSONArray?): List<String> {
    if (arr == null) return emptyList()
    val out = mutableListOf<String>()
    for (i in 0 until arr.length()) {
      val s = arr.optString(i)
      if (s.isNotBlank()) out.add(s)
    }
    return out
  }

  private fun parseRules(arr: JSONArray?): List<ContentScriptRule> {
    if (arr == null) return emptyList()
    val out = mutableListOf<ContentScriptRule>()
    for (i in 0 until arr.length()) {
      val obj = arr.optJSONObject(i) ?: continue
      out.add(
        ContentScriptRule(
          matches = jsonToList(obj.optJSONArray("matches")),
          excludeMatches = jsonToList(obj.optJSONArray("excludeMatches")),
          jsFiles = jsonToList(obj.optJSONArray("jsFiles")),
          cssFiles = jsonToList(obj.optJSONArray("cssFiles")),
          runAt = obj.optString("runAt", "document_idle"),
          allFrames = obj.optBoolean("allFrames", false),
        )
      )
    }
    return out
  }

  private fun parseDnrRulesFromManifest(rootDir: File, manifest: JSONObject): List<DnrQueryRedirectRule> {
    val dnrObj = manifest.optJSONObject("declarative_net_request") ?: return emptyList()
    val resources = dnrObj.optJSONArray("rule_resources") ?: return emptyList()
    val out = mutableListOf<DnrQueryRedirectRule>()
    val canonicalRoot = rootDir.canonicalPath + File.separator
    for (i in 0 until resources.length()) {
      val resObj = resources.optJSONObject(i) ?: continue
      if (!resObj.optBoolean("enabled", true)) continue
      val relPath = resObj.optString("path").trim().trimStart('/').removePrefix("./")
      if (relPath.isBlank()) continue
      val rulesFile = File(rootDir, relPath)
      if (!rulesFile.exists() || !rulesFile.isFile) continue
      if (!rulesFile.canonicalPath.startsWith(canonicalRoot)) continue
      val rulesArr = runCatching { JSONArray(rulesFile.readText(Charsets.UTF_8)) }.getOrNull() ?: continue
      for (j in 0 until rulesArr.length()) {
        val rule = rulesArr.optJSONObject(j) ?: continue
        val action = rule.optJSONObject("action") ?: continue
        if (!action.optString("type").equals("redirect", ignoreCase = true)) continue
        val paramsArr =
          action.optJSONObject("redirect")
            ?.optJSONObject("transform")
            ?.optJSONObject("queryTransform")
            ?.optJSONArray("addOrReplaceParams")
            ?: continue
        val qParams = LinkedHashMap<String, String>()
        for (k in 0 until paramsArr.length()) {
          val pObj = paramsArr.optJSONObject(k) ?: continue
          val pKey = pObj.optString("key")
          val pVal = pObj.optString("value")
          if (pKey.isNotBlank()) qParams[pKey] = pVal
        }
        if (qParams.isEmpty()) continue
        val cond = rule.optJSONObject("condition") ?: continue
        val regexFilter = cond.optString("regexFilter")
        if (regexFilter.isBlank()) continue
        val resourceTypes = jsonToList(cond.optJSONArray("resourceTypes"))
        out.add(DnrQueryRedirectRule(regexFilter, resourceTypes, qParams))
      }
    }
    return out
  }

  private fun parseDnrRules(arr: JSONArray?): List<DnrQueryRedirectRule> {
    if (arr == null) return emptyList()
    val out = mutableListOf<DnrQueryRedirectRule>()
    for (i in 0 until arr.length()) {
      val obj = arr.optJSONObject(i) ?: continue
      val regexFilter = obj.optString("regexFilter")
      if (regexFilter.isBlank()) continue
      val resourceTypes = jsonToList(obj.optJSONArray("resourceTypes"))
      val qpObj = obj.optJSONObject("queryParams")
      val qParams = LinkedHashMap<String, String>()
      if (qpObj != null) {
        val keys = qpObj.keys()
        while (keys.hasNext()) {
          val k = keys.next()
          qParams[k] = qpObj.optString(k)
        }
      }
      if (qParams.isNotEmpty()) {
        out.add(DnrQueryRedirectRule(regexFilter, resourceTypes, qParams))
      }
    }
    return out
  }

  private fun replaceOrAddQueryParams(rawUrl: String, params: Map<String, String>): String {
    val hashIdx = rawUrl.indexOf('#')
    val fragment = if (hashIdx >= 0) rawUrl.substring(hashIdx) else ""
    val withoutHash = if (hashIdx >= 0) rawUrl.substring(0, hashIdx) else rawUrl
    val qIdx = withoutHash.indexOf('?')
    val base = if (qIdx >= 0) withoutHash.substring(0, qIdx) else withoutHash
    val query = if (qIdx >= 0) withoutHash.substring(qIdx + 1) else ""

    val ordered = LinkedHashMap<String, String>()
    if (query.isNotEmpty()) {
      for (part in query.split("&")) {
        if (part.isEmpty()) continue
        val eq = part.indexOf('=')
        val rawK = if (eq >= 0) part.substring(0, eq) else part
        val decodedK = runCatching { Uri.decode(rawK) }.getOrDefault(rawK)
        val rawV = if (eq >= 0) part.substring(eq + 1) else ""
        ordered[decodedK] = rawV
      }
    }
    for ((k, v) in params) {
      ordered[k] = Uri.encode(v)
    }
    val rebuiltQuery =
      ordered.entries.joinToString("&") { (k, encodedV) ->
        "${Uri.encode(k)}=$encodedV"
      }
    return if (rebuiltQuery.isEmpty()) "$base$fragment" else "$base?$rebuiltQuery$fragment"
  }
}
