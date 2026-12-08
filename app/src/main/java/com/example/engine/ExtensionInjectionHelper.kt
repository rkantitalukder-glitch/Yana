package com.example.engine

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.util.Base64
import android.util.Log
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.example.model.ContentScriptRule
import com.example.model.InstalledExtension
import com.example.storage.ExtensionRepository
import java.io.ByteArrayInputStream
import java.io.File
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

class ExtensionInjectionHelper(
  private val context: Context,
  private val extensionRepo: ExtensionRepository,
) {
  companion object {
    private const val TAG = "MetaCaptchaExt"
    const val DEFAULT_CHROME_UA =
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

    fun sanitizeChromeUserAgent(rawUa: String?): String {
      val cleaned =
        (rawUa ?: "")
          .replace("; wv)", ")")
          .replace("; wv;", ";")
          .replace(" wv", "")
          .replace(Regex("Version/\\d+\\.\\d+\\s*"), "")
          .replace(Regex("\\s{2,}"), " ")
          .trim()
      return if (cleaned.isNotBlank() && cleaned.contains("Chrome/", ignoreCase = true)) {
        cleaned
      } else {
        DEFAULT_CHROME_UA
      }
    }
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val extStorageDir = File(context.filesDir, "user_ext_storage").apply { mkdirs() }
  private val extStores = ConcurrentHashMap<String, ConcurrentHashMap<String, String>>()

  private val bgContainer = FrameLayout(context)
  private val bgWebViews = ConcurrentHashMap<String, WebView>()
  private val bgReadyFlags = ConcurrentHashMap<String, Boolean>()
  private val pendingBgMessages = ConcurrentHashMap<String, ConcurrentLinkedQueue<PendingBgMessage>>()
  private val offscreenWebViews = ConcurrentHashMap<String, WebView>()
  private val pageWebViewRefs = arrayOfNulls<WeakReference<WebView>>(4)
  private val pageUrlRefs = Array(4) { "about:blank" }
  private val pageStatusRefs = Array(4) { "complete" }
  private val slotUserAgents = Array(4) { DEFAULT_CHROME_UA }
  private val trackedFrames = Array(4) { ConcurrentHashMap<String, Boolean>() }
  private val dynamicContentScripts = ConcurrentHashMap<String, MutableList<Pair<String, ContentScriptRule>>>()
  private var activePopupRef: WeakReference<Pair<String, WebView>>? = null

  private data class PendingBgMessage(
    val slotIndex: Int,
    val reqId: String,
    val msgJson: String,
    val senderUrl: String = "",
    val isTopFrame: Boolean = true,
  )

  private data class PendingDispatch(
    val extId: String,
    val slotIndex: Int,
    val remaining: AtomicInteger,
    val resolved: AtomicBoolean = AtomicBoolean(false),
  )

  private val pendingDispatches = ConcurrentHashMap<String, PendingDispatch>()
  private val resolvedPageReplies = ConcurrentHashMap<String, String>()
  private val pendingTabReplies = ConcurrentHashMap<String, Pair<String, Int>>()
  private val pendingFrameResults = ConcurrentHashMap<String, String>()
  private val pendingExecuteCallbacks = ConcurrentHashMap<String, (String) -> Unit>()
  private val execSeq = AtomicInteger(1)

  var onExtensionLog: ((slotIndex: Int, message: String) -> Unit)? = null

  fun getBackgroundContainer(): FrameLayout = bgContainer

  fun registerPageWebView(slotIndex: Int, webView: WebView?) {
    if (slotIndex in pageWebViewRefs.indices) {
      pageWebViewRefs[slotIndex] = if (webView != null) WeakReference(webView) else null
      if (webView == null) {
        pageUrlRefs[slotIndex] = "about:blank"
        pageStatusRefs[slotIndex] = "complete"
        trackedFrames[slotIndex].clear()
      }
    }
  }

  fun updatePageUrl(slotIndex: Int, url: String) {
    if (slotIndex in pageUrlRefs.indices && url.isNotBlank()) {
      if (pageUrlRefs[slotIndex] != url) {
        trackedFrames[slotIndex].clear()
      }
      pageUrlRefs[slotIndex] = url
      trackedFrames[slotIndex][url] = true
    }
  }

  fun updatePageStatus(slotIndex: Int, status: String) {
    if (slotIndex in pageStatusRefs.indices && status.isNotBlank()) {
      pageStatusRefs[slotIndex] = status
    }
  }

  fun updateSlotUserAgent(slotIndex: Int, userAgent: String) {
    if (slotIndex in slotUserAgents.indices && userAgent.isNotBlank()) {
      slotUserAgents[slotIndex] = sanitizeChromeUserAgent(userAgent)
    }
  }

  fun createPageBridge(): UserExtGlobalPageBridge = UserExtGlobalPageBridge()

  @SuppressLint("SetJavaScriptEnabled")
  fun syncBackgroundRunners() {
    val active =
      extensionRepo.extensions.value.filter {
        it.enabled && (it.backgroundScripts.isNotEmpty() || !it.backgroundPage.isNullOrBlank())
      }
    val activeIds = active.map { it.id }.toSet()

    for (existingId in bgWebViews.keys.toList()) {
      if (existingId !in activeIds) {
        bgReadyFlags.remove(existingId)
        pendingBgMessages.remove(existingId)
        bgWebViews.remove(existingId)?.let { wv ->
          bgContainer.removeView(wv)
          runCatching {
            wv.stopLoading()
            wv.destroy()
          }
        }
        closeOffscreenWebView(existingId)
      }
    }

    for (ext in active) {
      if (bgWebViews.containsKey(ext.id)) continue
      runCatching {
        bgReadyFlags[ext.id] = false
        val wv = createWorkerContextWebView(ext, markBgReadyOnFinish = true)
        bgWebViews[ext.id] = wv
        bgContainer.addView(wv, FrameLayout.LayoutParams(1, 1))

        val shimTag = "<script>${safeInlineScript(buildExtensionShimJs(ext, isBackground = true, slotIndex = -1))}</script>"
        val bgPage = ext.backgroundPage
        val (baseUrl, html) =
          if (!bgPage.isNullOrBlank()) {
            val rawPage =
              extensionRepo.readExtensionFile(ext, bgPage).orEmpty()
                .replace(
                  Regex("<meta[^>]*http-equiv\\s*=\\s*[\"']?Content-Security-Policy[\"']?[^>]*>", RegexOption.IGNORE_CASE),
                  "",
                )
            val headRegex = Regex("<head(?:\\s[^>]*)?>", RegexOption.IGNORE_CASE)
            val headMatch = headRegex.find(rawPage)
            val patched =
              if (headMatch != null) {
                rawPage.replaceRange(headMatch.range, "${headMatch.value}$shimTag")
              } else {
                "$shimTag$rawPage"
              }
            "https://ext-${ext.id}.local/${bgPage.trimStart('/')}" to patched
          } else {
            val scriptsHtml =
              ext.backgroundScripts.joinToString("\n") { rel ->
                val cleanRel = rel.trimStart('/').removePrefix("./")
                val js = extensionRepo.readExtensionFile(ext, cleanRel).orEmpty()
                val looksLikeModule =
                  ext.backgroundModule ||
                    Regex("(?m)^\\s*(?:import\\s+(?:[\\w*{]|['\"])|export\\s+(?:default|const|let|var|function|class|\\{|\\*))")
                      .containsMatchIn(js)
                if (looksLikeModule) {
                  "<script type=\"module\" src=\"https://ext-${ext.id}.local/$cleanRel\"></script>"
                } else {
                  "<script src=\"https://ext-${ext.id}.local/$cleanRel\"></script>"
                }
              }
            val generated =
              """
              <!DOCTYPE html><html><head><meta charset="utf-8">
              $shimTag
              </head><body>
              $scriptsHtml
              </body></html>
              """.trimIndent()
            "https://ext-${ext.id}.local/background.html" to generated
          }

        wv.loadDataWithBaseURL(baseUrl, html, "text/html", "UTF-8", null)
        onExtensionLog?.invoke(0, "[Ext:${ext.name}] Background runtime started")
      }
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun createWorkerContextWebView(
    ext: InstalledExtension,
    markBgReadyOnFinish: Boolean = false,
  ): WebView {
    return WebView(context).apply {
      setLayerType(View.LAYER_TYPE_SOFTWARE, null)
      setBackgroundColor(0x00000000)
      if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        runCatching {
          val workerProfile = ProfileStore.getInstance().getOrCreateProfile("meta_workers")
          WebViewCompat.setProfile(this, workerProfile.name)
        }
      }
      settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        databaseEnabled = true
        allowContentAccess = true
        allowFileAccess = true
        cacheMode = WebSettings.LOAD_NO_CACHE
        mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        javaScriptCanOpenWindowsAutomatically = true
        setSupportMultipleWindows(true)
        mediaPlaybackRequiresUserGesture = false
        userAgentString = sanitizeChromeUserAgent(userAgentString)
      }
      addJavascriptInterface(UserExtBridge(ext.id), "__UserExtBridge")
      webChromeClient =
        object : WebChromeClient() {
          override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
            val msg = consoleMessage.message().orEmpty()
            val level = consoleMessage.messageLevel()
            if (level == ConsoleMessage.MessageLevel.ERROR) {
              Log.e(TAG, "[Ext:${ext.name}] $msg (line ${consoleMessage.lineNumber()})")
              onExtensionLog?.invoke(
                0,
                "[Ext:${ext.name}] $msg (line ${consoleMessage.lineNumber()})",
              )
            } else if (
              msg.contains("[Meta", ignoreCase = true) ||
                msg.contains("captcha", ignoreCase = true) ||
                msg.contains("solver", ignoreCase = true) ||
                msg.contains("[Ext", ignoreCase = true)
            ) {
              Log.d(TAG, "[Ext:${ext.name}] $msg")
              onExtensionLog?.invoke(0, "[Ext:${ext.name}] $msg")
            }
            return super.onConsoleMessage(consoleMessage)
          }
        }
      webViewClient =
        object : WebViewClient() {
          override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
          ): WebResourceResponse? {
            return maybeInterceptExtensionResource(request)
          }

          override fun onPageFinished(view: WebView, url: String?) {
            super.onPageFinished(view, url)
            if (markBgReadyOnFinish) {
              view.postDelayed(
                {
                  if (bgWebViews[ext.id] === view && bgReadyFlags[ext.id] != true) {
                    bgReadyFlags[ext.id] = true
                    flushPendingBgMessages(ext.id)
                    onExtensionLog?.invoke(0, "[Ext:${ext.name}] Background ready")
                  }
                },
                80L,
              )
            }
          }

          override fun onRenderProcessGone(
            view: WebView,
            detail: RenderProcessGoneDetail,
          ): Boolean {
            onExtensionLog?.invoke(
              0,
              "[Ext:${ext.name}] Background worker renderer restarted (didCrash=${detail.didCrash()})",
            )
            bgContainer.post {
              if (bgWebViews[ext.id] === view) {
                bgWebViews.remove(ext.id)
                bgReadyFlags[ext.id] = false
                bgContainer.removeView(view)
                runCatching { view.destroy() }
                syncBackgroundRunners()
              } else if (offscreenWebViews[ext.id] === view) {
                offscreenWebViews.remove(ext.id)
                bgContainer.removeView(view)
                runCatching { view.destroy() }
              }
            }
            return true
          }
        }
    }
  }

  private fun openOffscreenWebView(extId: String, relUrl: String) {
    val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId } ?: return
    bgContainer.post {
      closeOffscreenWebView(extId)
      runCatching {
        val cleanRel = Uri.decode(relUrl.substringAfter("ext-$extId.local/", relUrl)).trimStart('/').removePrefix("./")
        val rawHtml =
          extensionRepo.readExtensionFile(ext, cleanRel).orEmpty()
            .replace(
              Regex("<meta[^>]*http-equiv\\s*=\\s*[\"']?Content-Security-Policy[\"']?[^>]*>", RegexOption.IGNORE_CASE),
              "",
            )
        val shimTag = "<script>${safeInlineScript(buildExtensionShimJs(ext, isBackground = true, slotIndex = -1))}</script>"
        val headRegex = Regex("<head(?:\\s[^>]*)?>", RegexOption.IGNORE_CASE)
        val headMatch = headRegex.find(rawHtml)
        val patched =
          if (headMatch != null) {
            rawHtml.replaceRange(headMatch.range, "${headMatch.value}$shimTag")
          } else {
            "$shimTag$rawHtml"
          }
        val offWv = createWorkerContextWebView(ext)
        offscreenWebViews[extId] = offWv
        bgContainer.addView(offWv, FrameLayout.LayoutParams(1, 1))
        offWv.loadDataWithBaseURL("https://ext-$extId.local/$cleanRel", patched, "text/html", "UTF-8", null)
        onExtensionLog?.invoke(0, "[Ext:${ext.name}] Offscreen document loaded ($cleanRel)")
      }
    }
  }

  private fun closeOffscreenWebView(extId: String) {
    offscreenWebViews.remove(extId)?.let { wv ->
      bgContainer.post {
        bgContainer.removeView(wv)
        runCatching {
          wv.stopLoading()
          wv.destroy()
        }
      }
    }
  }

  fun maybeInterceptExtensionResource(request: WebResourceRequest): WebResourceResponse? {
    val uri = request.url ?: return null
    val host = uri.host?.lowercase(Locale.US) ?: return null
    if (!host.startsWith("ext-") || !host.endsWith(".local")) return null

    val corsHeaders =
      mapOf(
        "Access-Control-Allow-Origin" to "*",
        "Access-Control-Allow-Methods" to "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers" to "*",
        "Cross-Origin-Resource-Policy" to "cross-origin",
      )
    if (request.method.equals("OPTIONS", ignoreCase = true)) {
      return WebResourceResponse("text/plain", "utf-8", 204, "No Content", corsHeaders, ByteArrayInputStream(ByteArray(0)))
    }

    val extId = host.removePrefix("ext-").removeSuffix(".local")
    val ext = extensionRepo.extensions.value.firstOrNull { it.id.equals(extId, ignoreCase = true) } ?: return null
    val relPath = uri.path?.trimStart('/').orEmpty()
    if (relPath.isBlank()) return null

    val bytes = extensionRepo.readExtensionBytes(ext, relPath) ?: return null
    val mime = guessMimeType(relPath)
    val encoding = if (mime.startsWith("text/") || mime == "application/javascript" || mime == "application/json") "UTF-8" else null
    return WebResourceResponse(mime, encoding, 200, "OK", corsHeaders, ByteArrayInputStream(bytes))
  }

  fun buildDocumentStartFrameBootstrapJs(slotIndex: Int): String {
    return """
      (function(){
        if (window.__metaCaptchaFrameBootstrap) return;
        window.__metaCaptchaFrameBootstrap = true;
        window.__metaSlotIndex = $slotIndex;
        var isTop = false;
        try { isTop = (window === window.top); } catch(e) { isTop = false; }
        var frameUrl = '';
        try { frameUrl = String(location.href || ''); } catch(e) {}
        var G = window.__UserExtGlobalBridge;
        if (G && typeof G.registerFrameUrl === 'function' && frameUrl && frameUrl !== 'about:blank') {
          try { G.registerFrameUrl($slotIndex, frameUrl, isTop); } catch(e){}
        }

        var clickElSafe = function(el) {
          if (!el) return false;
          try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch(_) {}
          try {
            var opts = { bubbles: true, cancelable: true, view: window };
            if (typeof PointerEvent === 'function') {
              el.dispatchEvent(new PointerEvent('pointerdown', opts));
              el.dispatchEvent(new PointerEvent('pointerup', opts));
            }
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
            el.dispatchEvent(new MouseEvent('click', opts));
            if (typeof el.click === 'function') el.click();
            return true;
          } catch(e) {
            return false;
          }
        };

        window.__metaCaptchaDomBridge = {
          slotIndex: $slotIndex,
          isTop: isTop,
          clickSelector: function(selector) {
            try {
              var el = document.querySelector(selector);
              if (el) return clickElSafe(el);
            } catch(e){}
            return false;
          },
          querySelectorInfo: function(selector) {
            try {
              var el = document.querySelector(selector);
              if (!el) return null;
              var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
              return {
                tag: el.tagName,
                id: el.id || '',
                text: (el.innerText || el.textContent || '').trim().slice(0, 120),
                rect: r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null
              };
            } catch(e) { return null; }
          },
          clickInFrames: function(selector) {
            var localHit = window.__metaCaptchaDomBridge.clickSelector(selector);
            var cmdId = 'cmd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
            if (G && typeof G.dispatchCrossFrameDomAction === 'function') {
              try { G.dispatchCrossFrameDomAction($slotIndex, 'clickSelector', String(selector || ''), cmdId); } catch(e){}
            }
            return localHit;
          }
        };

        window.addEventListener('message', function(ev) {
          var d = ev && ev.data;
          if (!d) return;
          if (d.__metaExtExecCmd) {
            var res = null;
            try {
              if (d.action === 'clickSelector' && d.selector) {
                res = { clicked: window.__metaCaptchaDomBridge.clickSelector(d.selector), url: frameUrl };
              } else if (d.action === 'querySelector' && d.selector) {
                res = window.__metaCaptchaDomBridge.querySelectorInfo(d.selector);
              } else if (d.action === 'evalFunc' && d.funcStr) {
                var fn = eval('(' + d.funcStr + ')');
                var args = d.args || [];
                res = fn.apply(window, args);
              }
            } catch(e) {
              res = { error: String(e && e.message || e) };
            }
            Promise.resolve(res).then(function(resolvedVal) {
              if (d.cmdId && G && typeof G.reportFrameCommandResult === 'function') {
                try { G.reportFrameCommandResult(String(d.cmdId), frameUrl, JSON.stringify(resolvedVal === undefined ? null : resolvedVal)); } catch(e){}
              }
              if (d.execId && ev.source && typeof ev.source.postMessage === 'function') {
                try {
                  ev.source.postMessage({
                    __metaExtExecReply: true,
                    execId: d.execId,
                    frameUrl: frameUrl,
                    result: resolvedVal === undefined ? null : resolvedVal
                  }, '*');
                } catch(e){}
              }
            }, function(){});
            for (var i = 0; i < window.frames.length; i++) {
              try { window.frames[i].postMessage(d, '*'); } catch(e){}
            }
          } else if (d.__metaExtForward) {
            if (d.__metaExtForward === 'reinit') {
              try {
                if (typeof window.__userExtReinitCaptcha === 'function') {
                  window.__userExtReinitCaptcha(frameUrl);
                }
              } catch(e){}
            }
            for (var k = 0; k < window.frames.length; k++) {
              try { window.frames[k].postMessage(d, '*'); } catch(e){}
            }
          }
        });

        if (frameUrl && (frameUrl.indexOf('recaptcha') >= 0 || frameUrl.indexOf('hcaptcha') >= 0 || frameUrl.indexOf('turnstile') >= 0 || frameUrl.indexOf('challenges.cloudflare') >= 0)) {
          console.log('[MetaCaptcha] Captcha frame bootstrap ready on T' + (${slotIndex} + 1) + ' (top=' + isTop + '): ' + frameUrl);
        }
      })();
    """.trimIndent()
  }

  private fun matchingDynamicRulesForUrl(
    url: String,
    runAtFilter: String? = null,
    requireAllFrames: Boolean = false,
  ): List<Pair<InstalledExtension, ContentScriptRule>> {
    if (!url.startsWith("http://") && !url.startsWith("https://")) return emptyList()
    val out = mutableListOf<Pair<InstalledExtension, ContentScriptRule>>()
    for (ext in extensionRepo.extensions.value) {
      if (!ext.enabled) continue
      val dynList = dynamicContentScripts[ext.id] ?: continue
      for ((_, rule) in dynList.toList()) {
        if (requireAllFrames && !rule.allFrames) continue
        if (runAtFilter != null) {
          val nr = rule.runAt.trim().lowercase(Locale.US)
          val nt = runAtFilter.trim().lowercase(Locale.US)
          val okRun =
            when (nt) {
              "document_start" -> nr == "document_start"
              "document_idle" -> nr != "document_start"
              else -> nr == nt
            }
          if (!okRun) continue
        }
        val included = rule.matches.any { ExtensionRepository.matchGlobPattern(it, url) }
        val excluded = rule.excludeMatches.any { ExtensionRepository.matchGlobPattern(it, url) }
        if (included && !excluded) {
          out.add(ext to rule)
        }
      }
    }
    return out
  }

  fun notifyTabNavigationEvent(
    slotIndex: Int,
    tabId: Int,
    status: String,
    url: String,
    navStage: String,
  ) {
    if (slotIndex !in 0..3 || url.isBlank()) return
    updatePageStatus(slotIndex, status)
    val changeInfo =
      JSONObject().apply {
        put("status", status)
        put("url", url)
      }
    val tabObj =
      JSONObject().apply {
        put("id", tabId)
        put("index", slotIndex)
        put("windowId", 1)
        put("active", true)
        put("status", status)
        put("url", url)
      }
    val navDetails =
      JSONObject().apply {
        put("tabId", tabId)
        put("url", url)
        put("frameId", 0)
        put("parentFrameId", -1)
        put("timeStamp", System.currentTimeMillis())
      }
    val js =
      """
      (function(){
        if (window.__userExtDispatchTabEvent) {
          window.__userExtDispatchTabEvent($tabId, ${JSONObject.quote(changeInfo.toString())}, ${JSONObject.quote(tabObj.toString())}, ${JSONObject.quote(navStage)}, ${JSONObject.quote(navDetails.toString())});
        }
      })();
      """.trimIndent()
    for (wv in bgWebViews.values) {
      wv.post { wv.evaluateJavascript(js, null) }
    }
    for (wv in offscreenWebViews.values) {
      wv.post { wv.evaluateJavascript(js, null) }
    }
  }

  fun reinitializeCaptchaSolvers(webView: WebView, url: String, slotIndex: Int) {
    if (!url.startsWith("http")) return
    val activeCount = extensionRepo.extensions.value.count { it.enabled }
    val reinitJs =
      """
      (function(){
        try {
          if (typeof window.__userExtReinitCaptcha === 'function') {
            window.__userExtReinitCaptcha(${JSONObject.quote(url)});
          }
          var ev = new CustomEvent('metaExtPageFinished', { detail: { url: ${JSONObject.quote(url)}, slot: $slotIndex } });
          window.dispatchEvent(ev);
          document.dispatchEvent(ev);
          for (var i = 0; i < window.frames.length; i++) {
            try {
              window.frames[i].postMessage({ __metaExtForward: 'reinit', url: ${JSONObject.quote(url)} }, '*');
            } catch(e){}
          }
          if ($activeCount > 0) {
            console.log('[MetaCaptcha] onPageFinished re-init dispatched on T' + (${slotIndex} + 1) + ' (' + ${JSONObject.quote(url)} + '), frames=' + window.frames.length);
          }
        } catch(e){}
      })();
      """.trimIndent()
    webView.post { webView.evaluateJavascript(reinitJs, null) }
  }

  fun injectMatchingScripts(webView: WebView, url: String, runAt: String, slotIndex: Int) {
    val matches =
      (extensionRepo.matchingRulesForUrl(url, runAtFilter = runAt) +
        matchingDynamicRulesForUrl(url, runAtFilter = runAt))
        .distinctBy { it.first.id to it.second }
    if (matches.isEmpty()) return

    val groupedByExt = matches.groupBy { it.first }
    for ((ext, rules) in groupedByExt) {
      val cssList = rules.flatMap { it.second.cssFiles }.distinct()
      val jsList = rules.flatMap { it.second.jsFiles }.distinct()
      if (cssList.isEmpty() && jsList.isEmpty()) continue

      val shimAndCss = StringBuilder()
      shimAndCss.append(buildDocumentStartFrameBootstrapJs(slotIndex)).append("\n")
      shimAndCss.append(buildExtensionShimJs(ext, isBackground = false, slotIndex = slotIndex)).append("\n")
      if (cssList.isNotEmpty()) {
        shimAndCss.append("(function(){\n")
        for (cssRel in cssList) {
          val css = extensionRepo.readExtensionFile(ext, cssRel) ?: continue
          val safeCssKey = "${ext.id}_${cssRel}".replace(Regex("[^a-zA-Z0-9_]"), "_")
          shimAndCss.append(
            """
            try {
              if (!document.getElementById('__userExtCss_$safeCssKey')) {
                var s = document.createElement('style');
                s.id = '__userExtCss_$safeCssKey';
                s.textContent = ${JSONObject.quote(css)};
                (document.head || document.documentElement).appendChild(s);
              }
            } catch(e){}
            """.trimIndent()
          ).append("\n")
        }
        shimAndCss.append("})();")
      }
      webView.evaluateJavascript(shimAndCss.toString(), null)

      // Execute each content script directly via evaluateJavascript (never eval()) so strict site CSP
      // without 'unsafe-eval' (e.g. auth.meta.com) cannot block extension scripts, keyed by URL
      // so SPA navigations / new pages re-initialize cleanly without duplicating on the same page.
      for (jsRel in jsList) {
        val cleanRel = jsRel.trimStart('/').removePrefix("./")
        val rawJs = extensionRepo.readExtensionFile(ext, cleanRel) ?: continue
        val looksLikeModule =
          Regex("(?m)^\\s*(?:import\\s+(?:[\\w*{]|['\"])|export\\s+(?:default|const|let|var|function|class|\\{|\\*))")
            .containsMatchIn(rawJs)
        val safeJsKey = "${ext.id}_${cleanRel}".replace(Regex("[^a-zA-Z0-9_]"), "_")
        if (looksLikeModule) {
          val modScript =
            """
            (function(){
              var runKey = '__userExtRan_$safeJsKey';
              var curUrl = String(location.href || '');
              if (window[runKey] === curUrl) return;
              window[runKey] = curUrl;
              if (window['__metaExtChrome_' + ${JSONObject.quote(ext.id)}]) {
                window.chrome = window['__metaExtChrome_' + ${JSONObject.quote(ext.id)}];
                window.browser = window.chrome;
              }
              var s = document.createElement('script');
              s.type = 'module';
              s.src = ${JSONObject.quote("https://ext-${ext.id}.local/$cleanRel")};
              (document.head || document.documentElement).appendChild(s);
              console.log('[MetaCaptcha] Module script injected on T' + (${slotIndex} + 1) + ': ' + ${JSONObject.quote(cleanRel)});
            })();
            """.trimIndent()
          webView.evaluateJavascript(modScript, null)
        } else {
          val sanitizedJs = rawJs.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
          val directScript =
            """
            (function(){
              var runKey = '__userExtRan_$safeJsKey';
              var curUrl = String(location.href || '');
              if (window[runKey] === curUrl) return;
              window[runKey] = curUrl;
              if (window['__metaExtChrome_' + ${JSONObject.quote(ext.id)}]) {
                window.chrome = window['__metaExtChrome_' + ${JSONObject.quote(ext.id)}];
                window.browser = window.chrome;
              }
              try {
                console.log('[MetaCaptcha] Running content script on T' + (${slotIndex} + 1) + ' (' + ${JSONObject.quote(runAt)} + '): ' + ${JSONObject.quote(cleanRel)});
            $sanitizedJs
              } catch(e) {
                try {
                  if (window.__UserExtGlobalBridge && window.__UserExtGlobalBridge.logMsg) {
                    window.__UserExtGlobalBridge.logMsg($slotIndex, ${JSONObject.quote(ext.name)}, 'Content script error ($cleanRel): ' + (e && e.message || e));
                  }
                } catch(_){}
              }
            })();
            """.trimIndent()
          webView.evaluateJavascript(directScript, null)
        }
      }
    }
  }

  fun maybeInterceptSubframeForExtensions(
    request: WebResourceRequest,
    cookieManager: CookieManager,
    slotIndex: Int,
  ): WebResourceResponse? {
    if (request.isForMainFrame) return null
    if (!request.method.equals("GET", ignoreCase = true)) return null
    val url = request.url?.toString().orEmpty()
    val accept = request.requestHeaders["Accept"] ?: request.requestHeaders["accept"] ?: ""
    val secFetchDest = request.requestHeaders["Sec-Fetch-Dest"] ?: request.requestHeaders["sec-fetch-dest"] ?: ""
    val lower = url.lowercase(Locale.US)
    val pathOnly = (request.url?.path ?: "").lowercase(Locale.US)

    val isNonDocSubresource =
      pathOnly.endsWith(".js") ||
        pathOnly.endsWith(".mjs") ||
        pathOnly.endsWith(".css") ||
        pathOnly.endsWith(".png") ||
        pathOnly.endsWith(".jpg") ||
        pathOnly.endsWith(".jpeg") ||
        pathOnly.endsWith(".gif") ||
        pathOnly.endsWith(".webp") ||
        pathOnly.endsWith(".svg") ||
        pathOnly.endsWith(".woff") ||
        pathOnly.endsWith(".woff2") ||
        pathOnly.endsWith(".wasm") ||
        pathOnly.contains("/recaptcha/api2/payload") ||
        pathOnly.contains("/recaptcha/enterprise/payload") ||
        pathOnly.contains("/recaptcha/api2/reload") ||
        pathOnly.contains("/recaptcha/enterprise/reload") ||
        pathOnly.contains("/recaptcha/api2/userverify") ||
        pathOnly.contains("/recaptcha/enterprise/userverify") ||
        pathOnly.contains("/recaptcha/api2/clr") ||
        pathOnly.contains("/recaptcha/enterprise/clr") ||
        pathOnly.contains("/recaptcha/api2/replaceimage") ||
        pathOnly.contains("/recaptcha/enterprise/replaceimage") ||
        pathOnly.contains("/recaptcha/api2/log") ||
        pathOnly.contains("/recaptcha/enterprise/log") ||
        pathOnly.contains("/recaptcha/api2/webworker") ||
        pathOnly.contains("/recaptcha/enterprise/webworker")
    if (isNonDocSubresource) return null

    val isDocPath =
      pathOnly.contains("/recaptcha/") ||
        lower.contains("recaptcha.net/recaptcha") ||
        lower.contains("fbsbx.com/captcha") ||
        lower.contains("facebook.com/captcha") ||
        lower.contains("meta.com/captcha") ||
        lower.contains("hcaptcha.com") ||
        lower.contains("challenges.cloudflare.com") ||
        lower.contains("arkoselabs.com") ||
        lower.contains("funcaptcha.com") ||
        lower.contains("geetest.com")
    val looksHtml =
      accept.contains("text/html", ignoreCase = true) ||
        secFetchDest.equals("iframe", ignoreCase = true) ||
        secFetchDest.equals("frame", ignoreCase = true) ||
        isDocPath
    if (!looksHtml) return null

    val fetchUrl = extensionRepo.rewriteUrlForDnr(url, "sub_frame")
    val allFrameRules =
      (extensionRepo.matchingRulesForUrl(fetchUrl, runAtFilter = null, requireAllFrames = true) +
        extensionRepo.matchingRulesForUrl(url, runAtFilter = null, requireAllFrames = true) +
        matchingDynamicRulesForUrl(fetchUrl, runAtFilter = null, requireAllFrames = true) +
        matchingDynamicRulesForUrl(url, runAtFilter = null, requireAllFrames = true))
        .distinctBy { it.first.id to it.second }
    val enabledExtensions = extensionRepo.extensions.value.filter { it.enabled }
    if (allFrameRules.isEmpty() && (!isDocPath || enabledExtensions.isEmpty())) return null

    return runCatching {
      val reqBuilder = Request.Builder().url(fetchUrl)
      var hasUa = false
      var hasLang = false
      var hasAccept = false
      for ((k, v) in request.requestHeaders) {
        if (
          !k.equals("Accept-Encoding", ignoreCase = true) &&
            !k.equals("Host", ignoreCase = true) &&
            !k.equals("Content-Length", ignoreCase = true) &&
            !k.equals("Connection", ignoreCase = true)
        ) {
          if (k.equals("User-Agent", ignoreCase = true)) hasUa = true
          if (k.equals("Accept-Language", ignoreCase = true)) hasLang = true
          if (k.equals("Accept", ignoreCase = true)) hasAccept = true
          runCatching { reqBuilder.header(k, v) }
        }
      }
      if (!hasUa) {
        val fallbackUa =
          slotUserAgents.getOrNull(slotIndex)?.takeIf { it.isNotBlank() }
            ?: DEFAULT_CHROME_UA
        reqBuilder.header("User-Agent", fallbackUa)
      }
      if (!hasLang) {
        reqBuilder.header("Accept-Language", "en-US,en;q=0.9")
      }
      if (!hasAccept) {
        reqBuilder.header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
      }
      val cookieHeader =
        cookieManager.getCookie(fetchUrl)?.takeIf { it.isNotBlank() }
          ?: cookieManager.getCookie(url)
      if (!cookieHeader.isNullOrBlank()) {
        runCatching { reqBuilder.header("Cookie", cookieHeader) }
      }
      val frameCookieJar =
        object : CookieJar {
          override fun loadForRequest(url: HttpUrl): List<Cookie> {
            val raw = cookieManager.getCookie(url.toString()).orEmpty()
            if (raw.isBlank()) return emptyList()
            return raw.split(";").mapNotNull { part ->
              val trimmed = part.trim()
              val eq = trimmed.indexOf('=')
              if (eq <= 0) return@mapNotNull null
              val name = trimmed.substring(0, eq).trim()
              val value = trimmed.substring(eq + 1).trim()
              if (name.isEmpty()) return@mapNotNull null
              runCatching {
                Cookie.Builder()
                  .name(name)
                  .value(value)
                  .domain(url.host)
                  .path("/")
                  .build()
              }.getOrNull()
            }
          }

          override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            val u = url.toString()
            for (c in cookies) {
              runCatching { cookieManager.setCookie(u, c.toString()) }
            }
          }
        }
      NativeHttpClient.client
        .newBuilder()
        .cookieJar(frameCookieJar)
        .build()
        .newCall(reqBuilder.build())
        .execute()
        .use { resp ->
        val finalUrl = resp.request.url.toString()
        for (sc in resp.headers("Set-Cookie")) {
          if (sc.isNotBlank()) {
            cookieManager.setCookie(url, sc)
            if (fetchUrl != url) cookieManager.setCookie(fetchUrl, sc)
            if (finalUrl != fetchUrl && finalUrl != url) cookieManager.setCookie(finalUrl, sc)
          }
        }
        val contentType = resp.header("Content-Type").orEmpty()
        if (!resp.isSuccessful || !contentType.contains("text/html", ignoreCase = true)) {
          if (isDocPath) {
            onExtensionLog?.invoke(
              slotIndex,
              "[ExtFrame] Skipped ${Uri.parse(fetchUrl).path ?: fetchUrl}: HTTP ${resp.code} ($contentType)",
            )
          }
          return@use null
        }
        val rawHtml = resp.body?.string() ?: return@use null
        // Strip meta CSP if present so extension captcha solver scripts & WASM can execute inside iframe
        val html =
          rawHtml.replace(
            Regex("<meta[^>]*http-equiv\\s*=\\s*[\"']?Content-Security-Policy[\"']?[^>]*>", RegexOption.IGNORE_CASE),
            "",
          )

        val startPayload = StringBuilder()
        val idlePayload = StringBuilder()

        startPayload.append("<script>").append(safeInlineScript(buildDocumentStartFrameBootstrapJs(slotIndex))).append("</script>")

        if (allFrameRules.isEmpty() && isDocPath) {
          for (ext in enabledExtensions) {
            startPayload.append("<script>").append(safeInlineScript(buildExtensionShimJs(ext, isBackground = false, slotIndex = slotIndex))).append("</script>")
          }
        }

        for ((ext, rules) in allFrameRules.groupBy { it.first }) {
          val startRules = rules.filter { it.second.runAt.trim().equals("document_start", ignoreCase = true) }
          val idleRules = rules.filter { !it.second.runAt.trim().equals("document_start", ignoreCase = true) }

          if (startRules.isNotEmpty()) {
            startPayload.append(
              buildSubframeExternalBlock(
                ext = ext,
                cssFiles = startRules.flatMap { it.second.cssFiles }.distinct(),
                jsFiles = startRules.flatMap { it.second.jsFiles }.distinct(),
                slotIndex = slotIndex,
                defer = false,
              )
            )
          }
          if (idleRules.isNotEmpty()) {
            idlePayload.append(
              buildSubframeExternalBlock(
                ext = ext,
                cssFiles = idleRules.flatMap { it.second.cssFiles }.distinct(),
                jsFiles = idleRules.flatMap { it.second.jsFiles }.distinct(),
                slotIndex = slotIndex,
                defer = true,
              )
            )
          }
          Log.d(TAG, "[Ext:${ext.name}] Active in frame on T${slotIndex + 1}: $fetchUrl")
          onExtensionLog?.invoke(slotIndex, "[Ext:${ext.name}] Active in frame: ${Uri.parse(fetchUrl).path ?: fetchUrl}")
        }

        var modified = html
        if (startPayload.isNotEmpty()) {
          val headRegex = Regex("<head(?:\\s[^>]*)?>", RegexOption.IGNORE_CASE)
          val headMatch = headRegex.find(modified)
          modified =
            if (headMatch != null) {
              modified.replaceRange(headMatch.range, "${headMatch.value}$startPayload")
            } else {
              "$startPayload$modified"
            }
        }
        if (idlePayload.isNotEmpty()) {
          val bodyRegex = Regex("</body\\s*>", RegexOption.IGNORE_CASE)
          val bodyMatch = bodyRegex.findAll(modified).lastOrNull()
          modified =
            if (bodyMatch != null) {
              modified.replaceRange(bodyMatch.range, "$idlePayload${bodyMatch.value}")
            } else {
              "$modified$idlePayload"
            }
        }

        WebResourceResponse(
          "text/html",
          "UTF-8",
          200,
          "OK",
          mapOf("Access-Control-Allow-Origin" to "*"),
          ByteArrayInputStream(modified.toByteArray(Charsets.UTF_8)),
        )
      }
    }.onFailure { t ->
      onExtensionLog?.invoke(slotIndex, "[ExtFrame] Error loading subframe: ${t.message}")
    }.getOrNull()
  }

  private fun safeInlineScript(js: String): String =
    js.replace("</script", "<\\/script", ignoreCase = true)

  private fun buildSubframeExternalBlock(
    ext: InstalledExtension,
    cssFiles: List<String>,
    jsFiles: List<String>,
    slotIndex: Int,
    defer: Boolean,
  ): String = buildString {
    append("<script>")
    append(safeInlineScript(buildExtensionShimJs(ext, isBackground = false, slotIndex = slotIndex)))
    append("\nif (window['__metaExtChrome_' + ${JSONObject.quote(ext.id)}]) { window.chrome = window['__metaExtChrome_' + ${JSONObject.quote(ext.id)}]; window.browser = window.chrome; }")
    append("</script>")
    for (cssRel in cssFiles) {
      val cleanCss = cssRel.trimStart('/').removePrefix("./")
      if (cleanCss.isNotBlank()) {
        append("<link rel=\"stylesheet\" href=\"https://ext-${ext.id}.local/$cleanCss\">")
      }
    }
    val deferAttr = if (defer) " defer" else ""
    for (jsRel in jsFiles) {
      val cleanJs = jsRel.trimStart('/').removePrefix("./")
      if (cleanJs.isNotBlank()) {
        val raw = extensionRepo.readExtensionFile(ext, cleanJs).orEmpty()
        val isMod =
          Regex("(?m)^\\s*(?:import\\s+(?:[\\w*{]|['\"])|export\\s+(?:default|const|let|var|function|class|\\{|\\*))")
            .containsMatchIn(raw)
        val typeAttr = if (isMod) " type=\"module\"" else ""
        append("<script$typeAttr$deferAttr src=\"https://ext-${ext.id}.local/$cleanJs\"></script>")
      }
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  fun createPopupWebView(ext: InstalledExtension): WebView {
    return WebView(context).apply {
      setBackgroundColor(0xFF111827.toInt())
      if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        runCatching {
          val workerProfile = ProfileStore.getInstance().getOrCreateProfile("meta_workers")
          WebViewCompat.setProfile(this, workerProfile.name)
        }
      }
      settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        databaseEnabled = true
        allowContentAccess = true
        allowFileAccess = true
        cacheMode = WebSettings.LOAD_NO_CACHE
        setSupportZoom(false)
        builtInZoomControls = false
        displayZoomControls = false
        userAgentString = sanitizeChromeUserAgent(userAgentString)
      }
      addJavascriptInterface(UserExtBridge(ext.id), "__UserExtBridge")
      webChromeClient =
        object : WebChromeClient() {
          override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
            if (consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
              onExtensionLog?.invoke(0, "[Popup:${ext.name}] ${consoleMessage.message()}")
            }
            return super.onConsoleMessage(consoleMessage)
          }
        }
      webViewClient =
        object : WebViewClient() {
          override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
          ): WebResourceResponse? {
            return maybeInterceptExtensionResource(request)
          }

          override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            view.evaluateJavascript(buildExtensionShimJs(ext, isBackground = false, slotIndex = -1), null)
          }
        }
      activePopupRef = WeakReference(ext.id to this)

      val popupRel = ext.popupPath ?: ext.optionsPath ?: "popup.html"
      val rawHtml =
        extensionRepo.readExtensionFile(ext, popupRel).orEmpty()
          .replace(
            Regex("<meta[^>]*http-equiv\\s*=\\s*[\"']?Content-Security-Policy[\"']?[^>]*>", RegexOption.IGNORE_CASE),
            "",
          )
      val shimTag = "<script>${safeInlineScript(buildExtensionShimJs(ext, isBackground = false, slotIndex = -1))}</script>"
      val headRegex = Regex("<head(?:\\s[^>]*)?>", RegexOption.IGNORE_CASE)
      val headMatch = headRegex.find(rawHtml)
      val patchedHtml =
        if (headMatch != null) {
          rawHtml.replaceRange(headMatch.range, "${headMatch.value}$shimTag")
        } else {
          "$shimTag$rawHtml"
        }
      val cleanRel = popupRel.trimStart('/').removePrefix("./")
      val baseUrl = "https://ext-${ext.id}.local/$cleanRel"
      loadDataWithBaseURL(baseUrl, patchedHtml, "text/html", "UTF-8", null)
    }
  }

  fun destroyAll() {
    for (wv in bgWebViews.values) {
      runCatching {
        bgContainer.removeView(wv)
        wv.stopLoading()
        wv.destroy()
      }
    }
    bgWebViews.clear()
    for (wv in offscreenWebViews.values) {
      runCatching {
        bgContainer.removeView(wv)
        wv.stopLoading()
        wv.destroy()
      }
    }
    offscreenWebViews.clear()
  }

  private fun getExtStore(extId: String): ConcurrentHashMap<String, String> {
    return extStores.getOrPut(extId) {
      val map = ConcurrentHashMap<String, String>()
      val file = File(extStorageDir, "$extId.json")
      if (file.exists()) {
        runCatching {
          val obj = JSONObject(file.readText(Charsets.UTF_8))
          val it = obj.keys()
          while (it.hasNext()) {
            val k = it.next()
            map[k] = obj.get(k).toString()
          }
        }
      }
      map
    }
  }

  private fun persistExtStore(extId: String, map: ConcurrentHashMap<String, String>) {
    scope.launch {
      runCatching {
        val obj = JSONObject()
        for ((k, v) in map) obj.put(k, v)
        File(extStorageDir, "$extId.json").writeText(obj.toString(), Charsets.UTF_8)
      }
    }
  }

  private fun performStorageGet(extId: String, keysJson: String): String {
    val map = getExtStore(extId)
    val out = JSONObject()
    val trimmed = keysJson.trim()
    if (trimmed == "null" || trimmed.isEmpty()) {
      for ((k, v) in map) runCatching { out.put(k, parseVal(v)) }
      return out.toString()
    }
    val keys = mutableListOf<String>()
    if (trimmed.startsWith("[")) {
      val arr = JSONArray(trimmed)
      for (i in 0 until arr.length()) keys.add(arr.optString(i))
    } else if (trimmed.startsWith("{")) {
      val obj = JSONObject(trimmed)
      val it = obj.keys()
      while (it.hasNext()) {
        val k = it.next()
        keys.add(k)
        out.put(k, obj.get(k))
      }
    } else {
      keys.add(trimmed.trim('"'))
    }
    for (k in keys) {
      map[k]?.let { runCatching { out.put(k, parseVal(it)) } }
    }
    return out.toString()
  }

  private fun performStorageSet(extId: String, objJson: String) {
    val map = getExtStore(extId)
    val obj = runCatching { JSONObject(objJson) }.getOrNull() ?: return
    val changes = JSONObject()
    val it = obj.keys()
    while (it.hasNext()) {
      val k = it.next()
      val v = obj.get(k)
      val oldRaw = map[k]
      val newSerialized = if (v is String) JSONObject.quote(v) else v.toString()
      map[k] = newSerialized
      val changeEntry =
        JSONObject().apply {
          if (oldRaw != null) put("oldValue", parseVal(oldRaw))
          put("newValue", v)
        }
      changes.put(k, changeEntry)
    }
    persistExtStore(extId, map)
    broadcastStorageChanged(extId, changes.toString())
  }

  private fun performStorageRemove(extId: String, keysJson: String) {
    val map = getExtStore(extId)
    val arr = runCatching { JSONArray(keysJson) }.getOrNull() ?: return
    val changes = JSONObject()
    for (i in 0 until arr.length()) {
      val k = arr.optString(i)
      val oldRaw = map.remove(k)
      if (oldRaw != null) {
        changes.put(k, JSONObject().apply { put("oldValue", parseVal(oldRaw)) })
      }
    }
    persistExtStore(extId, map)
    broadcastStorageChanged(extId, changes.toString())
  }

  private fun broadcastToFramesJs(action: String, extId: String, p1: String, p2: String = ""): String {
    return """
      (function(act, eid, a, b){
        if (act === 'storage' && window.__userExtNotifyStorageChanged) window.__userExtNotifyStorageChanged(eid, a);
        if (act === 'resolve' && window.__userExtResolvePageMsg) window.__userExtResolvePageMsg(eid, a, b);
        if (act === 'contentMsg' && window.__userExtDispatchToContent) window.__userExtDispatchToContent(eid, a, b);
        if (act === 'portConnect' && window.__userExtDispatchPortToContent) window.__userExtDispatchPortToContent(eid, a, b);
        if (act === 'portMsg' && window.__userExtDeliverPortMsgToContent) window.__userExtDeliverPortMsgToContent(eid, a, b);
        if (act === 'reinit' && window.__userExtReinitCaptcha) window.__userExtReinitCaptcha(a);
        function relay(win){
          try {
            for (var i = 0; i < win.frames.length; i++) {
              try {
                win.frames[i].postMessage({ __metaExtForward: act, extId: eid, a: a, b: b }, '*');
                relay(win.frames[i]);
              } catch(e){}
            }
          } catch(e){}
        }
        relay(window);
      })(${JSONObject.quote(action)}, ${JSONObject.quote(extId)}, ${JSONObject.quote(p1)}, ${JSONObject.quote(p2)});
    """.trimIndent()
  }

  private fun broadcastStorageChanged(extId: String, changesJson: String) {
    val bgJs =
      "window.__userExtNotifyStorageChanged && window.__userExtNotifyStorageChanged(${JSONObject.quote(extId)}, ${JSONObject.quote(changesJson)});"
    bgWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(bgJs, null) } }
    offscreenWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(bgJs, null) } }
    activePopupRef?.get()?.let { (pExtId, pwv) ->
      if (pExtId == extId) {
        pwv.post { pwv.evaluateJavascript(bgJs, null) }
      }
    }
    val pageJs = broadcastToFramesJs("storage", extId, changesJson)
    for (ref in pageWebViewRefs) {
      val wv = ref?.get() ?: continue
      wv.post { wv.evaluateJavascript(pageJs, null) }
    }
  }

  private fun flushPendingBgMessages(extId: String) {
    val queue = pendingBgMessages[extId] ?: return
    while (true) {
      val item = queue.poll() ?: break
      dispatchMessageToBackground(extId, item.slotIndex, item.reqId, item.msgJson, item.senderUrl, item.isTopFrame)
    }
  }

  private fun dispatchMessageToBackground(
    extId: String,
    slotIndex: Int,
    reqId: String,
    msgJson: String,
    senderUrl: String = "",
    isTopFrame: Boolean = true,
  ) {
    val bgWv = bgWebViews[extId]
    val offWv = offscreenWebViews[extId]
    val isBgReady = bgWv != null && bgReadyFlags[extId] == true
    val hasBgSpec =
      extensionRepo.extensions.value.any {
        it.id == extId && it.enabled && (it.backgroundScripts.isNotEmpty() || !it.backgroundPage.isNullOrBlank())
      }
    if (!isBgReady && offWv == null && (bgWv != null || hasBgSpec)) {
      pendingBgMessages.getOrPut(extId) { ConcurrentLinkedQueue() }
        .add(PendingBgMessage(slotIndex, reqId, msgJson, senderUrl, isTopFrame))
      if (bgWv == null) {
        bgContainer.post { syncBackgroundRunners() }
      }
      return
    }
    val targets = mutableListOf<WebView>()
    if (bgWv != null && isBgReady) targets.add(bgWv)
    if (offWv != null) targets.add(offWv)
    if (targets.isEmpty()) {
      resolvePageMessage(extId, slotIndex, reqId, "null")
      return
    }
    pendingDispatches[reqId] = PendingDispatch(extId, slotIndex, AtomicInteger(targets.size))
    val tabUrl = if (slotIndex in pageUrlRefs.indices) pageUrlRefs[slotIndex] else ""
    val effSenderUrl = senderUrl.ifBlank { tabUrl }
    val frameId = if (isTopFrame) 0 else 1
    val callJs =
      "window.__userExtDispatch && window.__userExtDispatch(${JSONObject.quote(reqId)}, $slotIndex, ${JSONObject.quote(msgJson)}, false, ${JSONObject.quote(effSenderUrl)}, $frameId, ${JSONObject.quote(tabUrl)});"
    for (target in targets) {
      target.post { target.evaluateJavascript(callJs, null) }
    }
  }

  private fun onWorkerReply(extId: String, slotIndex: Int, reqId: String, replyJson: String) {
    val dispatch = pendingDispatches[reqId]
    if (dispatch == null) {
      if (replyJson != "__NO_HANDLER__") {
        resolvePageMessage(extId, slotIndex, reqId, replyJson)
      }
      return
    }
    if (replyJson == "__NO_HANDLER__") {
      if (dispatch.remaining.decrementAndGet() <= 0 && dispatch.resolved.compareAndSet(false, true)) {
        pendingDispatches.remove(reqId)
        resolvePageMessage(extId, slotIndex, reqId, "null")
      }
    } else if (dispatch.resolved.compareAndSet(false, true)) {
      pendingDispatches.remove(reqId)
      resolvePageMessage(extId, slotIndex, reqId, replyJson)
    }
  }

  private fun resolvePageMessage(extId: String, slotIndex: Int, reqId: String, replyJson: String) {
    if (slotIndex in pageWebViewRefs.indices) {
      if (resolvedPageReplies.size > 500) {
        val it = resolvedPageReplies.keys.iterator()
        var evicted = 0
        while (it.hasNext() && evicted < 150) {
          it.next()
          it.remove()
          evicted++
        }
      }
      resolvedPageReplies[reqId] = replyJson
      val pageJs = broadcastToFramesJs("resolve", extId, reqId, replyJson)
      pageWebViewRefs[slotIndex]?.get()?.let { wv ->
        wv.post { wv.evaluateJavascript(pageJs, null) }
      }
    } else {
      val popJs =
        "window.__userExtResolvePageMsg && window.__userExtResolvePageMsg(${JSONObject.quote(extId)}, ${JSONObject.quote(reqId)}, ${JSONObject.quote(replyJson)});"
      activePopupRef?.get()?.let { (pExtId, pwv) ->
        if (pExtId == extId) {
          pwv.post { pwv.evaluateJavascript(popJs, null) }
        }
      }
      bgWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(popJs, null) } }
      offscreenWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(popJs, null) } }
    }
  }

  inner class UserExtGlobalPageBridge {
    @JavascriptInterface
    fun storageGet(extId: String, keysJson: String): String = performStorageGet(extId, keysJson)

    @JavascriptInterface
    fun storageSet(extId: String, objJson: String) = performStorageSet(extId, objJson)

    @JavascriptInterface
    fun storageRemove(extId: String, keysJson: String) = performStorageRemove(extId, keysJson)

    @JavascriptInterface
    fun sendToBackground(extId: String, slotIndex: Int, reqId: String, msgJson: String) {
      dispatchMessageToBackground(extId, slotIndex, reqId, msgJson)
    }

    @JavascriptInterface
    fun sendToBackgroundFromFrame(
      extId: String,
      slotIndex: Int,
      reqId: String,
      msgJson: String,
      senderUrl: String,
      isTopFrame: Boolean,
    ) {
      if (slotIndex in 0..3 && senderUrl.isNotBlank()) {
        trackedFrames[slotIndex][senderUrl] = isTopFrame
      }
      dispatchMessageToBackground(extId, slotIndex, reqId, msgJson, senderUrl, isTopFrame)
    }

    @JavascriptInterface
    fun replyToBackgroundFromContent(extId: String, tabReqId: String, replyJson: String) {
      pendingTabReplies.remove(tabReqId)
      val evalJs =
        "window.__userExtResolveTabMsg && window.__userExtResolveTabMsg(${JSONObject.quote(tabReqId)}, ${JSONObject.quote(replyJson)});"
      bgWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(evalJs, null) } }
      offscreenWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(evalJs, null) } }
    }

    @JavascriptInterface
    fun connectPortFromContent(
      extId: String,
      slotIndex: Int,
      portId: String,
      portName: String,
      senderUrl: String,
      isTopFrame: Boolean,
    ) {
      val tabUrl = if (slotIndex in pageUrlRefs.indices) pageUrlRefs[slotIndex] else ""
      val frameId = if (isTopFrame) 0 else 1
      val js =
        "window.__userExtOpenPortFromContent && window.__userExtOpenPortFromContent(${JSONObject.quote(portId)}, ${JSONObject.quote(portName)}, $slotIndex, ${JSONObject.quote(senderUrl.ifBlank { tabUrl })}, $frameId, ${JSONObject.quote(tabUrl)});"
      bgWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(js, null) } }
    }

    @JavascriptInterface
    fun postPortMessageToBackground(extId: String, portId: String, msgJson: String) {
      val js =
        "window.__userExtDeliverPortMsgToBg && window.__userExtDeliverPortMsgToBg(${JSONObject.quote(portId)}, ${JSONObject.quote(msgJson)});"
      bgWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(js, null) } }
    }

    @JavascriptInterface
    fun registerFrameUrl(slotIndex: Int, frameUrl: String, isTopFrame: Boolean) {
      if (slotIndex in 0..3 && frameUrl.isNotBlank() && frameUrl != "about:blank") {
        trackedFrames[slotIndex][frameUrl] = isTopFrame
      }
    }

    @JavascriptInterface
    fun dispatchCrossFrameDomAction(slotIndex: Int, action: String, selector: String, cmdId: String) {
      if (slotIndex !in 0..3) return
      val wv = pageWebViewRefs[slotIndex]?.get() ?: return
      val cmdJs =
        """
        (function(){
          var cmd = { __metaExtExecCmd: true, action: ${JSONObject.quote(action)}, selector: ${JSONObject.quote(selector)}, cmdId: ${JSONObject.quote(cmdId)} };
          for (var i = 0; i < window.frames.length; i++) {
            try { window.frames[i].postMessage(cmd, '*'); } catch(e){}
          }
        })();
        """.trimIndent()
      wv.post { wv.evaluateJavascript(cmdJs, null) }
    }

    @JavascriptInterface
    fun reportFrameCommandResult(cmdId: String, frameUrl: String, resultJson: String) {
      if (cmdId.isNotBlank()) {
        pendingFrameResults[cmdId] = resultJson
      }
    }

    @JavascriptInterface
    fun takeFrameCommandResult(cmdId: String): String? = pendingFrameResults.remove(cmdId)

    @JavascriptInterface
    fun reportExecScriptResult(execReqId: String, payloadJson: String) {
      pendingExecuteCallbacks.remove(execReqId)?.invoke(payloadJson)
    }

    @JavascriptInterface
    fun takeReply(reqId: String): String? = resolvedPageReplies.remove(reqId)

    @JavascriptInterface
    fun logMsg(slotIndex: Int, extName: String, msg: String) {
      if (msg.isNotBlank()) {
        val targetSlot = if (slotIndex in 0..3) slotIndex else 0
        Log.d(TAG, "[T${targetSlot + 1}][Ext:$extName] $msg")
        onExtensionLog?.invoke(targetSlot, "[Ext:$extName] $msg")
      }
    }
  }

  inner class UserExtBridge(private val extId: String) {
    @JavascriptInterface
    fun storageGet(keysJson: String): String = performStorageGet(extId, keysJson)

    @JavascriptInterface
    fun storageSet(objJson: String) = performStorageSet(extId, objJson)

    @JavascriptInterface
    fun storageRemove(keysJson: String) = performStorageRemove(extId, keysJson)

    @JavascriptInterface
    fun readAssetText(relPath: String): String {
      val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId } ?: return ""
      return extensionRepo.readExtensionFile(ext, relPath).orEmpty()
    }

    @JavascriptInterface
    fun queryTabs(): String {
      val arr = JSONArray()
      for (i in pageUrlRefs.indices) {
        val url = pageUrlRefs[i]
        arr.put(
          JSONObject().apply {
            put("id", 1000 + i)
            put("windowId", 1)
            put("index", i)
            put("active", true)
            put("status", pageStatusRefs[i])
            put("url", url)
          }
        )
      }
      return arr.toString()
    }

    @JavascriptInterface
    fun getTabInfo(tabId: Int): String {
      val slot = (tabId - 1000).coerceIn(0, 3)
      return JSONObject().apply {
        put("id", 1000 + slot)
        put("windowId", 1)
        put("index", slot)
        put("active", true)
        put("status", pageStatusRefs[slot])
        put("url", pageUrlRefs[slot])
      }.toString()
    }

    @JavascriptInterface
    fun getAllFrames(tabId: Int): String {
      val slot = (tabId - 1000).coerceIn(0, 3)
      val arr = JSONArray()
      var frameSeq = 1
      for ((fUrl, isTop) in trackedFrames[slot]) {
        arr.put(
          JSONObject().apply {
            put("frameId", if (isTop) 0 else frameSeq++)
            put("parentFrameId", if (isTop) -1 else 0)
            put("url", fUrl)
          }
        )
      }
      if (arr.length() == 0) {
        arr.put(
          JSONObject().apply {
            put("frameId", 0)
            put("parentFrameId", -1)
            put("url", pageUrlRefs[slot])
          }
        )
      }
      return arr.toString()
    }

    @JavascriptInterface
    fun sendToBackground(reqId: String, msgJson: String) {
      dispatchMessageToBackground(extId, -1, reqId, msgJson)
    }

    @JavascriptInterface
    fun replyFromBackground(slotIndex: Int, reqId: String, replyJson: String) {
      onWorkerReply(extId, slotIndex, reqId, replyJson)
    }

    @JavascriptInterface
    fun sendToTab(slotIndex: Int, msgJson: String) {
      val targetSlot = slotIndex.coerceIn(0, 3)
      val targetWv = pageWebViewRefs.getOrNull(targetSlot)?.get() ?: return
      val js = broadcastToFramesJs("contentMsg", extId, msgJson, "")
      targetWv.post { targetWv.evaluateJavascript(js, null) }
    }

    @JavascriptInterface
    fun sendToTabWithReply(tabReqId: String, slotIndex: Int, msgJson: String) {
      val targetSlot = slotIndex.coerceIn(0, 3)
      val targetWv = pageWebViewRefs.getOrNull(targetSlot)?.get()
      if (targetWv == null) {
        val evalJs = "window.__userExtResolveTabMsg && window.__userExtResolveTabMsg(${JSONObject.quote(tabReqId)}, 'null');"
        bgWebViews[extId]?.let { wv -> wv.post { wv.evaluateJavascript(evalJs, null) } }
        return
      }
      pendingTabReplies[tabReqId] = extId to targetSlot
      val js = broadcastToFramesJs("contentMsg", extId, msgJson, tabReqId)
      targetWv.post { targetWv.evaluateJavascript(js, null) }
    }

    @JavascriptInterface
    fun sendPortMsgToTab(slotIndex: Int, portId: String, msgJson: String) {
      val targetSlot = slotIndex.coerceIn(0, 3)
      val targetWv = pageWebViewRefs.getOrNull(targetSlot)?.get() ?: return
      val js = broadcastToFramesJs("portMsg", extId, portId, msgJson)
      targetWv.post { targetWv.evaluateJavascript(js, null) }
    }

    @JavascriptInterface
    fun executeScriptInTab(
      reqId: String,
      tabId: Int,
      allFrames: Boolean,
      filesJson: String,
      funcStr: String,
      argsJson: String,
    ) {
      scope.launch(Dispatchers.Main.immediate) {
        val slot = (tabId - 1000).coerceIn(0, 3)
        val wv = pageWebViewRefs.getOrNull(slot)?.get()
        val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId }
        if (wv == null || ext == null) {
          val replyJs =
            "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, '[]');"
          bgWebViews[extId]?.evaluateJavascript(replyJs, null)
          return@launch
        }

        val filesArr = runCatching { JSONArray(filesJson) }.getOrNull() ?: JSONArray()
        if (filesArr.length() > 0) {
          wv.evaluateJavascript(buildExtensionShimJs(ext, isBackground = false, slotIndex = slot), null)
          val results = JSONArray()
          for (i in 0 until filesArr.length()) {
            val rel = filesArr.optString(i).trimStart('/').removePrefix("./")
            if (rel.isBlank()) continue
            val code = extensionRepo.readExtensionFile(ext, rel) ?: continue
            val sanitized = code.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
            val topWrap =
              """
              (function(){
                if (window['__metaExtChrome_' + ${JSONObject.quote(extId)}]) {
                  window.chrome = window['__metaExtChrome_' + ${JSONObject.quote(extId)}];
                  window.browser = window.chrome;
                }
                try {
                  $sanitized
                } catch(e){}
              })();
              """.trimIndent()
            wv.evaluateJavascript(topWrap, null)
            if (allFrames) {
              val frameExec =
                """
                (function(){
                  var cmd = { __metaExtExecCmd: true, action: 'evalFunc', funcStr: ${JSONObject.quote("function(){ $sanitized }")}, args: [] };
                  for (var k = 0; k < window.frames.length; k++) {
                    try { window.frames[k].postMessage(cmd, '*'); } catch(e){}
                  }
                })();
                """.trimIndent()
              wv.evaluateJavascript(frameExec, null)
            }
            results.put(JSONObject().apply { put("frameId", 0); put("result", JSONObject.NULL) })
          }
          val replyJs =
            "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, ${JSONObject.quote(results.toString())});"
          bgWebViews[extId]?.evaluateJavascript(replyJs, null)
          return@launch
        }

        if (funcStr.isBlank()) {
          val replyJs =
            "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, '[]');"
          bgWebViews[extId]?.evaluateJavascript(replyJs, null)
          return@launch
        }

        val internalExecId = "uexec_${slot}_${execSeq.incrementAndGet()}"
        val escapedArgs = argsJson.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        val script =
          """
          (function(){
            var __eid = ${JSONObject.quote(internalExecId)};
            var __reply = function(arr) {
              if (window.__UserExtGlobalBridge && window.__UserExtGlobalBridge.reportExecScriptResult) {
                window.__UserExtGlobalBridge.reportExecScriptResult(__eid, JSON.stringify(arr));
              }
            };
            try {
              var __fn = ($funcStr);
              var __args = $escapedArgs;
              Promise.resolve(__fn.apply(null, __args)).then(function(topRes) {
                var out = [{ frameId: 0, result: topRes === undefined ? null : topRes }];
                if (!$allFrames || !window.frames || window.frames.length === 0) {
                  __reply(out);
                  return;
                }
                var pendingFrames = window.frames.length;
                var finished = false;
                var finishNow = function() {
                  if (finished) return;
                  finished = true;
                  window.removeEventListener('message', onFrameReply);
                  __reply(out);
                };
                var frameSeq = 1;
                var onFrameReply = function(ev) {
                  var d = ev && ev.data;
                  if (!d || !d.__metaExtExecReply || d.execId !== __eid) return;
                  out.push({ frameId: frameSeq++, result: d.result === undefined ? null : d.result });
                };
                window.addEventListener('message', onFrameReply);
                for (var i = 0; i < window.frames.length; i++) {
                  try {
                    window.frames[i].postMessage({
                      __metaExtExecCmd: true,
                      action: 'evalFunc',
                      execId: __eid,
                      funcStr: ${JSONObject.quote(funcStr)},
                      args: __args
                    }, '*');
                  } catch(e){}
                }
                setTimeout(finishNow, 350);
              }, function() {
                __reply([{ frameId: 0, result: null }]);
              });
            } catch(e) {
              __reply([{ frameId: 0, result: null }]);
            }
          })();
          """.trimIndent()

        val resultJson =
          withTimeoutOrNull(2500L) {
            suspendCancellableCoroutine<String> { cont ->
              pendingExecuteCallbacks[internalExecId] = { payload ->
                if (cont.isActive) cont.resume(payload)
              }
              cont.invokeOnCancellation { pendingExecuteCallbacks.remove(internalExecId) }
              wv.evaluateJavascript(script, null)
            }
          } ?: run {
            pendingExecuteCallbacks.remove(internalExecId)
            "[]"
          }

        val replyJs =
          "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, ${JSONObject.quote(resultJson)});"
        bgWebViews[extId]?.evaluateJavascript(replyJs, null)
      }
    }

    @JavascriptInterface
    fun insertCssInTab(reqId: String, tabId: Int, allFrames: Boolean, filesJson: String, cssText: String) {
      scope.launch(Dispatchers.Main.immediate) {
        val slot = (tabId - 1000).coerceIn(0, 3)
        val wv = pageWebViewRefs.getOrNull(slot)?.get()
        val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId }
        if (wv != null && ext != null) {
          val sb = StringBuilder()
          if (cssText.isNotBlank()) sb.append(cssText).append("\n")
          val filesArr = runCatching { JSONArray(filesJson) }.getOrNull()
          if (filesArr != null) {
            for (i in 0 until filesArr.length()) {
              val rel = filesArr.optString(i).trimStart('/').removePrefix("./")
              if (rel.isNotBlank()) {
                extensionRepo.readExtensionFile(ext, rel)?.let { sb.append(it).append("\n") }
              }
            }
          }
          val combined = sb.toString()
          if (combined.isNotBlank()) {
            val injectFn =
              "function(css){ try{ var s=document.createElement('style'); s.textContent=css; (document.head||document.documentElement).appendChild(s); }catch(e){} }"
            val topJs = "($injectFn)(${JSONObject.quote(combined)});"
            wv.evaluateJavascript(topJs, null)
            if (allFrames) {
              val frameJs =
                """
                (function(){
                  var cmd = { __metaExtExecCmd: true, action: 'evalFunc', funcStr: ${JSONObject.quote(injectFn)}, args: [${JSONObject.quote(combined)}] };
                  for (var i = 0; i < window.frames.length; i++) {
                    try { window.frames[i].postMessage(cmd, '*'); } catch(e){}
                  }
                })();
                """.trimIndent()
              wv.evaluateJavascript(frameJs, null)
            }
          }
        }
        val replyJs =
          "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, 'true');"
        bgWebViews[extId]?.evaluateJavascript(replyJs, null)
      }
    }

    @JavascriptInterface
    fun registerDynamicScripts(scriptsJson: String) {
      val arr = runCatching { JSONArray(scriptsJson) }.getOrNull() ?: return
      val list = dynamicContentScripts.getOrPut(extId) { mutableListOf() }
      synchronized(list) {
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val sid = obj.optString("id").ifBlank { "dyn_$i" }
          val matches = mutableListOf<String>()
          obj.optJSONArray("matches")?.let { m ->
            for (j in 0 until m.length()) m.optString(j).takeIf { it.isNotBlank() }?.let { matches.add(it) }
          }
          val excludes = mutableListOf<String>()
          obj.optJSONArray("excludeMatches")?.let { m ->
            for (j in 0 until m.length()) m.optString(j).takeIf { it.isNotBlank() }?.let { excludes.add(it) }
          }
          val jsFiles = mutableListOf<String>()
          obj.optJSONArray("js")?.let { m ->
            for (j in 0 until m.length()) m.optString(j).takeIf { it.isNotBlank() }?.let { jsFiles.add(it.removePrefix("./")) }
          }
          val cssFiles = mutableListOf<String>()
          obj.optJSONArray("css")?.let { m ->
            for (j in 0 until m.length()) m.optString(j).takeIf { it.isNotBlank() }?.let { cssFiles.add(it.removePrefix("./")) }
          }
          list.removeAll { it.first == sid }
          list.add(
            sid to
              ContentScriptRule(
                matches = matches,
                excludeMatches = excludes,
                jsFiles = jsFiles,
                cssFiles = cssFiles,
                runAt = obj.optString("runAt", "document_idle"),
                allFrames = obj.optBoolean("allFrames", false),
              )
          )
        }
      }
    }

    @JavascriptInterface
    fun unregisterDynamicScripts(idsJson: String) {
      val list = dynamicContentScripts[extId] ?: return
      val arr = runCatching { JSONArray(idsJson) }.getOrNull()
      synchronized(list) {
        if (arr == null || arr.length() == 0) {
          list.clear()
        } else {
          val ids = (0 until arr.length()).map { arr.optString(it) }.toSet()
          list.removeAll { it.first in ids }
        }
      }
    }

    @JavascriptInterface
    fun getDynamicScriptsJson(): String {
      val list = dynamicContentScripts[extId] ?: return "[]"
      val arr = JSONArray()
      synchronized(list) {
        for ((sid, rule) in list) {
          arr.put(
            JSONObject().apply {
              put("id", sid)
              put("matches", JSONArray(rule.matches))
              put("js", JSONArray(rule.jsFiles))
              put("css", JSONArray(rule.cssFiles))
              put("runAt", rule.runAt)
              put("allFrames", rule.allFrames)
            }
          )
        }
      }
      return arr.toString()
    }

    @JavascriptInterface
    fun createOffscreen(url: String) {
      openOffscreenWebView(extId, url)
    }

    @JavascriptInterface
    fun closeOffscreen() {
      closeOffscreenWebView(extId)
    }

    @JavascriptInterface
    fun hasOffscreen(): Boolean = offscreenWebViews.containsKey(extId)

    @JavascriptInterface
    fun logMsg(msg: String) {
      val name = extensionRepo.extensions.value.firstOrNull { it.id == extId }?.name ?: extId
      if (msg.isNotBlank()) {
        Log.d(TAG, "[Ext:$name] $msg")
        onExtensionLog?.invoke(0, "[Ext:$name] $msg")
      }
    }

    @JavascriptInterface
    fun nativeFetch(reqId: String, url: String, method: String, headersJson: String, body: String) {
      scope.launch {
        val targetWv = offscreenWebViews[extId] ?: bgWebViews[extId]
        val resultJson =
          try {
            val hMap = mutableMapOf<String, String>()
            val obj = runCatching { JSONObject(headersJson) }.getOrNull()
            if (obj != null) {
              val it = obj.keys()
              while (it.hasNext()) {
                val k = it.next()
                hMap[k] = obj.optString(k)
              }
            }
            val resp = NativeHttpClient.execute(url, method, hMap, body)
            val b64 = Base64.encodeToString(resp.bodyBytes, Base64.NO_WRAP)
            JSONObject()
              .apply {
                put("status", resp.status)
                put("statusText", resp.statusText)
                put("bodyText", resp.bodyText)
                put("bodyBase64", b64)
                put("contentType", resp.headers["content-type"] ?: "application/octet-stream")
                put("headers", JSONObject(resp.headers))
              }
              .toString()
          } catch (t: Throwable) {
            JSONObject().apply { put("error", t.message ?: "Fetch failed") }.toString()
          }
        val evalJs =
          "window.__userExtResolve && window.__userExtResolve(${JSONObject.quote(reqId)}, ${JSONObject.quote(resultJson)});"
        bgWebViews[extId]?.let { it.post { it.evaluateJavascript(evalJs, null) } }
        if (targetWv != null && targetWv !== bgWebViews[extId]) {
          targetWv.post { targetWv.evaluateJavascript(evalJs, null) }
        }
      }
    }
  }

  private fun parseVal(raw: String): Any {
    val t = raw.trim()
    return runCatching {
      when {
        t == "true" -> true
        t == "false" -> false
        t.startsWith("{") -> JSONObject(t)
        t.startsWith("[") -> JSONArray(t)
        t.startsWith("\"") && t.endsWith("\"") -> JSONObject("{\"v\":$t}").getString("v")
        t.toLongOrNull() != null -> t.toLong()
        t.toDoubleOrNull() != null -> t.toDouble()
        else -> t
      }
    }.getOrDefault(t)
  }

  private fun guessMimeType(path: String): String {
    val lower = path.lowercase(Locale.US)
    return when {
      lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
      lower.endsWith(".html") || lower.endsWith(".htm") -> "text/html"
      lower.endsWith(".css") -> "text/css"
      lower.endsWith(".json") -> "application/json"
      lower.endsWith(".wasm") -> "application/wasm"
      lower.endsWith(".png") -> "image/png"
      lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
      lower.endsWith(".gif") -> "image/gif"
      lower.endsWith(".svg") -> "image/svg+xml"
      lower.endsWith(".webp") -> "image/webp"
      lower.endsWith(".woff2") -> "font/woff2"
      lower.endsWith(".woff") -> "font/woff"
      lower.endsWith(".ttf") -> "font/ttf"
      lower.endsWith(".txt") -> "text/plain"
      else -> "application/octet-stream"
    }
  }

  private fun buildExtensionShimJs(
    ext: InstalledExtension,
    isBackground: Boolean,
    slotIndex: Int,
  ): String {
    val extId = ext.id
    val safeSuffix = extId.replace("-", "_")
    val manifestObj =
      JSONObject().apply {
        put("manifest_version", 3)
        put("name", ext.name)
        put("version", ext.version)
        put("description", ext.description)
      }

    return """
      (function(){
        var EXT_ID = ${JSONObject.quote(extId)};
        var EXT_NAME = ${JSONObject.quote(ext.name)};
        var EXT_VER = ${JSONObject.quote(ext.version)};
        var SLOT_IDX = $slotIndex;
        if (window['__userExtShim_' + EXT_ID]) {
          if (window['__metaExtChrome_' + EXT_ID]) {
            window.chrome = window['__metaExtChrome_' + EXT_ID];
            window.browser = window.chrome;
          }
          return;
        }
        window['__userExtShim_' + EXT_ID] = true;

        var B = window.__UserExtBridge;
        var G = window.__UserExtGlobalBridge;
        var FRAME_NONCE = Math.random().toString(36).slice(2, 8);
        var isTopFrame = false;
        try { isTopFrame = (window === window.top); } catch(e) { isTopFrame = false; }

        if (!window['__userExtErrHook_' + EXT_ID]) {
          window['__userExtErrHook_' + EXT_ID] = true;
          var reportErr = function(msg) {
            try {
              if (B && B.logMsg) B.logMsg(String(msg));
              else if (G && G.logMsg) G.logMsg(SLOT_IDX, EXT_NAME, String(msg));
            } catch(e){}
          };
          window.addEventListener('error', function(ev) {
            if (ev && ev.message) reportErr('JS error: ' + ev.message);
          });
          window.addEventListener('unhandledrejection', function(ev) {
            var reason = ev && ev.reason;
            if (reason) reportErr('Promise error: ' + (reason.message || reason));
          });
        }

        var listeners = [];
        var portListeners = [];
        var installedListeners = [];
        var storageListeners = [];
        var alarmListeners = [];
        var tabUpdatedListeners = [];
        var navBeforeListeners = [];
        var navCommittedListeners = [];
        var navDomLoadedListeners = [];
        var navCompletedListeners = [];
        var alarmTimers = {};
        var pendingFetch = {};
        var pendingMsgs = {};
        var pendingTabMsgs = {};
        var pendingExecs = {};
        var bgPorts = {};
        var contentPorts = {};
        var memSessionStore = {};
        var seq = 1;

        var prevResolvePage = window.__userExtResolvePageMsg;
        window.__userExtResolvePageMsg = function(targetExtId, reqId, replyJson) {
          if (targetExtId === EXT_ID && pendingMsgs[reqId]) {
            var cb = pendingMsgs[reqId];
            delete pendingMsgs[reqId];
            try {
              var parsed = (replyJson === undefined || replyJson === '' || replyJson === 'null') ? undefined : JSON.parse(replyJson);
              cb(parsed);
            } catch(e){ cb(undefined); }
            return;
          }
          if (typeof prevResolvePage === 'function') prevResolvePage(targetExtId, reqId, replyJson);
        };

        window.__userExtResolveTabMsg = function(tabReqId, replyJson) {
          if (pendingTabMsgs[tabReqId]) {
            var cb = pendingTabMsgs[tabReqId];
            delete pendingTabMsgs[tabReqId];
            try {
              var parsed = (replyJson === undefined || replyJson === '' || replyJson === 'null') ? undefined : JSON.parse(replyJson);
              cb(parsed);
            } catch(e){ cb(undefined); }
          }
        };

        window.__userExtResolveExecScript = function(reqId, resultJson) {
          if (pendingExecs[reqId]) {
            var cb = pendingExecs[reqId];
            delete pendingExecs[reqId];
            try {
              cb(JSON.parse(resultJson || '[]'));
            } catch(e){ cb([]); }
          }
        };

        var prevStorageChanged = window.__userExtNotifyStorageChanged;
        window.__userExtNotifyStorageChanged = function(targetExtId, changesJson) {
          if (targetExtId === EXT_ID) {
            try {
              var ch = JSON.parse(changesJson || '{}');
              for (var i = 0; i < storageListeners.length; i++) {
                try { storageListeners[i](ch, 'local'); } catch(e){}
              }
            } catch(e){}
          }
          if (typeof prevStorageChanged === 'function') prevStorageChanged(targetExtId, changesJson);
        };

        function invokeContentListeners(msg, tabReqId) {
          var replied = false;
          var sendReply = function(resp) {
            if (replied || !tabReqId) return;
            replied = true;
            if (G && typeof G.replyToBackgroundFromContent === 'function') {
              try {
                G.replyToBackgroundFromContent(EXT_ID, String(tabReqId), resp === undefined ? 'null' : JSON.stringify(resp));
              } catch(e){}
            }
          };
          for (var i = 0; i < listeners.length; i++) {
            try {
              var ret = listeners[i](msg, { id: EXT_ID }, sendReply);
              if (ret && typeof ret.then === 'function') {
                ret.then(function(val){
                  if (val !== undefined) sendReply(val);
                }, function(){});
              }
            } catch(e){}
          }
        }

        var prevDispatchContent = window.__userExtDispatchToContent;
        window.__userExtDispatchToContent = function(targetExtId, msgJson, tabReqId) {
          if (targetExtId === EXT_ID) {
            try {
              invokeContentListeners(JSON.parse(msgJson || '{}'), tabReqId);
            } catch(e){}
          }
          if (typeof prevDispatchContent === 'function') prevDispatchContent(targetExtId, msgJson, tabReqId);
        };

        window.__userExtDeliverPortMsgToContent = function(targetExtId, portId, msgJson) {
          if (targetExtId === EXT_ID && contentPorts[portId]) {
            try {
              var pMsg = JSON.parse(msgJson || '{}');
              var pArr = contentPorts[portId];
              for (var i = 0; i < pArr.length; i++) {
                try { pArr[i](pMsg); } catch(e){}
              }
            } catch(e){}
          }
        };

        window.__userExtOpenPortFromContent = function(portId, portName, fromSlot, senderUrl, frameId, tabUrl) {
          var portOnMsgListeners = [];
          var port = {
            name: portName || 'port',
            sender: {
              id: EXT_ID,
              url: senderUrl || tabUrl || '',
              frameId: Number(frameId) || 0,
              tab: { id: Number(fromSlot) >= 0 ? Number(fromSlot) + 1000 : 1000, index: Number(fromSlot) >= 0 ? Number(fromSlot) : 0, windowId: 1, active: true, url: tabUrl || '' }
            },
            postMessage: function(m) {
              if (B && typeof B.sendPortMsgToTab === 'function') {
                B.sendPortMsgToTab(Number(fromSlot) >= 0 ? Number(fromSlot) : 0, String(portId), JSON.stringify(m === undefined ? {} : m));
              }
            },
            onMessage: { addListener: function(fn){ if (typeof fn === 'function') portOnMsgListeners.push(fn); }, removeListener: function(){} },
            onDisconnect: { addListener: function(){}, removeListener: function(){} },
            disconnect: function(){ delete bgPorts[portId]; }
          };
          bgPorts[portId] = portOnMsgListeners;
          for (var i = 0; i < portListeners.length; i++) {
            try { portListeners[i](port); } catch(e){}
          }
        };

        window.__userExtDeliverPortMsgToBg = function(portId, msgJson) {
          var pArr = bgPorts[portId];
          if (!pArr) return;
          try {
            var m = JSON.parse(msgJson || '{}');
            for (var i = 0; i < pArr.length; i++) {
              try { pArr[i](m); } catch(e){}
            }
          } catch(e){}
        };

        window.__userExtDispatchTabEvent = function(tabId, changeInfoJson, tabJson, navStage, navDetailsJson) {
          try {
            var changeInfo = JSON.parse(changeInfoJson || '{}');
            var tab = JSON.parse(tabJson || '{}');
            var navDetails = JSON.parse(navDetailsJson || '{}');
            if (navStage === 'onCommitted') {
              for (var a = 0; a < navBeforeListeners.length; a++) { try { navBeforeListeners[a](navDetails); } catch(e){} }
              for (var b = 0; b < navCommittedListeners.length; b++) { try { navCommittedListeners[b](navDetails); } catch(e){} }
            } else if (navStage === 'onCompleted') {
              for (var c = 0; c < navDomLoadedListeners.length; c++) { try { navDomLoadedListeners[c](navDetails); } catch(e){} }
              for (var d = 0; d < navCompletedListeners.length; d++) { try { navCompletedListeners[d](navDetails); } catch(e){} }
            }
            for (var i = 0; i < tabUpdatedListeners.length; i++) {
              try { tabUpdatedListeners[i](Number(tabId), changeInfo, tab); } catch(e){}
            }
          } catch(e){}
        };

        if (!window['__metaExtMsgRelay_' + EXT_ID]) {
          window['__metaExtMsgRelay_' + EXT_ID] = true;
          window.addEventListener('message', function(ev) {
            var d = ev && ev.data;
            if (!d || !d.__metaExtForward || d.extId !== EXT_ID) return;
            if (d.__metaExtForward === 'resolve' && pendingMsgs[d.a]) {
              var cb = pendingMsgs[d.a];
              delete pendingMsgs[d.a];
              try {
                var parsed = (d.b === undefined || d.b === '' || d.b === 'null') ? undefined : JSON.parse(d.b);
                cb(parsed);
              } catch(e){ cb(undefined); }
            } else if (d.__metaExtForward === 'storage') {
              try {
                var ch = JSON.parse(d.a || '{}');
                for (var i = 0; i < storageListeners.length; i++) {
                  try { storageListeners[i](ch, 'local'); } catch(e){}
                }
              } catch(e){}
            } else if (d.__metaExtForward === 'contentMsg') {
              try {
                invokeContentListeners(JSON.parse(d.a || '{}'), d.b || '');
              } catch(e){}
            } else if (d.__metaExtForward === 'portMsg' && contentPorts[d.a]) {
              try {
                var pm = JSON.parse(d.b || '{}');
                var pa = contentPorts[d.a];
                for (var p = 0; p < pa.length; p++) {
                  try { pa[p](pm); } catch(e){}
                }
              } catch(e){}
            }
            for (var k = 0; k < window.frames.length; k++) {
              try { window.frames[k].postMessage(d, '*'); } catch(e){}
            }
          });
        }

        window.__userExtResolve = function(id, json) {
          var cb = pendingFetch[id];
          if (!cb) return;
          delete pendingFetch[id];
          var d = JSON.parse(json);
          if (d.error) cb.reject(new Error(d.error));
          else cb.resolve(d);
        };

        window.__userExtDispatch = function(reqId, fromSlot, msgJson, retryAttempt, senderUrl, frameId, tabUrl) {
          var msg = JSON.parse(msgJson || "{}");
          var replied = false;
          var sendResponse = function(reply) {
            if (replied) return;
            replied = true;
            if (B && typeof B.replyFromBackground === 'function') {
              var outJson = reply === undefined ? 'null' : JSON.stringify(reply);
              B.replyFromBackground(Number(fromSlot), String(reqId), outJson);
            }
          };
          if (listeners.length === 0 && !retryAttempt) {
            setTimeout(function() {
              window.__userExtDispatch(reqId, fromSlot, msgJson, true, senderUrl, frameId, tabUrl);
            }, 150);
            return;
          }
          var sSlot = Number(fromSlot) >= 0 ? Number(fromSlot) : 0;
          var senderObj = {
            id: EXT_ID,
            url: senderUrl || tabUrl || '',
            frameId: Number(frameId) || 0,
            tab: {
              id: Number(fromSlot) >= 0 ? Number(fromSlot) + 1000 : 1000,
              index: sSlot,
              windowId: 1,
              active: true,
              url: tabUrl || senderUrl || ''
            }
          };
          var anyAsync = false;
          var promises = [];
          for (var i = 0; i < listeners.length; i++) {
            try {
              var r = listeners[i](msg, senderObj, sendResponse);
              if (r === true) {
                anyAsync = true;
              } else if (r && typeof r.then === 'function') {
                anyAsync = true;
                promises.push(Promise.resolve(r).then(function(val){
                  if (val !== undefined && !replied) sendResponse(val);
                }, function(){}));
              }
            } catch(e){
              if (B && B.logMsg) B.logMsg('onMessage err: ' + (e && e.message || e));
            }
          }
          if (promises.length > 0) {
            Promise.all(promises).then(function(){
              if (!replied) {
                replied = true;
                if (B && B.replyFromBackground) B.replyFromBackground(Number(fromSlot), String(reqId), '__NO_HANDLER__');
              }
            });
          } else if (!anyAsync && !replied) {
            replied = true;
            if (B && B.replyFromBackground) {
              B.replyFromBackground(Number(fromSlot), String(reqId), '__NO_HANDLER__');
            }
          }
        };

        if (${if (isBackground) "true" else "false"} && typeof window.importScripts !== 'function') {
          window.importScripts = function() {
            for (var i = 0; i < arguments.length; i++) {
              var p = String(arguments[i] || '');
              var u = p.indexOf('://') >= 0 ? p : ('https://ext-' + EXT_ID + '.local/' + p.replace(/^\/+/, ''));
              var xhr = new XMLHttpRequest();
              xhr.open('GET', u, false);
              xhr.send(null);
              if (xhr.status >= 200 && xhr.status < 400 && xhr.responseText) {
                (0, eval)(xhr.responseText);
              }
            }
          };
        }

        if (typeof window.Worker === 'function' && location.origin !== ('https://ext-' + EXT_ID + '.local')) {
          var OrigWorker = window.Worker;
          window.Worker = function(scriptURL, options) {
            var u = typeof scriptURL === 'string' ? scriptURL : String(scriptURL || '');
            if (u.indexOf('https://ext-' + EXT_ID + '.local/') === 0) {
              try {
                var xhr = new XMLHttpRequest();
                xhr.open('GET', u, false);
                xhr.send(null);
                if (xhr.status >= 200 && xhr.status < 400 && xhr.responseText) {
                  var blobUrl = URL.createObjectURL(new Blob([xhr.responseText], { type: 'application/javascript' }));
                  return new OrigWorker(blobUrl, options);
                }
              } catch(e){}
            }
            return new OrigWorker(scriptURL, options);
          };
          window.Worker.prototype = OrigWorker.prototype;
        }

        if (${if (isBackground) "true" else "false"} && B) {
          self.clients = self.clients || {
            matchAll: function(){ return Promise.resolve([]); },
            claim: function(){ return Promise.resolve(); }
          };
          self.skipWaiting = self.skipWaiting || function(){ return Promise.resolve(); };

          var extractHeadersObj = function(hdrs) {
            var out = {};
            if (!hdrs) return out;
            try {
              if (typeof Headers !== 'undefined' && hdrs instanceof Headers) {
                hdrs.forEach(function(v, k){ out[k] = v; });
              } else if (Array.isArray(hdrs)) {
                for (var i = 0; i < hdrs.length; i++) {
                  if (hdrs[i] && hdrs[i].length >= 2) out[hdrs[i][0]] = hdrs[i][1];
                }
              } else if (typeof hdrs === 'object') {
                var ks = Object.keys(hdrs);
                for (var j = 0; j < ks.length; j++) out[ks[j]] = hdrs[ks[j]];
              }
            } catch(e){}
            return out;
          };

          var origFetch = window.fetch;
          window.fetch = function(url, init) {
            var u = typeof url === 'string' ? url : (url && url.url) || '';
            if (!u.startsWith('http') || u.startsWith('https://ext-' + EXT_ID + '.local/')) {
              return origFetch(url, init);
            }
            return new Promise(function(res, rej) {
              var id = 'uf_${safeSuffix}_' + (seq++);
              pendingFetch[id] = {
                resolve: function(r) {
                  var toBytes = function() {
                    var bin = atob(r.bodyBase64 || '');
                    var arr = new Uint8Array(bin.length);
                    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                    return arr;
                  };
                  var respHeaders = r.headers || {};
                  res({
                    ok: r.status >= 200 && r.status < 300,
                    status: r.status,
                    statusText: r.statusText || '',
                    url: u,
                    headers: { get: function(name){ return respHeaders[String(name || '').toLowerCase()] || null; } },
                    text: function(){
                      if (r.bodyText) return Promise.resolve(r.bodyText);
                      try { return Promise.resolve(new TextDecoder('utf-8').decode(toBytes())); } catch(e){ return Promise.resolve(''); }
                    },
                    json: function(){
                      var txt = r.bodyText || new TextDecoder('utf-8').decode(toBytes());
                      return Promise.resolve(JSON.parse(txt));
                    },
                    arrayBuffer: function(){ return Promise.resolve(toBytes().buffer); },
                    blob: function(){ return Promise.resolve(new Blob([toBytes()], { type: r.contentType || 'application/octet-stream' })); }
                  });
                },
                reject: rej
              };
              var bodyStr = '';
              if (init && init.body !== undefined && init.body !== null) {
                bodyStr = typeof init.body === 'string' ? init.body : String(init.body);
              }
              B.nativeFetch(id, u, (init && init.method) || 'GET', JSON.stringify(extractHeadersObj(init && init.headers)), bodyStr);
            });
          };
        }

        function doStorageGet(keys, cb) {
          var r = {};
          try {
            var kArg = keys == null ? 'null' : JSON.stringify(typeof keys === 'string' ? [keys] : keys);
            var raw = B ? B.storageGet(kArg) : (G ? G.storageGet(EXT_ID, kArg) : '{}');
            r = JSON.parse(raw || '{}');
          } catch(e){}
          if (typeof cb === 'function') setTimeout(function(){ cb(r); }, 0);
          return Promise.resolve(r);
        }

        function doStorageSet(obj, cb) {
          try {
            var payload = JSON.stringify(obj || {});
            if (B) B.storageSet(payload);
            else if (G) G.storageSet(EXT_ID, payload);
          } catch(e){}
          if (typeof cb === 'function') setTimeout(function(){ cb(); }, 0);
          return Promise.resolve();
        }

        function doStorageRemove(keys, cb) {
          try {
            var arr = JSON.stringify(Array.isArray(keys) ? keys : [keys]);
            if (B) B.storageRemove(arr);
            else if (G) G.storageRemove(EXT_ID, arr);
          } catch(e){}
          if (typeof cb === 'function') setTimeout(function(){ cb(); }, 0);
          return Promise.resolve();
        }

        var storageArea = {
          get: doStorageGet,
          set: doStorageSet,
          remove: doStorageRemove,
          clear: function(cb){ if (typeof cb === 'function') cb(); return Promise.resolve(); }
        };

        var sessionArea = {
          get: function(keys, cb) {
            var r = {};
            if (keys == null) r = Object.assign({}, memSessionStore);
            else if (typeof keys === 'string') { if (keys in memSessionStore) r[keys] = memSessionStore[keys]; }
            else if (Array.isArray(keys)) keys.forEach(function(k){ if (k in memSessionStore) r[k] = memSessionStore[k]; });
            else if (typeof keys === 'object') Object.keys(keys).forEach(function(k){ r[k] = (k in memSessionStore) ? memSessionStore[k] : keys[k]; });
            if (typeof cb === 'function') setTimeout(function(){ cb(r); }, 0);
            return Promise.resolve(r);
          },
          set: function(obj, cb) {
            Object.assign(memSessionStore, obj || {});
            if (typeof cb === 'function') setTimeout(function(){ cb(); }, 0);
            return Promise.resolve();
          },
          remove: function(keys, cb) {
            (Array.isArray(keys) ? keys : [keys]).forEach(function(k){ delete memSessionStore[k]; });
            if (typeof cb === 'function') setTimeout(function(){ cb(); }, 0);
            return Promise.resolve();
          },
          clear: function(cb) { memSessionStore = {}; if (typeof cb === 'function') cb(); return Promise.resolve(); }
        };

        function sendMsgImpl(a, b, c) {
          var msg = a;
          var cb = typeof b === 'function' ? b : (typeof c === 'function' ? c : undefined);
          if (typeof a === 'string' && arguments.length >= 2 && typeof b !== 'function') {
            msg = b;
            cb = typeof c === 'function' ? c : undefined;
          }
          var reqId = 'm_${safeSuffix}_s' + SLOT_IDX + '_' + FRAME_NONCE + '_' + (seq++);
          var curUrl = '';
          try { curUrl = String(location.href || ''); } catch(e){}
          return new Promise(function(resolve) {
            var done = false;
            var pollTimer = null;
            var finish = function(val) {
              if (done) return;
              done = true;
              if (pollTimer !== null) {
                clearInterval(pollTimer);
                pollTimer = null;
              }
              resolve(val);
              if (typeof cb === 'function') {
                try { cb(val); } catch(e){}
              }
            };
            pendingMsgs[reqId] = finish;
            if (G && typeof G.takeReply === 'function') {
              pollTimer = setInterval(function() {
                if (done) {
                  clearInterval(pollTimer);
                  pollTimer = null;
                  return;
                }
                try {
                  var rep = G.takeReply(reqId);
                  if (rep !== null && rep !== undefined) {
                    window.__userExtResolvePageMsg(EXT_ID, reqId, String(rep));
                  }
                } catch(e){}
              }, 35);
            }
            setTimeout(function(){
              if (pendingMsgs[reqId]) {
                delete pendingMsgs[reqId];
                finish(undefined);
              }
            }, 45000);

            if (G && typeof G.sendToBackgroundFromFrame === 'function') {
              G.sendToBackgroundFromFrame(EXT_ID, SLOT_IDX, reqId, JSON.stringify(msg === undefined ? {} : msg), curUrl, isTopFrame);
            } else if (G && typeof G.sendToBackground === 'function') {
              G.sendToBackground(EXT_ID, SLOT_IDX, reqId, JSON.stringify(msg === undefined ? {} : msg));
            } else if (B && typeof B.sendToBackground === 'function') {
              B.sendToBackground(reqId, JSON.stringify(msg === undefined ? {} : msg));
            } else {
              finish(undefined);
            }
          });
        }

        function noopEvent() {
          return { addListener: function(){}, removeListener: function(){}, hasListener: function(){ return false; } };
        }

        function execScriptImpl(injection, cb) {
          var target = (injection && injection.target) || {};
          var tabId = Number(target.tabId || 1000);
          var allFrames = Boolean(target.allFrames);
          var files = Array.isArray(injection && injection.files) ? injection.files : [];
          var funcStr = typeof (injection && injection.func) === 'function' ? injection.func.toString() : '';
          var argsJson = JSON.stringify(Array.isArray(injection && injection.args) ? injection.args : []);
          var reqId = 'x_${safeSuffix}_' + (seq++);
          var promise = new Promise(function(resolve) {
            if (!B || typeof B.executeScriptInTab !== 'function') {
              resolve([]);
              return;
            }
            pendingExecs[reqId] = function(res) { resolve(res || []); };
            setTimeout(function(){
              if (pendingExecs[reqId]) {
                delete pendingExecs[reqId];
                resolve([]);
              }
            }, 8000);
            B.executeScriptInTab(reqId, tabId, allFrames, JSON.stringify(files), funcStr, argsJson);
          });
          if (typeof cb === 'function') promise.then(function(r){ try { cb(r); } catch(e){} });
          return promise;
        }

        function insertCssImpl(injection, cb) {
          var target = (injection && injection.target) || {};
          var tabId = Number(target.tabId || 1000);
          var allFrames = Boolean(target.allFrames);
          var files = Array.isArray(injection && injection.files) ? injection.files : [];
          var cssText = String((injection && injection.css) || '');
          var reqId = 'c_${safeSuffix}_' + (seq++);
          var promise = new Promise(function(resolve) {
            if (!B || typeof B.insertCssInTab !== 'function') {
              resolve();
              return;
            }
            pendingExecs[reqId] = function() { resolve(); };
            setTimeout(function(){
              if (pendingExecs[reqId]) { delete pendingExecs[reqId]; resolve(); }
            }, 4000);
            B.insertCssInTab(reqId, tabId, allFrames, JSON.stringify(files), cssText);
          });
          if (typeof cb === 'function') promise.then(function(){ try { cb(); } catch(e){} });
          return promise;
        }

        var actionApi = {
          setBadgeText: function(o, cb){ if (cb) cb(); return Promise.resolve(); },
          setBadgeBackgroundColor: function(o, cb){ if (cb) cb(); return Promise.resolve(); },
          setBadgeTextColor: function(o, cb){ if (cb) cb(); return Promise.resolve(); },
          setIcon: function(o, cb){ if (cb) cb(); return Promise.resolve(); },
          setTitle: function(o, cb){ if (cb) cb(); return Promise.resolve(); },
          getBadgeText: function(o, cb){ if (cb) cb(''); return Promise.resolve(''); },
          enable: function(id, cb){ if (cb) cb(); return Promise.resolve(); },
          disable: function(id, cb){ if (cb) cb(); return Promise.resolve(); },
          onClicked: noopEvent()
        };

        var extChromeObj = {
          runtime: {
            __isMetaExtShim: true,
            id: EXT_ID,
            lastError: null,
            getURL: function(p) { return 'https://ext-' + EXT_ID + '.local/' + String(p || '').replace(/^\/+/, ''); },
            getManifest: function() { return ${manifestObj.toString()}; },
            onMessage: {
              addListener: function(fn){ if (typeof fn === 'function') listeners.push(fn); },
              removeListener: function(fn){ listeners = listeners.filter(function(x){ return x !== fn; }); }
            },
            onConnect: {
              addListener: function(fn){ if (typeof fn === 'function') portListeners.push(fn); },
              removeListener: function(fn){ portListeners = portListeners.filter(function(x){ return x !== fn; }); }
            },
            onInstalled: {
              addListener: function(fn) {
                if (typeof fn === 'function') {
                  installedListeners.push(fn);
                  if (${if (isBackground) "true" else "false"}) {
                    setTimeout(function(){
                      try {
                        doStorageGet(null, function(st){
                          var keys = st ? Object.keys(st) : [];
                          var hasOtherKeys = keys.some(function(k){ return k !== '__extInstalledVer'; });
                          if (!st || st.__extInstalledVer !== EXT_VER || !hasOtherKeys) {
                            Promise.resolve(fn({ reason: 'install' })).then(function(){
                              doStorageSet({ __extInstalledVer: EXT_VER });
                            }, function(){});
                          }
                        });
                      } catch(e){}
                    }, 15);
                  }
                }
              },
              removeListener: function(){}
            },
            onStartup: noopEvent(),
            connect: function(opts) {
              var portId = 'p_${safeSuffix}_s' + SLOT_IDX + '_' + FRAME_NONCE + '_' + (seq++);
              var pListeners = [];
              contentPorts[portId] = pListeners;
              var curUrl = '';
              try { curUrl = String(location.href || ''); } catch(e){}
              if (G && typeof G.connectPortFromContent === 'function') {
                try { G.connectPortFromContent(EXT_ID, SLOT_IDX, portId, (opts && opts.name) || 'port', curUrl, isTopFrame); } catch(e){}
              }
              return {
                name: (opts && opts.name) || 'port',
                postMessage: function(m){
                  if (G && typeof G.postPortMessageToBackground === 'function') {
                    try { G.postPortMessageToBackground(EXT_ID, portId, JSON.stringify(m === undefined ? {} : m)); } catch(e){}
                  } else {
                    sendMsgImpl(m).catch(function(){});
                  }
                },
                onMessage: { addListener: function(fn){ if (typeof fn === 'function') pListeners.push(fn); }, removeListener: function(){} },
                onDisconnect: noopEvent(),
                disconnect: function(){ delete contentPorts[portId]; }
              };
            },
            sendMessage: sendMsgImpl
          },
          storage: {
            __isMetaExtShim: true,
            local: storageArea,
            sync: storageArea,
            managed: storageArea,
            session: sessionArea,
            onChanged: {
              addListener: function(fn){ if (typeof fn === 'function') storageListeners.push(fn); },
              removeListener: function(fn){ storageListeners = storageListeners.filter(function(x){ return x !== fn; }); }
            }
          },
          tabs: {
            query: function(q, cb){
              var arr = [{ id: 1000 + (SLOT_IDX >= 0 ? SLOT_IDX : 0), active: true, url: location.href }];
              try {
                if (B && typeof B.queryTabs === 'function') {
                  var raw = JSON.parse(B.queryTabs() || '[]');
                  if (Array.isArray(raw) && raw.length > 0) arr = raw;
                }
              } catch(e){}
              if (typeof cb === 'function') cb(arr);
              return Promise.resolve(arr);
            },
            get: function(tabId, cb){
              var t = { id: Number(tabId) || 1000, active: true, url: location.href };
              try {
                if (B && typeof B.getTabInfo === 'function') {
                  t = JSON.parse(B.getTabInfo(Number(tabId) || 1000));
                }
              } catch(e){}
              if (typeof cb === 'function') cb(t);
              return Promise.resolve(t);
            },
            sendMessage: function(tabId, msg, optsOrCb, maybeCb){
              var sIdx = Number(tabId) >= 1000 ? (Number(tabId) - 1000) % 4 : 0;
              var cb = typeof optsOrCb === 'function' ? optsOrCb : (typeof maybeCb === 'function' ? maybeCb : null);
              var tabReqId = 'tm_${safeSuffix}_' + (seq++);
              var promise = new Promise(function(resolve) {
                if (!B) { resolve(undefined); return; }
                pendingTabMsgs[tabReqId] = resolve;
                setTimeout(function(){
                  if (pendingTabMsgs[tabReqId]) {
                    delete pendingTabMsgs[tabReqId];
                    resolve(undefined);
                  }
                }, 15000);
                if (typeof B.sendToTabWithReply === 'function') {
                  B.sendToTabWithReply(tabReqId, sIdx, JSON.stringify(msg === undefined ? {} : msg));
                } else if (typeof B.sendToTab === 'function') {
                  B.sendToTab(sIdx, JSON.stringify(msg === undefined ? {} : msg));
                  delete pendingTabMsgs[tabReqId];
                  resolve({});
                } else {
                  delete pendingTabMsgs[tabReqId];
                  resolve(undefined);
                }
              });
              if (cb) promise.then(function(r){ try { cb(r); } catch(e){} });
              return promise;
            },
            executeScript: function(tabIdOrDetails, detailsOrCb, maybeCb){
              var tabId = typeof tabIdOrDetails === 'number' ? tabIdOrDetails : 1000;
              var details = typeof tabIdOrDetails === 'object' ? tabIdOrDetails : (typeof detailsOrCb === 'object' ? detailsOrCb : {});
              var cb = typeof detailsOrCb === 'function' ? detailsOrCb : maybeCb;
              return execScriptImpl({
                target: { tabId: tabId, allFrames: Boolean(details.allFrames) },
                files: details.file ? [details.file] : (details.files || []),
                func: details.code ? new Function(details.code) : details.func
              }, cb);
            },
            insertCSS: function(tabIdOrDetails, detailsOrCb, maybeCb){
              var tabId = typeof tabIdOrDetails === 'number' ? tabIdOrDetails : 1000;
              var details = typeof tabIdOrDetails === 'object' ? tabIdOrDetails : (typeof detailsOrCb === 'object' ? detailsOrCb : {});
              var cb = typeof detailsOrCb === 'function' ? detailsOrCb : maybeCb;
              return insertCssImpl({
                target: { tabId: tabId, allFrames: Boolean(details.allFrames) },
                files: details.file ? [details.file] : (details.files || []),
                css: details.code || ''
              }, cb);
            },
            create: function(opts, cb){ var t = { id: 1000, url: (opts && opts.url) || 'about:blank', active: true }; if (cb) cb(t); return Promise.resolve(t); },
            update: function(id, opts, cb){ var t = { id: id || 1000, url: (opts && opts.url) || location.href, active: true }; if (cb) cb(t); return Promise.resolve(t); },
            remove: function(id, cb){ if (cb) cb(); return Promise.resolve(); },
            reload: function(id, opts, cb){ if (typeof opts === 'function') cb = opts; if (cb) cb(); return Promise.resolve(); },
            onUpdated: { addListener: function(fn){ if (typeof fn === 'function') tabUpdatedListeners.push(fn); }, removeListener: function(){} },
            onRemoved: noopEvent(),
            onCreated: noopEvent(),
            onActivated: noopEvent()
          },
          offscreen: {
            Reason: { DOM_PARSER: 'DOM_PARSER', DOM_SCRAPING: 'DOM_SCRAPING', AUDIO_PLAYBACK: 'AUDIO_PLAYBACK', BLOBS: 'BLOBS', WORKERS: 'WORKERS' },
            hasDocument: function(cb){
              var has = B && B.hasOffscreen ? Boolean(B.hasOffscreen()) : false;
              if (typeof cb === 'function') cb(has);
              return Promise.resolve(has);
            },
            createDocument: function(opts, cb){
              if (B && B.createOffscreen && opts && opts.url) B.createOffscreen(String(opts.url));
              return new Promise(function(resolve){
                setTimeout(function(){ if (typeof cb === 'function') cb(); resolve(); }, 120);
              });
            },
            closeDocument: function(cb){
              if (B && B.closeOffscreen) B.closeOffscreen();
              if (typeof cb === 'function') cb();
              return Promise.resolve();
            }
          },
          action: actionApi,
          browserAction: actionApi,
          alarms: {
            create: function(name, info){
              var nm = typeof name === 'string' ? name : 'default';
              var inf = typeof name === 'object' ? name : (info || {});
              var delayMs = Math.max(500, ((inf.periodInMinutes || inf.delayInMinutes || 0.5) * 60000));
              if (alarmTimers[nm]) clearInterval(alarmTimers[nm]);
              alarmTimers[nm] = setInterval(function(){
                for (var i = 0; i < alarmListeners.length; i++) {
                  try { alarmListeners[i]({ name: nm, scheduledTime: Date.now() }); } catch(e){}
                }
              }, delayMs);
            },
            get: function(n, cb){ if (cb) cb(null); return Promise.resolve(null); },
            getAll: function(cb){ if (cb) cb([]); return Promise.resolve([]); },
            clear: function(n, cb){
              if (alarmTimers[n]) { clearInterval(alarmTimers[n]); delete alarmTimers[n]; }
              if (cb) cb(true);
              return Promise.resolve(true);
            },
            clearAll: function(cb){
              Object.keys(alarmTimers).forEach(function(k){ clearInterval(alarmTimers[k]); delete alarmTimers[k]; });
              if (cb) cb(true);
              return Promise.resolve(true);
            },
            onAlarm: { addListener: function(fn){ if (typeof fn === 'function') alarmListeners.push(fn); }, removeListener: function(){} }
          },
          scripting: {
            executeScript: execScriptImpl,
            insertCSS: insertCssImpl,
            registerContentScripts: function(scripts, cb){
              if (B && typeof B.registerDynamicScripts === 'function') B.registerDynamicScripts(JSON.stringify(scripts || []));
              if (cb) cb();
              return Promise.resolve();
            },
            getRegisteredContentScripts: function(o, cb){
              if (typeof o === 'function') cb = o;
              var arr = [];
              try { if (B && typeof B.getDynamicScriptsJson === 'function') arr = JSON.parse(B.getDynamicScriptsJson() || '[]'); } catch(e){}
              if (cb) cb(arr);
              return Promise.resolve(arr);
            },
            unregisterContentScripts: function(o, cb){
              var ids = (o && o.ids) || [];
              if (B && typeof B.unregisterDynamicScripts === 'function') B.unregisterDynamicScripts(JSON.stringify(ids));
              if (cb) cb();
              return Promise.resolve();
            }
          },
          windows: {
            getCurrent: function(cb){ var w = { id: 1, focused: true }; if (cb) cb(w); return Promise.resolve(w); },
            getLastFocused: function(cb){ var w = { id: 1, focused: true }; if (cb) cb(w); return Promise.resolve(w); },
            getAll: function(o, cb){ if (typeof o === 'function') cb = o; var a = [{ id: 1, focused: true }]; if (cb) cb(a); return Promise.resolve(a); },
            onFocusChanged: noopEvent()
          },
          permissions: {
            contains: function(p, cb){ if (cb) cb(true); return Promise.resolve(true); },
            request: function(p, cb){ if (cb) cb(true); return Promise.resolve(true); },
            getAll: function(cb){ var r = { origins: ['<all_urls>'], permissions: ['storage', 'scripting', 'tabs', 'webNavigation'] }; if (cb) cb(r); return Promise.resolve(r); },
            remove: function(p, cb){ if (cb) cb(true); return Promise.resolve(true); }
          },
          notifications: {
            create: function(a, b, cb){ if (typeof b === 'function') cb = b; if (cb) cb('n1'); return Promise.resolve('n1'); },
            clear: function(id, cb){ if (cb) cb(true); return Promise.resolve(true); },
            onClicked: noopEvent()
          },
          contextMenus: {
            create: function(){ return 'm1'; },
            update: function(id, p, cb){ if (cb) cb(); return Promise.resolve(); },
            remove: function(id, cb){ if (cb) cb(); return Promise.resolve(); },
            removeAll: function(cb){ if (cb) cb(); return Promise.resolve(); },
            onClicked: noopEvent()
          },
          webNavigation: {
            onBeforeNavigate: { addListener: function(fn){ if (typeof fn === 'function') navBeforeListeners.push(fn); }, removeListener: function(){} },
            onCommitted: { addListener: function(fn){ if (typeof fn === 'function') navCommittedListeners.push(fn); }, removeListener: function(){} },
            onCompleted: { addListener: function(fn){ if (typeof fn === 'function') navCompletedListeners.push(fn); }, removeListener: function(){} },
            onDOMContentLoaded: { addListener: function(fn){ if (typeof fn === 'function') navDomLoadedListeners.push(fn); }, removeListener: function(){} },
            getAllFrames: function(d, cb){
              var arr = [];
              try {
                if (B && typeof B.getAllFrames === 'function') {
                  arr = JSON.parse(B.getAllFrames(Number((d && d.tabId) || 1000)) || '[]');
                }
              } catch(e){}
              if (typeof cb === 'function') cb(arr);
              return Promise.resolve(arr);
            }
          },
          webRequest: {
            onBeforeRequest: noopEvent(),
            onBeforeSendHeaders: noopEvent(),
            onHeadersReceived: noopEvent(),
            onCompleted: noopEvent()
          },
          declarativeNetRequest: {
            updateDynamicRules: function(o, cb){ if (cb) cb(); return Promise.resolve(); },
            getDynamicRules: function(cb){ if (cb) cb([]); return Promise.resolve([]); }
          },
          i18n: { getMessage: function(k){ return k; } }
        };

        window['__metaExtChrome_' + EXT_ID] = extChromeObj;
        window.chrome = extChromeObj;
        window.browser = extChromeObj;
      })();
    """.trimIndent()
  }
}
