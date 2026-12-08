package com.example

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebView
import androidx.test.core.app.ApplicationProvider
import com.example.engine.ExtensionInjectionHelper
import com.example.engine.NativeHttpClient
import com.example.engine.TabRuntimeBridge
import com.example.storage.ExtensionRepository
import com.example.storage.VaultRepository
import java.io.ByteArrayOutputStream
import java.net.ServerSocket
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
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
    assertTrue(bootstrapJs.contains("targetFrameUrls"))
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

    // Verify tabId slot resolution for both extension IDs (1000..1003) and automation IDs (1101/2102/3103/4104)
    assertEquals(0, extHelper.resolveSlotFromTabId(1000))
    assertEquals(1, extHelper.resolveSlotFromTabId(1001))
    assertEquals(2, extHelper.resolveSlotFromTabId(1002))
    assertEquals(3, extHelper.resolveSlotFromTabId(1003))
    assertEquals(0, extHelper.resolveSlotFromTabId(1101))
    assertEquals(1, extHelper.resolveSlotFromTabId(2102))
    assertEquals(2, extHelper.resolveSlotFromTabId(3103))
    assertEquals(3, extHelper.resolveSlotFromTabId(4104))

    val extBridge = extHelper.UserExtBridge("test_solver_ext")
    val allTabs = JSONArray(extBridge.queryTabs())
    assertEquals(4, allTabs.length())

    // Register an extra frame on T3 and confirm deterministic ascending frameIds
    pageBridge.registerFrameUrl(2, "https://www.google.com/recaptcha/enterprise/bframe?k=slot2", false)
    val t3Frames = JSONArray(extBridge.getAllFrames(3103))
    assertEquals(0, t3Frames.getJSONObject(0).getInt("frameId"))
    assertEquals(1, t3Frames.getJSONObject(1).getInt("frameId"))
    assertEquals(2, t3Frames.getJSONObject(2).getInt("frameId"))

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
            "matches": ["*://*.meta.com/*", "https://www.recaptcha.net/recaptcha/api2/*"],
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
          "models/yolo.onnx" to byteArrayOf(0x08, 0x01, 0x12, 0x02),
        )
      )
    val installed = extRepo.installFromBytes(zipBytes).getOrThrow()

    // Combined domain + /api2 -> /enterprise normalization
    val normalizedMatches =
      extRepo.matchingRulesForUrl(
        "https://www.google.com/recaptcha/enterprise/bframe?v=test",
        requireAllFrames = true,
      )
    assertTrue(normalizedMatches.any { it.first.id == installed.id })

    // Credentialed CORS & chrome-extension:// URL interception for extension resources
    val onnxReq =
      fakeRequest(
        url = "chrome-extension://${installed.id}/models/yolo.onnx",
        method = "GET",
        headers = mapOf("Origin" to "https://www.google.com"),
      )
    val onnxResp = extHelper.maybeInterceptExtensionResource(onnxReq)
    assertNotNull(onnxResp)
    assertEquals("https://www.google.com", onnxResp!!.responseHeaders["Access-Control-Allow-Origin"])
    assertEquals("true", onnxResp.responseHeaders["Access-Control-Allow-Credentials"])
    assertEquals("application/octet-stream", onnxResp.mimeType)
    assertArrayEquals(byteArrayOf(0x08, 0x01, 0x12, 0x02), onnxResp.data.readBytes())

    val logs = mutableListOf<Pair<Int, String>>()
    extHelper.onExtensionLog = { s, m -> logs.add(s to m) }
    pageBridge.logMsg(3, installed.name, "Captcha frame injected on T4")
    assertTrue(logs.any { it.first == 3 && it.second.contains("Captcha frame injected on T4") })

    // Verify dynamic scripts + dynamic DNR redirect rules via UserExtBridge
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

    val dnrSpec =
      """
      {
        "addRules": [
          {
            "id": 99,
            "condition": {
              "regexFilter": "google\\.com/recaptcha/(api2|enterprise)/anchor",
              "resourceTypes": ["sub_frame"]
            },
            "action": {
              "type": "redirect",
              "redirect": {
                "transform": {
                  "queryTransform": {
                    "addOrReplaceParams": [{ "key": "hl", "value": "en" }]
                  }
                }
              }
            }
          }
        ]
      }
      """.trimIndent()
    solverBridge.updateDynamicRules(dnrSpec)
    assertEquals(1, JSONArray(solverBridge.getDynamicRulesJson()).length())
    val rewritten =
      extRepo.rewriteUrlForDnr(
        "https://www.google.com/recaptcha/enterprise/anchor?k=abc&hl=bn",
        "sub_frame",
        extHelper.getAllRuntimeDnrRules(),
      )
    assertTrue(rewritten.contains("hl=en"))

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

  @Test
  fun `captcha media audio exemption and native binary fetch work accurately`() {
    // Captcha audio & challenge assets must never be blocked when session media-block is active
    assertFalse(
      TabRuntimeBridge.isMediaRequestBlocked(
        "https://www.google.com/recaptcha/enterprise/payload/audio.mp3?p=123",
        mediaBlockingActive = true,
      )
    )
    assertFalse(
      TabRuntimeBridge.isMediaRequestBlocked(
        "https://assets.hcaptcha.com/challenge/clip.mp3",
        mediaBlockingActive = true,
      )
    )
    // Non-captcha generic video/audio remains blocked when session media blocking is enabled
    assertTrue(
      TabRuntimeBridge.isMediaRequestBlocked(
        "https://video.xx.fbcdn.net/v/promo.mp4",
        mediaBlockingActive = true,
      )
    )
    assertFalse(
      TabRuntimeBridge.isMediaRequestBlocked(
        "https://video.xx.fbcdn.net/v/promo.mp4",
        mediaBlockingActive = false,
      )
    )

    // Verify NativeHttpClient binary request & cookie jar roundtrip
    val payloadBytes = byteArrayOf(0x01, 0x02, 0x03, 0x7F.toByte())
    ServerSocket(0).use { server ->
      val port = server.localPort
      val t =
        thread {
          repeat(2) { idx ->
            server.accept().use { sock ->
              val input = sock.getInputStream()
              val headerBuf = ByteArrayOutputStream()
              var matchedEnd = false
              val window = IntArray(4)
              while (true) {
                val b = input.read()
                if (b == -1) break
                headerBuf.write(b)
                window[0] = window[1]
                window[1] = window[2]
                window[2] = window[3]
                window[3] = b
                if (window[0] == '\r'.code && window[1] == '\n'.code && window[2] == '\r'.code && window[3] == '\n'.code) {
                  matchedEnd = true
                  break
                }
              }
              val headerText = headerBuf.toString(Charsets.UTF_8.name())
              val contentLen =
                Regex("(?im)^Content-Length:\\s*(\\d+)")
                  .find(headerText)
                  ?.groupValues
                  ?.get(1)
                  ?.toIntOrNull() ?: 0
              val reqBody = ByteArray(contentLen)
              var read = 0
              while (read < contentLen) {
                val r = input.read(reqBody, read, contentLen - read)
                if (r <= 0) break
                read += r
              }
              val out = sock.getOutputStream()
              if (idx == 0) {
                val body = reqBody
                val resp =
                  ("HTTP/1.1 200 OK\r\n" +
                    "Content-Type: application/octet-stream\r\n" +
                    "Set-Cookie: sid=cap123; Path=/\r\n" +
                    "Content-Length: ${body.size}\r\n" +
                    "Connection: close\r\n\r\n").toByteArray()
                out.write(resp)
                out.write(body)
              } else {
                val cookieSeen = headerText.contains("sid=cap123")
                val body = (if (cookieSeen) "cookie_ok" else "no_cookie").toByteArray()
                val resp =
                  ("HTTP/1.1 200 OK\r\n" +
                    "Content-Type: text/plain\r\n" +
                    "Content-Length: ${body.size}\r\n" +
                    "Connection: close\r\n\r\n").toByteArray()
                out.write(resp)
                out.write(body)
              }
              out.flush()
            }
          }
        }

      val firstResp =
        NativeHttpClient.executeBytes(
          url = "http://127.0.0.1:$port/upload",
          method = "POST",
          headers = mapOf("Content-Type" to "application/octet-stream"),
          bodyBytes = payloadBytes,
        )
      assertEquals(200, firstResp.status)
      assertArrayEquals(payloadBytes, firstResp.bodyBytes)

      val secondResp =
        NativeHttpClient.execute(
          url = "http://127.0.0.1:$port/check",
          method = "GET",
          headers = emptyMap(),
          body = "",
        )
      assertEquals(200, secondResp.status)
      assertEquals("cookie_ok", secondResp.bodyText)
      t.join(3000)
    }
  }

  @Test
  fun `storage null roundtrip, spa frame preservation, dynamic rules, worker shims, and login failure recovery are properly configured`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val vaultRepo = VaultRepository(context)
    val extRepo = ExtensionRepository(context)
    val extHelper = ExtensionInjectionHelper(context, extRepo)
    val bridge = TabRuntimeBridge(context, vaultRepo, extHelper)

    val manifest =
      """
      {
        "manifest_version": 3,
        "name": "Solver Pro Test",
        "version": "2.0.0",
        "background": { "service_worker": "bg.js" },
        "content_scripts": [
          {
            "matches": ["https://www.google.com/recaptcha/enterprise/*"],
            "js": ["solver.js"],
            "run_at": "document_start",
            "all_frames": true
          }
        ]
      }
      """.trimIndent()
    val installed =
      extRepo.installFromBytes(
        buildTestZip(
          mapOf(
            "manifest.json" to manifest.toByteArray(),
            "bg.js" to "self.postMessage && console.log('bg');".toByteArray(),
            "solver.js" to "window.__capTest = true;".toByteArray(),
          )
        )
      ).getOrThrow()

    // 1. Bidirectional /recaptcha/enterprise <-> /api2 & google.com <-> recaptcha.net matching
    val api2Match =
      extRepo.matchingRulesForUrl(
        "https://www.recaptcha.net/recaptcha/api2/bframe?k=xyz",
        requireAllFrames = true,
      )
    assertTrue(api2Match.any { it.first.id == installed.id })

    // 2. storage.local null serialization roundtrip must return JSON null, not string "null"
    val extBridge = extHelper.UserExtBridge(installed.id)
    extBridge.storageSet("{\"apiKey\":null,\"enabled\":true,\"count\":5}")
    val fetched = JSONObject(extBridge.storageGet("[\"apiKey\",\"enabled\",\"count\"]"))
    assertTrue(fetched.isNull("apiKey"))
    assertTrue(fetched.getBoolean("enabled"))
    assertEquals(5L, fetched.getLong("count"))

    // 3. SPA URL updates (clearTrackedFrames = false) must NOT wipe active captcha iframe IDs
    val pageBridge = extHelper.createPageBridge()
    extHelper.updatePageUrl(1, "https://auth.meta.com/verify", clearTrackedFrames = true)
    pageBridge.registerFrameUrl(1, "https://www.google.com/recaptcha/enterprise/bframe?k=abc", false)
    // Simulate SPA visited-history update on same tab
    extHelper.updatePageUrl(1, "https://auth.meta.com/verify?step=2#challenge", clearTrackedFrames = false)
    val preservedFrames = JSONArray(extBridge.getAllFrames(1001))
    val preservedUrls = (0 until preservedFrames.length()).map { preservedFrames.getJSONObject(it).getString("url") }
    assertTrue(preservedUrls.contains("https://www.google.com/recaptcha/enterprise/bframe?k=abc"))
    // Full top-level navigation to another page clears old frames
    extHelper.updatePageUrl(1, "https://muse.ai/access", clearTrackedFrames = true)
    val clearedFrames = JSONArray(extBridge.getAllFrames(1001))
    val clearedUrls = (0 until clearedFrames.length()).map { clearedFrames.getJSONObject(it).getString("url") }
    assertFalse(clearedUrls.contains("https://www.google.com/recaptcha/enterprise/bframe?k=abc"))

    // 4. Verify background + content shims include chrome-extension:// rewrite, Worker hook without origin block,
    //    tabs.query URL/status filtering + getLastSenderSlot, webRequest listeners, and nativeFetch fallback
    val bgShim = extHelper.buildExtensionShimJs(installed, isBackground = true, slotIndex = -1)
    assertTrue(bgShim.contains("rewriteExtUrl"))
    assertFalse(bgShim.contains("location.origin !== ('https://ext-' + EXT_ID + '.local')"))
    assertTrue(bgShim.contains("self.XMLHttpRequest.prototype.open"))
    assertTrue(bgShim.contains("getLastSenderSlot"))
    assertTrue(bgShim.contains("webReqBeforeListeners"))
    assertTrue(bgShim.contains("window.__userExtDispatchWebRequest"))

    val contentShim = extHelper.buildExtensionShimJs(installed, isBackground = false, slotIndex = 2)
    assertTrue(contentShim.contains("__metaExtPageNetHooked"))
    assertTrue(contentShim.contains("G.nativeFetch"))
    assertTrue(contentShim.contains("window.__userExtResolveFrameFetch"))
    assertTrue(contentShim.contains("rewriteExtUrl"))

    // 5. Verify lastSenderSlots tracks messages sent from T2/T3/T4 so tabs.query prioritizes active solver tab
    assertEquals(-1, extBridge.getLastSenderSlot())
    pageBridge.sendToBackgroundFromFrame(installed.id, 2, "req_slot2", "{\"type\":\"solve\"}", "https://www.google.com/recaptcha/enterprise/bframe", false)
    assertEquals(2, extBridge.getLastSenderSlot())

    // 6. Verify webRequest dispatcher only targets captcha URLs cleanly without throwing
    extHelper.notifyWebRequestEvent(2, "https://www.google.com/recaptcha/enterprise/reload?k=abc", "xmlhttprequest", "onBeforeRequest")
    extHelper.notifyWebRequestEvent(2, "https://auth.meta.com/static/app.js", "script", "onBeforeRequest")

    // 7. Verify helpers.js & background.js contain Login failure detection & fast session reset
    val helpersJs = context.assets.open("ext/helpers.js").bufferedReader().use { it.readText() }
    val backgroundJs = context.assets.open("ext/background.js").bufferedReader().use { it.readText() }
    assertTrue(helpersJs.contains("onLoginFailure"))
    assertTrue(helpersJs.contains("your email address or password is incorrect"))
    assertTrue(backgroundJs.contains("LOGIN_FAILURE_RESET:"))
    assertTrue(backgroundJs.contains("emailSwitchCommitted"))

    extRepo.removeExtension(installed.id)
    bridge.destroyAll()
    extHelper.destroyAll()
  }

  private fun fakeRequest(
    url: String,
    method: String,
    headers: Map<String, String>,
  ): WebResourceRequest =
    object : WebResourceRequest {
      override fun getUrl(): Uri = Uri.parse(url)
      override fun isForMainFrame(): Boolean = false
      override fun isRedirect(): Boolean = false
      override fun hasGesture(): Boolean = false
      override fun getMethod(): String = method
      override fun getRequestHeaders(): Map<String, String> = headers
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
