package com.example

import android.content.Context
import android.webkit.WebView
import androidx.test.core.app.ApplicationProvider
import com.example.engine.ExtensionInjectionHelper
import com.example.engine.TabRuntimeBridge
import com.example.storage.ExtensionRepository
import com.example.storage.VaultRepository
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class CaptchaSolverWebViewTest {

  @Test
  fun `webview settings chrome ua and 4-tab bridge isolation work for captcha solver`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val vaultRepo = VaultRepository(context)
    val extRepo = ExtensionRepository(context)
    val extHelper = ExtensionInjectionHelper(context, extRepo)
    val bridge = TabRuntimeBridge(context, vaultRepo, extHelper)

    // Step 1: Verify Chrome UA sanitization removes "; wv" and "Version/x.y"
    val webViewDefaultUa =
      "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36"
    val cleanUa = ExtensionInjectionHelper.sanitizeChromeUserAgent(webViewDefaultUa)
    assertFalse(cleanUa.contains("; wv"))
    assertFalse(cleanUa.contains("Version/4.0"))
    assertTrue(cleanUa.contains("Chrome/131.0.0.0"))
    assertEquals(
      ExtensionInjectionHelper.DEFAULT_CHROME_UA,
      ExtensionInjectionHelper.sanitizeChromeUserAgent(""),
    )

    // Step 1 & Step 4: Initialize all 4 WebView tabs (T1..T4) and verify settings per tab
    for (slot in 0 until TabRuntimeBridge.TAB_COUNT) {
      bridge.ensureSlotInitialized(slot)
      val container = bridge.getPageContainer(slot)
      assertEquals(1, container.childCount)
      val webView = container.getChildAt(0) as WebView
      val settings = webView.settings
      assertTrue(settings.javaScriptEnabled)
      assertTrue(settings.domStorageEnabled)
      @Suppress("DEPRECATION")
      assertTrue(settings.databaseEnabled)
      assertTrue(settings.supportMultipleWindows())
      assertTrue(settings.javaScriptCanOpenWindowsAutomatically)
      assertTrue(settings.allowContentAccess)
      assertTrue(settings.allowFileAccess)
      assertTrue(settings.userAgentString.contains("Chrome/"))
      assertFalse(settings.userAgentString.contains("; wv"))
    }

    // Step 2: Verify cross-origin iframe bootstrap & JavascriptInterface command bridge
    val bootstrapJs = extHelper.buildDocumentStartFrameBootstrapJs(slotIndex = 2)
    assertTrue(bootstrapJs.contains("__metaCaptchaDomBridge"))
    assertTrue(bootstrapJs.contains("clickSelector"))
    assertTrue(bootstrapJs.contains("querySelectorInfo"))
    assertTrue(bootstrapJs.contains("clickInFrames"))
    assertTrue(bootstrapJs.contains("__metaExtExecCmd"))
    assertTrue(bootstrapJs.contains("[MetaCaptcha] Captcha frame bootstrap ready on T"))

    val pageBridge = extHelper.createPageBridge()
    pageBridge.reportFrameCommandResult(
      "cmd_t3_click",
      "https://www.google.com/recaptcha/api2/bframe",
      "{\"clicked\":true}",
    )
    assertEquals("{\"clicked\":true}", pageBridge.takeFrameCommandResult("cmd_t3_click"))
    assertEquals(null, pageBridge.takeFrameCommandResult("cmd_t3_click"))

    // Step 4: Verify 4-tab state, URL, and captcha iframe isolation across T1..T4
    val slotUrls =
      listOf(
        "https://auth.meta.com/verify?t=1",
        "https://www.meta.ai/signup?t=2",
        "https://accountscenter.meta.com/check?t=3",
        "https://www.facebook.com/checkpoint?t=4",
      )
    val slotFrames =
      listOf(
        "https://www.google.com/recaptcha/enterprise/anchor?k=slot0",
        "https://newassets.hcaptcha.com/captcha/v1/slot1/hcaptcha.html",
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/slot2",
        "https://www.recaptcha.net/recaptcha/api2/bframe?k=slot3",
      )
    for (slot in 0 until TabRuntimeBridge.TAB_COUNT) {
      extHelper.updatePageUrl(slot, slotUrls[slot])
      extHelper.updatePageStatus(slot, if (slot % 2 == 0) "loading" else "complete")
      pageBridge.registerFrameUrl(slot, slotFrames[slot], false)
    }

    val extBridge = extHelper.UserExtBridge("test_solver_ext")
    val allTabs = JSONArray(extBridge.queryTabs())
    assertEquals(4, allTabs.length())

    for (slot in 0 until TabRuntimeBridge.TAB_COUNT) {
      val tabInfo = JSONObject(extBridge.getTabInfo(1000 + slot))
      assertEquals(1000 + slot, tabInfo.getInt("id"))
      assertEquals(slot, tabInfo.getInt("index"))
      assertEquals(slotUrls[slot], tabInfo.getString("url"))
      assertEquals(if (slot % 2 == 0) "loading" else "complete", tabInfo.getString("status"))

      val framesArr = JSONArray(extBridge.getAllFrames(1000 + slot))
      val urlsInSlot = (0 until framesArr.length()).map { framesArr.getJSONObject(it).getString("url") }
      assertTrue(urlsInSlot.contains(slotUrls[slot]))
      assertTrue(urlsInSlot.contains(slotFrames[slot]))
      for (other in 0 until TabRuntimeBridge.TAB_COUNT) {
        if (other != slot) {
          assertFalse(urlsInSlot.contains(slotFrames[other]))
        }
      }
    }

    // Step 3 & Step 5: Verify extension install, script injection, dynamic scripts & console logging
    val manifest =
      """
      {
        "manifest_version": 3,
        "name": "Solver 4Tab",
        "version": "1.0.0",
        "background": { "service_worker": "bg.js" },
        "content_scripts": [
          {
            "matches": ["*://*.meta.com/*", "*://*.google.com/recaptcha/*"],
            "js": ["content.js"],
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
          "bg.js" to "chrome.runtime.onMessage.addListener(() => true);".toByteArray(),
          "content.js" to "window.__metaExtLoaded = true; console.log('[MetaCaptcha] loaded');".toByteArray(),
        )
      )
    val installed = extRepo.installFromBytes(zipBytes).getOrThrow()

    val logs = mutableListOf<Pair<Int, String>>()
    extHelper.onExtensionLog = { s, m -> logs.add(s to m) }
    pageBridge.logMsg(3, installed.name, "Captcha frame injected on T4")
    assertTrue(logs.any { it.first == 3 && it.second.contains("Captcha frame injected on T4") })

    // Verify dynamic scripts registration & unregistration via UserExtBridge
    val solverBridge = extHelper.UserExtBridge(installed.id)
    val dynSpec =
      """
      [
        {
          "id": "dyn_turnstile",
          "matches": ["*://challenges.cloudflare.com/*"],
          "js": ["content.js"],
          "runAt": "document_start",
          "allFrames": true
        }
      ]
      """.trimIndent()
    solverBridge.registerDynamicScripts(dynSpec)
    val dynList = JSONArray(solverBridge.getDynamicScriptsJson())
    assertEquals(1, dynList.length())
    assertEquals("dyn_turnstile", dynList.getJSONObject(0).getString("id"))
    assertTrue(dynList.getJSONObject(0).getBoolean("allFrames"))

    // Verify script injection + onPageFinished re-init + tab navigation dispatch run cleanly for all 4 tabs
    for (slot in 0 until TabRuntimeBridge.TAB_COUNT) {
      val webView = bridge.getPageContainer(slot).getChildAt(0) as WebView
      extHelper.injectMatchingScripts(webView, slotUrls[slot], "document_idle", slot)
      extHelper.reinitializeCaptchaSolvers(webView, slotUrls[slot], slot)
      extHelper.notifyTabNavigationEvent(slot, 1000 + slot, "complete", slotUrls[slot], "onCompleted")
    }

    assertNotNull(extRepo.readExtensionFile(installed, "content.js"))
    solverBridge.unregisterDynamicScripts("[\"dyn_turnstile\"]")
    assertEquals(0, JSONArray(solverBridge.getDynamicScriptsJson()).length())

    extRepo.removeExtension(installed.id)
    bridge.destroyAll()
    extHelper.destroyAll()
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
