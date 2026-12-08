package com.example

import android.content.Context
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import com.example.model.CountryOption
import com.example.model.VaultAccount
import com.example.storage.ExtensionRepository
import com.example.storage.TotpCodeGenerator
import com.example.storage.VaultRepository
import com.example.storage.VaultXlsxGenerator
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class MetaAutoProTest {

  @get:Rule val composeRule = createAndroidComposeRule<MainActivity>()

  @Test
  fun `twenty consecutive automation cycles keep 4 tabs isolated and vault xlsx valid`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val vaultRepo = VaultRepository(context)
    vaultRepo.clearVault()
    vaultRepo.setPassword("MetaPass#2026")
    vaultRepo.setCountry(CountryOption.BD)

    for (cycle in 1..20) {
      val slot = (cycle - 1) % 4
      val slotStateJson =
        JSONObject()
          .apply {
            put("currentStep", "save_credentials")
            put("tempEmail", "cycle${cycle}_slot$slot@tempmail.plus")
            put("taskCount", cycle)
          }
          .toString()
      vaultRepo.storageSet(slot, slotStateJson)

      // Verify other slots do not get overwritten by slot-specific state
      val otherSlot = (slot + 1) % 4
      val ownRead = JSONObject(vaultRepo.storageGet(slot, "[\"tempEmail\",\"accountPassword\",\"selectedCountry\"]"))
      val otherRead = JSONObject(vaultRepo.storageGet(otherSlot, "[\"tempEmail\",\"accountPassword\"]"))
      assertEquals("cycle${cycle}_slot$slot@tempmail.plus", ownRead.getString("tempEmail"))
      assertEquals("MetaPass#2026", ownRead.getString("accountPassword"))
      assertEquals("BD", ownRead.getString("selectedCountry"))
      assertFalse(otherRead.optString("tempEmail") == "cycle${cycle}_slot$slot@tempmail.plus")

      // Save account into shared savedAccounts just like background.js saveCredentials()
      val existingRaw = JSONObject(vaultRepo.storageGet(slot, "[\"savedAccounts\"]"))
      val existingArr = existingRaw.optJSONArray("savedAccounts") ?: JSONArray()
      existingArr.put(
        JSONObject().apply {
          put("phone", "+1555000${cycle.toString().padStart(4, '0')}")
          put("password", "MetaPass#2026")
          put("twoFaKey", "JBSWY3DPEHPK3PXP${(cycle + 64).toChar()}AAA")
          put("initialGmail", "user$cycle@gmail.com")
          put("email", "cycle${cycle}_slot$slot@tempmail.plus")
          put("username", "metauser$cycle")
          put("country", "BD")
          put("createdAt", "2026-12-07T13:00:${cycle.toString().padStart(2, '0')}Z")
        }
      )
      vaultRepo.storageSet(slot, JSONObject().put("savedAccounts", existingArr).toString())

      // Simulate clearing per-tab session keys after save without touching Vault
      vaultRepo.storageRemove(slot, "[\"tempEmail\",\"currentStep\"]")
      assertEquals(cycle, vaultRepo.accounts.value.size)
    }

    // Generate & inspect XLSX output for all 20 accounts
    val xlsxBytes = VaultXlsxGenerator.buildAccountsXlsxBytes(vaultRepo.accounts.value)
    val entryNames = mutableListOf<String>()
    var sheetXml = ""
    ZipInputStream(ByteArrayInputStream(xlsxBytes)).use { zis ->
      var entry = zis.nextEntry
      while (entry != null) {
        entryNames.add(entry.name)
        if (entry.name == "xl/worksheets/sheet1.xml") {
          sheetXml = zis.readBytes().toString(Charsets.UTF_8)
        }
        zis.closeEntry()
        entry = zis.nextEntry
      }
    }
    assertTrue(entryNames.contains("[Content_Types].xml"))
    assertTrue(entryNames.contains("xl/workbook.xml"))
    assertTrue(entryNames.contains("xl/worksheets/sheet1.xml"))
    assertTrue(sheetXml.contains("+15550000001"))
    assertTrue(sheetXml.contains("+15550000020"))
    assertTrue(vaultRepo.getShareableXlsxUri().isSuccess)
  }

  @Test
  fun `totp generator produces valid 6 digit codes`() {
    val rfc6238Code = TotpCodeGenerator.generateCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", timestampMs = 59_000L)
    assertEquals("287082", rfc6238Code)
    val customCode = TotpCodeGenerator.generateCode("JBSWY3DPEHPK3PXP", timestampMs = 59_000L)
    assertEquals(6, customCode.length)
    assertTrue(customCode.all { it.isDigit() })
    assertEquals("------", TotpCodeGenerator.generateCode("BAD"))
  }

  @Test
  fun `extension repository installs zip and crx3 captcha solver and rejects zip slip`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val repo = ExtensionRepository(context)

    val manifest =
      """
      {
        "manifest_version": 3,
        "name": "Captcha Solver Pro",
        "version": "2.1.0",
        "description": "Auto solves reCAPTCHA and hCaptcha",
        "icons": { "48": "icons/icon48.png", "128": "icons/icon128.png" },
        "action": { "default_popup": "popup.html" },
        "options_ui": { "page": "options.html" },
        "background": { "service_worker": "bg.js" },
        "content_scripts": [
          {
            "matches": ["*://*.google.com/recaptcha/*", "<all_urls>"],
            "js": ["solver.js"],
            "run_at": "document_idle",
            "all_frames": true
          }
        ]
      }
      """.trimIndent()

    val zipBytes =
      buildTestZip(
        mapOf(
          "manifest.json" to manifest.toByteArray(),
          "icons/icon48.png" to byteArrayOf(1, 2, 3, 4),
          "icons/icon128.png" to byteArrayOf(5, 6, 7, 8),
          "popup.html" to "<html><body>Captcha Settings</body></html>".toByteArray(),
          "options.html" to "<html><body>Options</body></html>".toByteArray(),
          "bg.js" to "console.log('bg');".toByteArray(),
          "solver.js" to "console.log('solving captcha');".toByteArray(),
          "model.wasm" to byteArrayOf(0x00, 0x61, 0x73, 0x6D),
        )
      )

    // Wrap in CRX3 header ("Cr24" + version 3 + header_size 8 + 8 dummy header bytes)
    val header = ByteBuffer.allocate(20).order(ByteOrder.LITTLE_ENDIAN)
    header.put("Cr24".toByteArray())
    header.putInt(3)
    header.putInt(8)
    header.putLong(0x0102030405060708L)
    val crx3Bytes = header.array() + zipBytes

    val installed = repo.installFromBytes(crx3Bytes).getOrThrow()
    assertEquals("Captcha Solver Pro", installed.name)
    assertEquals("2.1.0", installed.version)
    assertEquals("popup.html", installed.popupPath)
    assertEquals("options.html", installed.optionsPath)
    assertEquals("icons/icon128.png", installed.iconPath)
    assertEquals(8, installed.fileCount)
    assertTrue(installed.totalSizeBytes > 0L)
    assertEquals(8, repo.listExtensionFiles(installed).size)
    assertTrue(installed.enabled)
    assertNotNull(repo.readExtensionFile(installed, "solver.js"))
    assertNotNull(repo.readExtensionBytes(installed, "model.wasm?v=1"))

    // Verify local extension resource server (ext-<id>.local) serves JS/WASM/PNG with CORS
    val helper = com.example.engine.ExtensionInjectionHelper(context, repo)
    val wasmReq =
      object : android.webkit.WebResourceRequest {
        override fun getUrl() = android.net.Uri.parse("https://ext-${installed.id}.local/model.wasm?t=1")
        override fun isForMainFrame() = false
        override fun isRedirect() = false
        override fun hasGesture() = false
        override fun getMethod() = "GET"
        override fun getRequestHeaders() = emptyMap<String, String>()
      }
    val wasmResp = helper.maybeInterceptExtensionResource(wasmReq)
    assertNotNull(wasmResp)
    assertEquals("application/wasm", wasmResp!!.mimeType)
    assertEquals("*", wasmResp.responseHeaders["Access-Control-Allow-Origin"])

    val iframeMatches =
      repo.matchingRulesForUrl(
        "https://www.google.com/recaptcha/api2/anchor",
        requireAllFrames = true,
      )
    assertTrue(iframeMatches.any { it.first.id == installed.id })

    val enterpriseAnchorMatches =
      repo.matchingRulesForUrl(
        "https://www.google.com/recaptcha/enterprise/anchor?ar=1&k=6Lc",
        requireAllFrames = true,
      )
    val enterpriseBframeMatches =
      repo.matchingRulesForUrl(
        "https://www.google.com/recaptcha/enterprise/bframe?hl=en&v=xyz",
        requireAllFrames = true,
      )
    assertTrue(enterpriseAnchorMatches.any { it.first.id == installed.id })
    assertTrue(enterpriseBframeMatches.any { it.first.id == installed.id })

    // Zip Slip attempt must fail
    val badZip = buildTestZip(mapOf("../escape.js" to "alert(1)".toByteArray()))
    assertTrue(repo.installFromBytes(badZip).isFailure)

    repo.removeExtension(installed.id)

    // Verify MV3 module background parsing
    val moduleManifest =
      """
      {
        "manifest_version": 3,
        "name": "Module Solver",
        "version": "1.0.0",
        "background": { "service_worker": "worker.mjs", "type": "module" }
      }
      """.trimIndent()
    val moduleZip =
      buildTestZip(
        mapOf(
          "manifest.json" to moduleManifest.toByteArray(),
          "worker.mjs" to "export const ready = true;".toByteArray(),
        )
      )
    val modInstalled = repo.installFromBytes(moduleZip).getOrThrow()
    assertTrue(modInstalled.backgroundModule)
    assertEquals(listOf("worker.mjs"), modInstalled.backgroundScripts)
    repo.removeExtension(modInstalled.id)

    // Verify declarative_net_request rules.json queryTransform parsing + CORP header + /payload pass-through
    val dnrManifest =
      """
      {
        "manifest_version": 3,
        "name": "Captcha GoG GOG",
        "version": "1.0.0",
        "declarative_net_request": {
          "rule_resources": [
            { "id": "ruleset_1", "enabled": true, "path": "rules.json" }
          ]
        },
        "content_scripts": [
          {
            "matches": ["*://*.google.com/recaptcha/enterprise/*", "*://*.recaptcha.net/recaptcha/enterprise/*"],
            "js": ["recaptcha.js"],
            "run_at": "document_end",
            "all_frames": true
          },
          {
            "matches": ["<all_urls>"],
            "js": ["recaptcha-visibility.js"],
            "run_at": "document_end",
            "all_frames": true
          }
        ]
      }
      """.trimIndent()
    val rulesJson =
      """
      [
        {
          "id": 1,
          "priority": 1,
          "action": {
            "type": "redirect",
            "redirect": {
              "transform": {
                "queryTransform": {
                  "addOrReplaceParams": [{ "key": "hl", "value": "en-US" }]
                }
              }
            }
          },
          "condition": {
            "regexFilter": "^https://[^\\.]*\\.(google\\.com|recaptcha\\.net)/recaptcha",
            "resourceTypes": ["sub_frame"]
          }
        }
      ]
      """.trimIndent()
    val dnrZip =
      buildTestZip(
        mapOf(
          "manifest.json" to dnrManifest.toByteArray(),
          "rules.json" to rulesJson.toByteArray(),
          "recaptcha.js" to "console.log('solver');".toByteArray(),
          "recaptcha-visibility.js" to "console.log('vis');".toByteArray(),
          "dist/ort-wasm-simd.wasm" to byteArrayOf(0x00, 0x61, 0x73, 0x6D),
        )
      )
    val dnrExt = repo.installFromBytes(dnrZip).getOrThrow()
    assertEquals(1, dnrExt.dnrRedirectRules.size)
    val rewritten =
      repo.rewriteUrlForDnr(
        "https://www.google.com/recaptcha/enterprise/anchor?k=abc&hl=bn&size=normal",
        "sub_frame",
      )
    assertTrue(rewritten.contains("hl=en-US"))
    assertFalse(rewritten.contains("hl=bn"))
    assertEquals(
      "https://auth.meta.com/verify",
      repo.rewriteUrlForDnr("https://auth.meta.com/verify", "sub_frame"),
    )

    val dnrWasmReq =
      object : android.webkit.WebResourceRequest {
        override fun getUrl() = android.net.Uri.parse("https://ext-${dnrExt.id}.local/dist/ort-wasm-simd.wasm")
        override fun isForMainFrame() = false
        override fun isRedirect() = false
        override fun hasGesture() = false
        override fun getMethod() = "GET"
        override fun getRequestHeaders() = emptyMap<String, String>()
      }
    val dnrWasmResp = helper.maybeInterceptExtensionResource(dnrWasmReq)
    assertNotNull(dnrWasmResp)
    assertEquals("cross-origin", dnrWasmResp!!.responseHeaders["Cross-Origin-Resource-Policy"])

    // Uppercase host matching in WebView must still resolve installed extension files cleanly
    val upperReq =
      object : android.webkit.WebResourceRequest {
        override fun getUrl() = android.net.Uri.parse("https://EXT-${dnrExt.id.uppercase()}.local/recaptcha.js")
        override fun isForMainFrame() = false
        override fun isRedirect() = false
        override fun hasGesture() = false
        override fun getMethod() = "GET"
        override fun getRequestHeaders() = emptyMap<String, String>()
      }
    assertNotNull(helper.maybeInterceptExtensionResource(upperReq))

    // Image payload, replaceimage, and log GETs inside recaptcha must not be intercepted/double-fetched
    val cm = android.webkit.CookieManager.getInstance()
    for (skipPath in listOf("payload?p=abc&k=xyz", "replaceimage?c=123", "log?k=xyz")) {
      val skipReq =
        object : android.webkit.WebResourceRequest {
          override fun getUrl() = android.net.Uri.parse("https://www.google.com/recaptcha/enterprise/$skipPath")
          override fun isForMainFrame() = false
          override fun isRedirect() = false
          override fun hasGesture() = false
          override fun getMethod() = "GET"
          override fun getRequestHeaders() = emptyMap<String, String>()
        }
      assertEquals(null, helper.maybeInterceptSubframeForExtensions(skipReq, cm, 0))
    }

    repo.removeExtension(dnrExt.id)
  }

  @Test
  fun `compose ui displays deep space 2x2 grid controls and extensions manager`() {
    composeRule.onNodeWithTag("app_brand_title").assertIsDisplayed()
    composeRule.onNodeWithTag("ready_status_badge").assertIsDisplayed()
    composeRule.onNodeWithTag("account_password_input").assertIsDisplayed()
    composeRule.onNodeWithTag("country_us").assertIsDisplayed()
    composeRule.onNodeWithTag("country_bd").assertIsDisplayed()
    composeRule.onNodeWithTag("country_ca").assertIsDisplayed()
    composeRule.onNodeWithTag("start_automation_button").assertIsDisplayed()

    for (i in 1..4) {
      composeRule.onNodeWithTag("tab_cell_t$i").assertIsDisplayed()
      composeRule.onNodeWithTag("tab_run_t$i").assertIsDisplayed()
      composeRule.onNodeWithTag("tab_wipe_t$i").assertIsDisplayed()
      composeRule.onNodeWithTag("tab_zoom_t$i").assertIsDisplayed()
    }

    composeRule.onNodeWithTag("account_password_input").performTextInput("StrongPass123")
    composeRule.onNodeWithTag("country_bd").performClick()

    // Navigate to Extensions manager tab and verify new Browser Extensions header & button
    composeRule.onNodeWithTag("nav_extensions").performClick()
    composeRule.onNodeWithText("Browser Extensions").assertIsDisplayed()
    composeRule.onNodeWithTag("extensions_active_badge").assertIsDisplayed()
    composeRule.onNodeWithTag("add_extension_button").assertIsDisplayed()
    composeRule.onNodeWithText("Add Extension (.zip / .crx)").assertIsDisplayed()

    // Navigate to Vault tab
    composeRule.onNodeWithTag("nav_vault").performClick()
    composeRule.onNodeWithTag("download_xlsx_button").assertIsDisplayed()

    // Return to 2x2 Browser Grid
    composeRule.onNodeWithTag("nav_browser").performClick()
    composeRule.onNodeWithTag("tab_cell_t1").assertIsDisplayed()
  }

  private fun buildTestZip(entries: Map<String, ByteArray>): ByteArray {
    val baos = ByteArrayOutputStream()
    ZipOutputStream(baos).use { zos ->
      for ((name, bytes) in entries) {
        zos.putNextEntry(ZipEntry(name))
        zos.write(bytes)
        zos.closeEntry()
      }
    }
    return baos.toByteArray()
  }
}
