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
import com.example.model.DnrQueryRedirectRule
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
  private val pendingPortConnects = ConcurrentHashMap<String, ConcurrentLinkedQueue<PendingPortConnect>>()
  private val lastSenderSlots = ConcurrentHashMap<String, Int>()
  private val offscreenWebViews = ConcurrentHashMap<String, WebView>()
  private val pendingOffscreenCallbacks = ConcurrentHashMap<String, MutableList<() -> Unit>>()
  private val pageWebViewRefs = arrayOfNulls<WeakReference<WebView>>(4)
  private val pageUrlRefs = Array(4) { "about:blank" }
  private val pageStatusRefs = Array(4) { "complete" }
  private val slotUserAgents = Array(4) { DEFAULT_CHROME_UA }
  private val trackedFrames = Array(4) { ConcurrentHashMap<String, Pair<Boolean, Int>>() }
  private val frameSeqCounters = Array(4) { AtomicInteger(1) }
  private val dynamicContentScripts = ConcurrentHashMap<String, MutableList<Pair<String, ContentScriptRule>>>()
  private val runtimeDnrRules = ConcurrentHashMap<String, MutableList<Pair<Int, DnrQueryRedirectRule>>>()
  private var activePopupRef: WeakReference<Pair<String, WebView>>? = null

  private data class PendingBgMessage(
    val slotIndex: Int,
    val reqId: String,
    val msgJson: String,
    val senderUrl: String = "",
    val isTopFrame: Boolean = true,
  )

  private data class PendingPortConnect(
    val slotIndex: Int,
    val portId: String,
    val portName: String,
    val senderUrl: String,
    val isTopFrame: Boolean,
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

  fun resolveSlotFromTabId(tabId: Int): Int =
    when {
      tabId in 1000..1003 -> tabId - 1000
      tabId >= 1100 -> ((tabId / 1000) - 1).coerceIn(0, 3)
      else -> 0
    }

  private fun recordTrackedFrame(slotIndex: Int, frameUrl: String, isTopFrame: Boolean): Int {
    if (slotIndex !in 0..3 || frameUrl.isBlank() || frameUrl == "about:blank") return 0
    val map = trackedFrames[slotIndex]
    if (isTopFrame) {
      map[frameUrl] = true to 0
      return 0
    }
    val existing = map[frameUrl]
    if (existing != null) return existing.second
    val assignedId = frameSeqCounters[slotIndex].getAndIncrement()
    map[frameUrl] = false to assignedId
    return assignedId
  }

  private fun findFrameUrlById(slotIndex: Int, frameId: Int): String? {
    if (slotIndex !in 0..3) return null
    for ((url, pair) in trackedFrames[slotIndex]) {
      if (pair.second == frameId) return url
    }
    return null
  }

  fun getAllRuntimeDnrRules(): List<DnrQueryRedirectRule> {
    val activeIds = extensionRepo.extensions.value.filter { it.enabled }.map { it.id }.toSet()
    val out = mutableListOf<DnrQueryRedirectRule>()
    for ((eid, list) in runtimeDnrRules) {
      if (eid in activeIds) {
        synchronized(list) {
          out.addAll(list.map { it.second })
        }
      }
    }
    return out
  }

  private fun evalInWorkerContexts(extId: String, js: String) {
    val bgWv = bgWebViews[extId]
    val offWv = offscreenWebViews[extId]
    bgWv?.let { wv -> wv.post { wv.evaluateJavascript(js, null) } }
    if (offWv != null && offWv !== bgWv) {
      offWv.post { offWv.evaluateJavascript(js, null) }
    }
    activePopupRef?.get()?.let { (pExtId, pwv) ->
      if (pExtId == extId && pwv !== bgWv && pwv !== offWv) {
        pwv.post { pwv.evaluateJavascript(js, null) }
      }
    }
  }

  private fun isEsModuleScript(rawJs: String, filePath: String, forceModule: Boolean = false): Boolean {
    if (forceModule || filePath.lowercase(Locale.US).endsWith(".mjs")) return true
    val headWithoutComments =
      rawJs
        .take(4096)
        .replace(Regex("/\\*[\\s\\S]*?\\*/"), "")
        .replace(Regex("(?m)^\\s*//.*$"), "")
    return Regex(
      "(?m)^\\s*(?:import\\s+(?:[A-Za-z_\$*\\{][^;\\n]*\\s+from\\s+['\"]|['\"][^'\"]+['\"])|export\\s+(?:default|const|let|var|function|class|\\{|\\*))"
    ).containsMatchIn(headWithoutComments)
  }

  private fun readFullManifestJson(ext: InstalledExtension): JSONObject {
    val parsed =
      runCatching {
        val raw = extensionRepo.readExtensionFile(ext, "manifest.json")
        if (!raw.isNullOrBlank()) JSONObject(raw) else null
      }.getOrNull()
    val obj = parsed ?: JSONObject()
    if (!obj.has("manifest_version")) obj.put("manifest_version", 3)
    if (!obj.has("name")) obj.put("name", ext.name)
    if (!obj.has("version")) obj.put("version", ext.version)
    if (!obj.has("description")) obj.put("description", ext.description)
    return obj
  }

  fun registerPageWebView(slotIndex: Int, webView: WebView?) {
    if (slotIndex in pageWebViewRefs.indices) {
      pageWebViewRefs[slotIndex] = if (webView != null) WeakReference(webView) else null
      if (webView == null) {
        pageUrlRefs[slotIndex] = "about:blank"
        pageStatusRefs[slotIndex] = "complete"
        trackedFrames[slotIndex].clear()
        frameSeqCounters[slotIndex].set(1)
      }
    }
  }

  fun updatePageUrl(slotIndex: Int, url: String, clearTrackedFrames: Boolean = false) {
    if (slotIndex in pageUrlRefs.indices && url.isNotBlank()) {
      val prevBase = pageUrlRefs[slotIndex].substringBefore('#')
      val nextBase = url.substringBefore('#')
      if (clearTrackedFrames && prevBase != nextBase && !url.startsWith("about:")) {
        trackedFrames[slotIndex].clear()
        frameSeqCounters[slotIndex].set(1)
      }
      pageUrlRefs[slotIndex] = url
      recordTrackedFrame(slotIndex, url, true)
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
        pendingPortConnects.remove(existingId)
        lastSenderSlots.remove(existingId)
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
                val looksLikeModule = isEsModuleScript(js, cleanRel, ext.backgroundModule)
                if (looksLikeModule) {
                  "<script type=\"module\" crossorigin=\"anonymous\" src=\"https://ext-${ext.id}.local/$cleanRel\"></script>"
                } else {
                  "<script crossorigin=\"anonymous\" src=\"https://ext-${ext.id}.local/$cleanRel\"></script>"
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
    isOffscreen: Boolean = false,
  ): WebView {
    return WebView(context).apply {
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
            val src = consoleMessage.sourceId().orEmpty()
            if (level == ConsoleMessage.MessageLevel.ERROR || level == ConsoleMessage.MessageLevel.WARNING) {
              Log.e(TAG, "[Ext:${ext.name}] $msg (line ${consoleMessage.lineNumber()})")
              onExtensionLog?.invoke(
                0,
                "[Ext:${ext.name}] $msg (line ${consoleMessage.lineNumber()})",
              )
            } else if (
              msg.contains("[Meta", ignoreCase = true) ||
                msg.contains("captcha", ignoreCase = true) ||
                msg.contains("solver", ignoreCase = true) ||
                msg.contains("[Ext", ignoreCase = true) ||
                src.contains(".local", ignoreCase = true)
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
                    flushPendingPortConnects(ext.id)
                    onExtensionLog?.invoke(0, "[Ext:${ext.name}] Background ready")
                  }
                },
                80L,
              )
            }
            if (isOffscreen) {
              view.postDelayed(
                {
                  if (offscreenWebViews[ext.id] === view) {
                    val cbs = pendingOffscreenCallbacks.remove(ext.id)
                    cbs?.forEach { runCatching { it.invoke() } }
                    onExtensionLog?.invoke(0, "[Ext:${ext.name}] Offscreen ready")
                  }
                },
                60L,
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

  private fun openOffscreenWebView(extId: String, relUrl: String, onReady: (() -> Unit)? = null) {
    val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId } ?: run {
      onReady?.invoke()
      return
    }
    if (onReady != null) {
      pendingOffscreenCallbacks.getOrPut(extId) { mutableListOf() }.add(onReady)
    }
    bgContainer.post {
      closeOffscreenWebView(extId)
      runCatching {
        val cleanRel =
          Uri.decode(
            relUrl
              .substringAfter("ext-$extId.local/", relUrl)
              .substringAfter("chrome-extension://$extId/", relUrl)
          ).trimStart('/').removePrefix("./")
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
        val offWv = createWorkerContextWebView(ext, markBgReadyOnFinish = false, isOffscreen = true)
        offscreenWebViews[extId] = offWv
        bgContainer.addView(offWv, FrameLayout.LayoutParams(1, 1))
        offWv.loadDataWithBaseURL("https://ext-$extId.local/$cleanRel", patched, "text/html", "UTF-8", null)
        offWv.postDelayed(
          {
            val cbs = pendingOffscreenCallbacks.remove(extId)
            cbs?.forEach { runCatching { it.invoke() } }
          },
          2500L,
        )
        onExtensionLog?.invoke(0, "[Ext:${ext.name}] Offscreen document loaded ($cleanRel)")
      }.onFailure {
        val cbs = pendingOffscreenCallbacks.remove(extId)
        cbs?.forEach { runCatching { it.invoke() } }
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
    val scheme = uri.scheme?.lowercase(Locale.US) ?: ""
    val host = uri.host?.lowercase(Locale.US) ?: return null
    val extId =
      when {
        scheme == "chrome-extension" && host.isNotBlank() -> host
        host.startsWith("ext-") && host.endsWith(".local") -> host.removePrefix("ext-").removeSuffix(".local")
        else -> return null
      }

    val reqOrigin = request.requestHeaders["Origin"] ?: request.requestHeaders["origin"]
    val allowOrigin = if (!reqOrigin.isNullOrBlank()) reqOrigin else "*"
    val corsHeaders = buildMap {
      put("Access-Control-Allow-Origin", allowOrigin)
      if (!reqOrigin.isNullOrBlank()) {
        put("Access-Control-Allow-Credentials", "true")
        put("Vary", "Origin")
      }
      put("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
      put("Access-Control-Allow-Headers", "*")
      put("Cross-Origin-Resource-Policy", "cross-origin")
    }
    if (request.method.equals("OPTIONS", ignoreCase = true)) {
      return WebResourceResponse("text/plain", "utf-8", 204, "No Content", corsHeaders, ByteArrayInputStream(ByteArray(0)))
    }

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
            var matchTarget = true;
            if (Array.isArray(d.targetFrameUrls) && d.targetFrameUrls.length > 0) {
              var baseCur = frameUrl.split('?')[0];
              matchTarget = d.targetFrameUrls.some(function(tu) {
                return tu === frameUrl || tu.split('?')[0] === baseCur;
              });
            }
            if (matchTarget) {
              if (d.targetExtId && window['__metaExtChrome_' + d.targetExtId]) {
                window.chrome = window['__metaExtChrome_' + d.targetExtId];
                window.browser = window.chrome;
              }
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
                if (d.execId) {
                  var replyPayload = {
                    __metaExtExecReply: true,
                    execId: d.execId,
                    frameUrl: frameUrl,
                    result: resolvedVal === undefined ? null : resolvedVal
                  };
                  try {
                    if (window.top && window.top !== window && typeof window.top.postMessage === 'function') {
                      window.top.postMessage(replyPayload, '*');
                    }
                  } catch(e){}
                  try {
                    if (ev.source && ev.source !== window.top && typeof ev.source.postMessage === 'function') {
                      ev.source.postMessage(replyPayload, '*');
                    }
                  } catch(e){}
                }
              }, function(){});
            }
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
      val snapshot = synchronized(dynList) { dynList.toList() }
      for ((_, rule) in snapshot) {
        if (ExtensionRepository.matchesRuleForUrl(rule, url, runAtFilter, requireAllFrames)) {
          out.add(ext to rule)
        }
      }
    }
    return out
  }

  fun notifyWebRequestEvent(
    slotIndex: Int,
    url: String,
    type: String = "sub_frame",
    stage: String = "onBeforeRequest",
  ) {
    if (slotIndex !in 0..3 || url.isBlank()) return
    val lower = url.lowercase(Locale.US)
    val isCaptchaSignal =
      lower.contains("recaptcha") ||
        lower.contains("hcaptcha") ||
        lower.contains("turnstile") ||
        lower.contains("challenges.cloudflare") ||
        lower.contains("arkoselabs") ||
        lower.contains("funcaptcha") ||
        lower.contains("geetest")
    if (!isCaptchaSignal) return
    val details =
      JSONObject().apply {
        put("requestId", "wr_${slotIndex}_${System.currentTimeMillis()}")
        put("url", url)
        put("method", "GET")
        put("type", type)
        put("tabId", 1000 + slotIndex)
        put("frameId", if (type == "main_frame") 0 else 1)
        put("parentFrameId", if (type == "main_frame") -1 else 0)
        put("timeStamp", System.currentTimeMillis())
      }
    val js =
      """
      (function(){
        if (window.__userExtDispatchWebRequest) {
          window.__userExtDispatchWebRequest(${JSONObject.quote(stage)}, ${JSONObject.quote(details.toString())});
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
        val looksLikeModule = isEsModuleScript(rawJs, cleanRel, forceModule = false)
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
              s.crossOrigin = 'anonymous';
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

    val fetchUrl = extensionRepo.rewriteUrlForDnr(url, "sub_frame", getAllRuntimeDnrRules())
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
            !k.equals("Connection", ignoreCase = true) &&
            !k.equals("If-None-Match", ignoreCase = true) &&
            !k.equals("If-Modified-Since", ignoreCase = true) &&
            !k.equals("If-Match", ignoreCase = true) &&
            !k.equals("If-Unmodified-Since", ignoreCase = true) &&
            !k.equals("Cache-Control", ignoreCase = true) &&
            !k.equals("Pragma", ignoreCase = true)
        ) {
          if (k.equals("User-Agent", ignoreCase = true)) hasUa = true
          if (k.equals("Accept-Language", ignoreCase = true)) hasLang = true
          if (k.equals("Accept", ignoreCase = true)) hasAccept = true
          runCatching { reqBuilder.header(k, v) }
        }
      }
      reqBuilder.header("Cache-Control", "no-cache")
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

        val groupedRules = allFrameRules.groupBy { it.first }
        if (isDocPath) {
          val matchedIds = groupedRules.keys.map { it.id }.toSet()
          for (ext in enabledExtensions) {
            if (ext.id !in matchedIds) {
              startPayload.append("<script>").append(safeInlineScript(buildExtensionShimJs(ext, isBackground = false, slotIndex = slotIndex))).append("</script>")
            }
          }
        }

        for ((ext, rules) in groupedRules) {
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

        recordTrackedFrame(slotIndex, fetchUrl, false)
        WebResourceResponse(
          "text/html",
          "UTF-8",
          200,
          "OK",
          mapOf(
            "Access-Control-Allow-Origin" to "*",
            "Cache-Control" to "no-store, no-cache, must-revalidate",
          ),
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
        append("<link rel=\"stylesheet\" crossorigin=\"anonymous\" href=\"https://ext-${ext.id}.local/$cleanCss\">")
      }
    }
    val deferAttr = if (defer) " defer" else ""
    for (jsRel in jsFiles) {
      val cleanJs = jsRel.trimStart('/').removePrefix("./")
      if (cleanJs.isNotBlank()) {
        val raw = extensionRepo.readExtensionFile(ext, cleanJs).orEmpty()
        val isMod = isEsModuleScript(raw, cleanJs, forceModule = false)
        val typeAttr = if (isMod) " type=\"module\"" else ""
        append("<script$typeAttr$deferAttr crossorigin=\"anonymous\" src=\"https://ext-${ext.id}.local/$cleanJs\"></script>")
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

  private fun broadcastToFramesJs(
    action: String,
    extId: String,
    p1: String,
    p2: String = "",
    targetFrameUrl: String = "",
  ): String {
    return """
      (function(act, eid, a, b, tfu){
        if (act === 'storage' && window.__userExtNotifyStorageChanged) window.__userExtNotifyStorageChanged(eid, a);
        if (act === 'resolve' && window.__userExtResolvePageMsg) window.__userExtResolvePageMsg(eid, a, b);
        if (act === 'fetchResolve' && window.__userExtResolveFrameFetch) window.__userExtResolveFrameFetch(eid, a, b);
        if (act === 'contentMsg' && window.__userExtDispatchToContent) window.__userExtDispatchToContent(eid, a, b, tfu);
        if (act === 'portConnect' && window.__userExtDispatchPortToContent) window.__userExtDispatchPortToContent(eid, a, b);
        if (act === 'portMsg' && window.__userExtDeliverPortMsgToContent) window.__userExtDeliverPortMsgToContent(eid, a, b);
        if (act === 'reinit' && window.__userExtReinitCaptcha) window.__userExtReinitCaptcha(a);
        function relay(win){
          try {
            for (var i = 0; i < win.frames.length; i++) {
              try {
                win.frames[i].postMessage({ __metaExtForward: act, extId: eid, a: a, b: b, tfu: tfu }, '*');
                relay(win.frames[i]);
              } catch(e){}
            }
          } catch(e){}
        }
        relay(window);
      })(${JSONObject.quote(action)}, ${JSONObject.quote(extId)}, ${JSONObject.quote(p1)}, ${JSONObject.quote(p2)}, ${JSONObject.quote(targetFrameUrl)});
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

  private fun flushPendingPortConnects(extId: String) {
    val queue = pendingPortConnects[extId] ?: return
    while (true) {
      val item = queue.poll() ?: break
      dispatchPortConnectToBackground(extId, item.slotIndex, item.portId, item.portName, item.senderUrl, item.isTopFrame)
    }
  }

  private fun dispatchPortConnectToBackground(
    extId: String,
    slotIndex: Int,
    portId: String,
    portName: String,
    senderUrl: String,
    isTopFrame: Boolean,
  ) {
    if (slotIndex in 0..3) {
      lastSenderSlots[extId] = slotIndex
    }
    val bgWv = bgWebViews[extId]
    val offWv = offscreenWebViews[extId]
    val isBgReady = bgWv != null && bgReadyFlags[extId] == true
    val hasBgSpec =
      extensionRepo.extensions.value.any {
        it.id == extId && it.enabled && (it.backgroundScripts.isNotEmpty() || !it.backgroundPage.isNullOrBlank())
      }
    if (!isBgReady && offWv == null && (bgWv != null || hasBgSpec)) {
      pendingPortConnects.getOrPut(extId) { ConcurrentLinkedQueue() }
        .add(PendingPortConnect(slotIndex, portId, portName, senderUrl, isTopFrame))
      if (bgWv == null) {
        bgContainer.post { syncBackgroundRunners() }
      }
      return
    }
    val tabUrl = if (slotIndex in pageUrlRefs.indices) pageUrlRefs[slotIndex] else ""
    val effUrl = senderUrl.ifBlank { tabUrl }
    val frameId =
      if (isTopFrame) 0
      else if (slotIndex in 0..3 && effUrl.isNotBlank()) recordTrackedFrame(slotIndex, effUrl, false)
      else 1
    val js =
      "window.__userExtOpenPortFromContent && window.__userExtOpenPortFromContent(${JSONObject.quote(portId)}, ${JSONObject.quote(portName)}, $slotIndex, ${JSONObject.quote(effUrl)}, $frameId, ${JSONObject.quote(tabUrl)});"
    evalInWorkerContexts(extId, js)
  }

  private fun dispatchMessageToBackground(
    extId: String,
    slotIndex: Int,
    reqId: String,
    msgJson: String,
    senderUrl: String = "",
    isTopFrame: Boolean = true,
  ) {
    if (slotIndex in 0..3) {
      lastSenderSlots[extId] = slotIndex
    }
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
    val frameId =
      if (isTopFrame) 0
      else if (slotIndex in 0..3 && effSenderUrl.isNotBlank()) recordTrackedFrame(slotIndex, effSenderUrl, false)
      else 1
    val callJs =
      "window.__userExtDispatch && window.__userExtDispatch(${JSONObject.quote(reqId)}, $slotIndex, ${JSONObject.quote(msgJson)}, 0, ${JSONObject.quote(effSenderUrl)}, $frameId, ${JSONObject.quote(tabUrl)});"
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
        recordTrackedFrame(slotIndex, senderUrl, isTopFrame)
      }
      dispatchMessageToBackground(extId, slotIndex, reqId, msgJson, senderUrl, isTopFrame)
    }

    @JavascriptInterface
    fun replyToBackgroundFromContent(extId: String, tabReqId: String, replyJson: String) {
      pendingTabReplies.remove(tabReqId)
      val evalJs =
        "window.__userExtResolveTabMsg && window.__userExtResolveTabMsg(${JSONObject.quote(tabReqId)}, ${JSONObject.quote(replyJson)});"
      evalInWorkerContexts(extId, evalJs)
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
      dispatchPortConnectToBackground(extId, slotIndex, portId, portName, senderUrl, isTopFrame)
    }

    @JavascriptInterface
    fun postPortMessageToBackground(extId: String, portId: String, msgJson: String) {
      val js =
        "window.__userExtDeliverPortMsgToBg && window.__userExtDeliverPortMsgToBg(${JSONObject.quote(portId)}, ${JSONObject.quote(msgJson)});"
      evalInWorkerContexts(extId, js)
    }

    @JavascriptInterface
    fun nativeFetch(extId: String, slotIndex: Int, reqId: String, url: String, method: String, headersJson: String, body: String) {
      executePageNativeFetch(extId, slotIndex, reqId, url, method, headersJson, body.toByteArray(Charsets.UTF_8), method.equals("GET", true) || method.equals("HEAD", true))
    }

    @JavascriptInterface
    fun nativeFetchBase64(extId: String, slotIndex: Int, reqId: String, url: String, method: String, headersJson: String, bodyBase64: String) {
      val decoded = runCatching { Base64.decode(bodyBase64, Base64.DEFAULT) }.getOrNull() ?: ByteArray(0)
      executePageNativeFetch(extId, slotIndex, reqId, url, method, headersJson, decoded, method.equals("GET", true) || method.equals("HEAD", true))
    }

    private fun executePageNativeFetch(
      extId: String,
      slotIndex: Int,
      reqId: String,
      url: String,
      method: String,
      headersJson: String,
      bodyBytes: ByteArray,
      isGetLike: Boolean,
    ) {
      scope.launch {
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
            val resp =
              NativeHttpClient.executeBytes(
                url = url,
                method = method,
                headers = hMap,
                bodyBytes = if (isGetLike) null else bodyBytes,
              )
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
        val targetSlot = slotIndex.coerceIn(0, 3)
        val wv = pageWebViewRefs.getOrNull(targetSlot)?.get() ?: return@launch
        val pageJs = broadcastToFramesJs("fetchResolve", extId, reqId, resultJson)
        wv.post { wv.evaluateJavascript(pageJs, null) }
      }
    }

    @JavascriptInterface
    fun registerFrameUrl(slotIndex: Int, frameUrl: String, isTopFrame: Boolean) {
      recordTrackedFrame(slotIndex, frameUrl, isTopFrame)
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
    fun getLastSenderSlot(): Int = lastSenderSlots[extId] ?: -1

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
      val slot = resolveSlotFromTabId(tabId)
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
      val slot = resolveSlotFromTabId(tabId)
      val arr = JSONArray()
      val entries = trackedFrames[slot].entries.sortedBy { it.value.second }
      for ((fUrl, pair) in entries) {
        val (isTop, fId) = pair
        arr.put(
          JSONObject().apply {
            put("frameId", fId)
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
      val js = broadcastToFramesJs("contentMsg", extId, msgJson, "", "")
      targetWv.post { targetWv.evaluateJavascript(js, null) }
    }

    @JavascriptInterface
    fun sendToTabWithReply(tabReqId: String, slotIndex: Int, msgJson: String) {
      sendToTabWithReply(tabReqId, slotIndex, msgJson, -1)
    }

    @JavascriptInterface
    fun sendToTabWithReply(tabReqId: String, slotIndex: Int, msgJson: String, frameId: Int) {
      val targetSlot = slotIndex.coerceIn(0, 3)
      val targetWv = pageWebViewRefs.getOrNull(targetSlot)?.get()
      if (targetWv == null) {
        val evalJs = "window.__userExtResolveTabMsg && window.__userExtResolveTabMsg(${JSONObject.quote(tabReqId)}, 'null');"
        evalInWorkerContexts(extId, evalJs)
        return
      }
      val targetFrameUrl =
        when {
          frameId == 0 -> "__TOP_ONLY__"
          frameId > 0 -> findFrameUrlById(targetSlot, frameId).orEmpty()
          else -> ""
        }
      pendingTabReplies[tabReqId] = extId to targetSlot
      val js = broadcastToFramesJs("contentMsg", extId, msgJson, tabReqId, targetFrameUrl)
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
      executeScriptInTab(reqId, tabId, allFrames, "[]", filesJson, funcStr, argsJson)
    }

    @JavascriptInterface
    fun executeScriptInTab(
      reqId: String,
      tabId: Int,
      allFrames: Boolean,
      frameIdsJson: String,
      filesJson: String,
      funcStr: String,
      argsJson: String,
    ) {
      scope.launch(Dispatchers.Main.immediate) {
        val slot = resolveSlotFromTabId(tabId)
        val wv = pageWebViewRefs.getOrNull(slot)?.get()
        val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId }
        if (wv == null || ext == null) {
          val replyJs =
            "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, '[]');"
          evalInWorkerContexts(extId, replyJs)
          return@launch
        }

        val frameIdsArr = runCatching { JSONArray(frameIdsJson) }.getOrNull()
        val requestedFrameIds =
          if (frameIdsArr != null && frameIdsArr.length() > 0) {
            (0 until frameIdsArr.length()).map { frameIdsArr.optInt(it, -1) }.filter { it >= 0 }
          } else {
            emptyList()
          }
        val runTopFrame = requestedFrameIds.isEmpty() || 0 in requestedFrameIds
        val targetSubframeIds = requestedFrameIds.filter { it > 0 }
        val runSubframes = allFrames || targetSubframeIds.isNotEmpty()
        val targetFrameUrls = JSONArray().apply {
          for (fid in targetSubframeIds) {
            findFrameUrlById(slot, fid)?.let { put(it) }
          }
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
            if (runTopFrame) {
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
              results.put(JSONObject().apply { put("frameId", 0); put("result", JSONObject.NULL) })
            }
            if (runSubframes) {
              val frameExec =
                """
                (function(){
                  var cmd = {
                    __metaExtExecCmd: true,
                    action: 'evalFunc',
                    targetExtId: ${JSONObject.quote(extId)},
                    targetFrameUrls: $targetFrameUrls,
                    funcStr: ${JSONObject.quote("function(){ $sanitized }")},
                    args: []
                  };
                  for (var k = 0; k < window.frames.length; k++) {
                    try { window.frames[k].postMessage(cmd, '*'); } catch(e){}
                  }
                })();
                """.trimIndent()
              wv.evaluateJavascript(frameExec, null)
              for (fid in targetSubframeIds) {
                results.put(JSONObject().apply { put("frameId", fid); put("result", JSONObject.NULL) })
              }
            }
          }
          val replyJs =
            "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, ${JSONObject.quote(results.toString())});"
          evalInWorkerContexts(extId, replyJs)
          return@launch
        }

        if (funcStr.isBlank()) {
          val replyJs =
            "window.__userExtResolveExecScript && window.__userExtResolveExecScript(${JSONObject.quote(reqId)}, '[]');"
          evalInWorkerContexts(extId, replyJs)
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
              if (window['__metaExtChrome_' + ${JSONObject.quote(extId)}]) {
                window.chrome = window['__metaExtChrome_' + ${JSONObject.quote(extId)}];
                window.browser = window.chrome;
              }
              var __fn = ($funcStr);
              var __args = $escapedArgs;
              var __runTop = ${if (runTopFrame) "true" else "false"};
              var __runSub = ${if (runSubframes) "true" else "false"};
              var __topPromise = __runTop ? Promise.resolve(__fn.apply(null, __args)) : Promise.resolve(undefined);
              __topPromise.then(function(topRes) {
                var out = __runTop ? [{ frameId: 0, result: topRes === undefined ? null : topRes }] : [];
                if (!__runSub || !window.frames || window.frames.length === 0) {
                  __reply(out);
                  return;
                }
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
                      targetExtId: ${JSONObject.quote(extId)},
                      targetFrameUrls: $targetFrameUrls,
                      funcStr: ${JSONObject.quote(funcStr)},
                      args: __args
                    }, '*');
                  } catch(e){}
                }
                setTimeout(finishNow, 380);
              }, function() {
                __reply(__runTop ? [{ frameId: 0, result: null }] : []);
              });
            } catch(e) {
              __reply([]);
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
        evalInWorkerContexts(extId, replyJs)
      }
    }

    @JavascriptInterface
    fun insertCssInTab(reqId: String, tabId: Int, allFrames: Boolean, filesJson: String, cssText: String) {
      insertCssInTab(reqId, tabId, allFrames, "[]", filesJson, cssText)
    }

    @JavascriptInterface
    fun insertCssInTab(
      reqId: String,
      tabId: Int,
      allFrames: Boolean,
      frameIdsJson: String,
      filesJson: String,
      cssText: String,
    ) {
      scope.launch(Dispatchers.Main.immediate) {
        val slot = resolveSlotFromTabId(tabId)
        val wv = pageWebViewRefs.getOrNull(slot)?.get()
        val ext = extensionRepo.extensions.value.firstOrNull { it.id == extId }
        if (wv != null && ext != null) {
          val frameIdsArr = runCatching { JSONArray(frameIdsJson) }.getOrNull()
          val requestedFrameIds =
            if (frameIdsArr != null && frameIdsArr.length() > 0) {
              (0 until frameIdsArr.length()).map { frameIdsArr.optInt(it, -1) }.filter { it >= 0 }
            } else {
              emptyList()
            }
          val runTopFrame = requestedFrameIds.isEmpty() || 0 in requestedFrameIds
          val targetSubframeIds = requestedFrameIds.filter { it > 0 }
          val runSubframes = allFrames || targetSubframeIds.isNotEmpty()
          val targetFrameUrls = JSONArray().apply {
            for (fid in targetSubframeIds) {
              findFrameUrlById(slot, fid)?.let { put(it) }
            }
          }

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
            if (runTopFrame) {
              val topJs = "($injectFn)(${JSONObject.quote(combined)});"
              wv.evaluateJavascript(topJs, null)
            }
            if (runSubframes) {
              val frameJs =
                """
                (function(){
                  var cmd = {
                    __metaExtExecCmd: true,
                    action: 'evalFunc',
                    targetFrameUrls: $targetFrameUrls,
                    funcStr: ${JSONObject.quote(injectFn)},
                    args: [${JSONObject.quote(combined)}]
                  };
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
        evalInWorkerContexts(extId, replyJs)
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
    fun createOffscreenAsync(reqId: String, url: String) {
      openOffscreenWebView(extId, url) {
        val evalJs =
          "window.__userExtResolveOffscreen && window.__userExtResolveOffscreen(${JSONObject.quote(reqId)});"
        evalInWorkerContexts(extId, evalJs)
      }
    }

    @JavascriptInterface
    fun closeOffscreen() {
      closeOffscreenWebView(extId)
    }

    @JavascriptInterface
    fun hasOffscreen(): Boolean = offscreenWebViews.containsKey(extId)

    @JavascriptInterface
    fun updateDynamicRules(optsJson: String) {
      val obj = runCatching { JSONObject(optsJson) }.getOrNull() ?: return
      val list = runtimeDnrRules.getOrPut(extId) { mutableListOf() }
      synchronized(list) {
        val removeIds = mutableSetOf<Int>()
        obj.optJSONArray("removeRuleIds")?.let { arr ->
          for (i in 0 until arr.length()) removeIds.add(arr.optInt(i, -1))
        }
        if (removeIds.isNotEmpty()) {
          list.removeAll { it.first in removeIds }
        }
        val addArr = obj.optJSONArray("addRules") ?: return
        for (i in 0 until addArr.length()) {
          val r = addArr.optJSONObject(i) ?: continue
          val id = r.optInt("id", i + 1)
          val action = r.optJSONObject("action") ?: continue
          val actionType = action.optString("type", "")
          if (!actionType.equals("redirect", ignoreCase = true)) continue
          val qParams = mutableMapOf<String, String>()
          val addParams =
            action.optJSONObject("redirect")?.optJSONObject("transform")?.optJSONObject("queryTransform")
              ?.optJSONArray("addOrReplaceParams")
          if (addParams != null) {
            for (j in 0 until addParams.length()) {
              val p = addParams.optJSONObject(j) ?: continue
              val k = p.optString("key")
              if (k.isNotBlank()) qParams[k] = p.optString("value")
            }
          }
          if (qParams.isEmpty()) continue
          val cond = r.optJSONObject("condition") ?: continue
          val regexFilter =
            cond.optString("regexFilter").ifBlank {
              val urlFilter = cond.optString("urlFilter")
              if (urlFilter.isNotBlank()) Regex.escape(urlFilter.trim('|', '*')) else ""
            }
          if (regexFilter.isBlank()) continue
          val rTypes = mutableListOf<String>()
          cond.optJSONArray("resourceTypes")?.let { rtArr ->
            for (j in 0 until rtArr.length()) rtArr.optString(j).takeIf { it.isNotBlank() }?.let { rTypes.add(it) }
          }
          list.removeAll { it.first == id }
          list.add(id to DnrQueryRedirectRule(regexFilter = regexFilter, resourceTypes = rTypes, queryParams = qParams))
        }
      }
    }

    @JavascriptInterface
    fun getDynamicRulesJson(): String {
      val list = runtimeDnrRules[extId] ?: return "[]"
      val arr = JSONArray()
      synchronized(list) {
        for ((id, rule) in list) {
          arr.put(
            JSONObject().apply {
              put("id", id)
              put("condition", JSONObject().apply {
                put("regexFilter", rule.regexFilter)
                put("resourceTypes", JSONArray(rule.resourceTypes))
              })
              put("action", JSONObject().apply {
                put("type", "redirect")
                put("queryParams", JSONObject(rule.queryParams))
              })
            }
          )
        }
      }
      return arr.toString()
    }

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
      executeNativeFetchInternal(reqId, url, method, headersJson, body.toByteArray(Charsets.UTF_8), isGetLike = method.equals("GET", true) || method.equals("HEAD", true))
    }

    @JavascriptInterface
    fun nativeFetchBase64(reqId: String, url: String, method: String, headersJson: String, bodyBase64: String) {
      val decoded = runCatching { Base64.decode(bodyBase64, Base64.DEFAULT) }.getOrNull() ?: ByteArray(0)
      executeNativeFetchInternal(reqId, url, method, headersJson, decoded, isGetLike = method.equals("GET", true) || method.equals("HEAD", true))
    }

    private fun executeNativeFetchInternal(
      reqId: String,
      url: String,
      method: String,
      headersJson: String,
      bodyBytes: ByteArray,
      isGetLike: Boolean,
    ) {
      scope.launch {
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
            val resp =
              NativeHttpClient.executeBytes(
                url = url,
                method = method,
                headers = hMap,
                bodyBytes = if (isGetLike) null else bodyBytes,
              )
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
        evalInWorkerContexts(extId, evalJs)
      }
    }
  }

  private fun parseVal(raw: String): Any {
    val t = raw.trim()
    return runCatching {
      when {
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
      lower.endsWith(".mp3") -> "audio/mpeg"
      lower.endsWith(".wav") -> "audio/wav"
      lower.endsWith(".ogg") -> "audio/ogg"
      lower.endsWith(".woff2") -> "font/woff2"
      lower.endsWith(".woff") -> "font/woff"
      lower.endsWith(".ttf") -> "font/ttf"
      lower.endsWith(".txt") -> "text/plain"
      lower.endsWith(".onnx") || lower.endsWith(".ort") || lower.endsWith(".tflite") || lower.endsWith(".bin") || lower.endsWith(".pb") -> "application/octet-stream"
      else -> "application/octet-stream"
    }
  }

  internal fun buildExtensionShimJs(
    ext: InstalledExtension,
    isBackground: Boolean,
    slotIndex: Int,
  ): String {
    val extId = ext.id
    val safeSuffix = extId.replace("-", "_")
    val manifestObj = readFullManifestJson(ext)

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
        var webReqBeforeListeners = [];
        var webReqCompletedListeners = [];
        var alarmTimers = {};
        var pendingFetch = {};
        var pendingMsgs = {};
        var pendingTabMsgs = {};
        var pendingExecs = {};
        var bgPorts = {};
        var pendingOffscreen = {};
        var contentPorts = {};
        var memSessionStore = {};
        var seq = 1;

        var resolveSlotJs = function(tabId) {
          var tid = Number(tabId) || 1000;
          if (tid >= 1000 && tid <= 1003) return tid - 1000;
          if (tid >= 1100) return Math.max(0, Math.min(3, Math.floor(tid / 1000) - 1));
          return 0;
        };

        var matchesFrameFilter = function(tfu) {
          if (!tfu) return true;
          if (tfu === '__TOP_ONLY__') return isTopFrame;
          var cur = '';
          try { cur = String(location.href || ''); } catch(e){}
          if (!cur) return false;
          return cur === tfu || cur.split('?')[0] === tfu.split('?')[0];
        };

        window.__userExtResolveOffscreen = function(reqId) {
          if (pendingOffscreen[reqId]) {
            var fn = pendingOffscreen[reqId];
            delete pendingOffscreen[reqId];
            fn();
          }
        };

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

        function invokeContentListeners(msg, tabReqId, tfu) {
          if (!matchesFrameFilter(tfu)) return;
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
        window.__userExtDispatchToContent = function(targetExtId, msgJson, tabReqId, tfu) {
          if (targetExtId === EXT_ID) {
            try {
              invokeContentListeners(JSON.parse(msgJson || '{}'), tabReqId, tfu);
            } catch(e){}
          }
          if (typeof prevDispatchContent === 'function') prevDispatchContent(targetExtId, msgJson, tabReqId, tfu);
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

        window.__userExtDispatchWebRequest = function(stage, detailsJson) {
          try {
            var details = JSON.parse(detailsJson || '{}');
            var arr = stage === 'onCompleted' ? webReqCompletedListeners : webReqBeforeListeners;
            for (var i = 0; i < arr.length; i++) {
              try { arr[i](details); } catch(e){}
            }
          } catch(e){}
        };

        var prevResolveFrameFetch = window.__userExtResolveFrameFetch;
        window.__userExtResolveFrameFetch = function(targetExtId, id, json) {
          if (targetExtId === EXT_ID && pendingFetch[id]) {
            window.__userExtResolve(id, json);
            return;
          }
          if (typeof prevResolveFrameFetch === 'function') prevResolveFrameFetch(targetExtId, id, json);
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
            } else if (d.__metaExtForward === 'fetchResolve' && pendingFetch[d.a]) {
              window.__userExtResolve(d.a, d.b);
            } else if (d.__metaExtForward === 'storage') {
              try {
                var ch = JSON.parse(d.a || '{}');
                for (var i = 0; i < storageListeners.length; i++) {
                  try { storageListeners[i](ch, 'local'); } catch(e){}
                }
              } catch(e){}
            } else if (d.__metaExtForward === 'contentMsg') {
              try {
                invokeContentListeners(JSON.parse(d.a || '{}'), d.b || '', d.tfu || '');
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
          var retryCount = Number(retryAttempt) || 0;
          if (listeners.length === 0 && retryCount < 4) {
            setTimeout(function() {
              window.__userExtDispatch(reqId, fromSlot, msgJson, retryCount + 1, senderUrl, frameId, tabUrl);
            }, 100 + retryCount * 150);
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
          var hasCallbackAsync = false;
          var promises = [];
          for (var i = 0; i < listeners.length; i++) {
            try {
              var r = listeners[i](msg, senderObj, sendResponse);
              if (r === true) {
                hasCallbackAsync = true;
              } else if (r && typeof r.then === 'function') {
                promises.push(Promise.resolve(r).then(function(val){
                  if (val !== undefined && !replied) sendResponse(val);
                }, function(){}));
              }
            } catch(e){
              if (B && B.logMsg) B.logMsg('onMessage err: ' + (e && e.message || e));
            }
          }
          if (!hasCallbackAsync && promises.length > 0) {
            Promise.all(promises).then(function(){
              if (!replied) {
                replied = true;
                if (B && B.replyFromBackground) B.replyFromBackground(Number(fromSlot), String(reqId), '__NO_HANDLER__');
              }
            });
          } else if (!hasCallbackAsync && promises.length === 0 && !replied) {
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

        var rewriteExtUrl = function(rawU) {
          var u = String(rawU || '');
          if (u.indexOf('chrome-extension://') === 0) {
            return u.replace(/^chrome-extension:\/\/([^\/]+)\/?/, 'https://ext-$1.local/');
          }
          return u;
        };

        if (typeof window.Worker === 'function') {
          var OrigWorker = window.Worker;
          window.Worker = function(scriptURL, options) {
            var rawU = typeof scriptURL === 'string' ? scriptURL : String(scriptURL || '');
            var u = rewriteExtUrl(rawU);
            var isModuleWorker = options && options.type === 'module';
            if (!isModuleWorker && u.indexOf('https://ext-' + EXT_ID + '.local/') === 0) {
              try {
                var xhr = new XMLHttpRequest();
                xhr.open('GET', u, false);
                xhr.send(null);
                if (xhr.status >= 200 && xhr.status < 400 && xhr.responseText) {
                  var extRoot = 'https://ext-' + EXT_ID + '.local/';
                  var baseUrl = u.split(/[?#]/)[0].replace(/[^/]*$/, '');
                  var prelude = '(function(){\n'
                    + 'var _eb=' + JSON.stringify(baseUrl) + ',_er=' + JSON.stringify(extRoot) + ',_eid=' + JSON.stringify(EXT_ID) + ';\n'
                    + 'var _res=function(p){p=String(p||"");if(p.indexOf("chrome-extension://")===0)return p.replace(/^chrome-extension:\\/\\/([^\\/]+)\\/?/,"https://ext-$1.local/");if(/^(https?:|blob:|data:)/i.test(p))return p;if(p.charAt(0)==="/")return _er+p.slice(1);return _eb+p.replace(/^\\.\\//,"");};\n'
                    + 'self.chrome=self.chrome||{};\n'
                    + 'self.chrome.runtime=self.chrome.runtime||{id:_eid,getURL:function(p){return _er+String(p||"").replace(/^\\/+/,"");}};\n'
                    + 'self.browser=self.chrome;\n'
                    + 'if(typeof self.importScripts==="function"){var _ois=self.importScripts;self.importScripts=function(){var a=[];for(var i=0;i<arguments.length;i++)a.push(_res(arguments[i]));return _ois.apply(self,a);};}\n'
                    + 'if(typeof self.fetch==="function"){var _of=self.fetch;self.fetch=function(inp,init){if(typeof inp==="string")inp=_res(inp);else if(inp&&typeof URL!=="undefined"&&inp instanceof URL)inp=_res(inp.href);return _of.call(self,inp,init);};}\n'
                    + 'if(typeof self.XMLHttpRequest==="function"){var _ox=self.XMLHttpRequest.prototype.open;self.XMLHttpRequest.prototype.open=function(m,url){var args=Array.prototype.slice.call(arguments);args[1]=_res(url);return _ox.apply(this,args);};}\n'
                    + '})();\n';
                  var blobUrl = URL.createObjectURL(new Blob([prelude + xhr.responseText], { type: 'application/javascript' }));
                  return new OrigWorker(blobUrl, options);
                }
              } catch(e){}
            }
            return new OrigWorker(u || scriptURL, options);
          };
          window.Worker.prototype = OrigWorker.prototype;
        }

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

        var bytesToBase64 = function(bytes) {
          var bin = '';
          var chunk = 8192;
          for (var i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
          }
          return btoa(bin);
        };

        var encodeFetchBody = function(bodyVal, headersOut) {
          if (bodyVal === undefined || bodyVal === null) return Promise.resolve({ isBinary: false, text: '' });
          if (typeof bodyVal === 'string') return Promise.resolve({ isBinary: false, text: bodyVal });
          if (typeof URLSearchParams !== 'undefined' && bodyVal instanceof URLSearchParams) {
            if (!headersOut['content-type'] && !headersOut['Content-Type']) {
              headersOut['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
            }
            return Promise.resolve({ isBinary: false, text: bodyVal.toString() });
          }
          if (bodyVal instanceof ArrayBuffer) {
            return Promise.resolve({ isBinary: true, b64: bytesToBase64(new Uint8Array(bodyVal)) });
          }
          if (ArrayBuffer.isView(bodyVal)) {
            return Promise.resolve({ isBinary: true, b64: bytesToBase64(new Uint8Array(bodyVal.buffer, bodyVal.byteOffset, bodyVal.byteLength)) });
          }
          if (typeof FormData !== 'undefined' && bodyVal instanceof FormData && typeof Response === 'function') {
            try {
              var tmpResp = new Response(bodyVal);
              var ct = tmpResp.headers.get('content-type');
              if (ct) headersOut['Content-Type'] = ct;
              return tmpResp.arrayBuffer().then(function(ab){
                return { isBinary: true, b64: bytesToBase64(new Uint8Array(ab)) };
              });
            } catch(e){}
          }
          if (typeof Blob !== 'undefined' && bodyVal instanceof Blob && typeof bodyVal.arrayBuffer === 'function') {
            if (bodyVal.type && !headersOut['content-type'] && !headersOut['Content-Type']) {
              headersOut['Content-Type'] = bodyVal.type;
            }
            return bodyVal.arrayBuffer().then(function(ab){
              return { isBinary: true, b64: bytesToBase64(new Uint8Array(ab)) };
            });
          }
          return Promise.resolve({ isBinary: false, text: String(bodyVal) });
        };

        var makeNativeFetchResponse = function(r, reqUrl) {
          var toBytes = function() {
            var bin = atob(r.bodyBase64 || '');
            var arr = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            return arr;
          };
          var rawHeaders = r.headers || {};
          var hdrsObj = typeof Headers === 'function' ? new Headers() : null;
          if (hdrsObj) {
            Object.keys(rawHeaders).forEach(function(k){ try { hdrsObj.append(k, String(rawHeaders[k])); } catch(e){} });
          } else {
            hdrsObj = {
              get: function(name){ return rawHeaders[String(name || '').toLowerCase()] || null; },
              has: function(name){ return String(name || '').toLowerCase() in rawHeaders; },
              forEach: function(fn){ Object.keys(rawHeaders).forEach(function(k){ fn(rawHeaders[k], k, hdrsObj); }); },
              entries: function(){ return Object.keys(rawHeaders).map(function(k){ return [k, rawHeaders[k]]; }); },
              keys: function(){ return Object.keys(rawHeaders); },
              values: function(){ return Object.keys(rawHeaders).map(function(k){ return rawHeaders[k]; }); }
            };
          }
          var buildObj = function() {
            return {
              ok: r.status >= 200 && r.status < 300,
              status: r.status,
              statusText: r.statusText || '',
              url: reqUrl,
              headers: hdrsObj,
              bodyUsed: false,
              clone: function(){ return buildObj(); },
              bytes: function(){ return Promise.resolve(toBytes()); },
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
            };
          };
          return buildObj();
        };

        if (${if (!isBackground) "true" else "false"}) {
          if (!window.__metaExtPageNetHooked) {
            window.__metaExtPageNetHooked = true;
            var pageOrigFetch = window.fetch;
            var isFirstPartyOrCaptchaHost = function(urlStr) {
              var l = String(urlStr || '').toLowerCase();
              return l.indexOf('meta.com') >= 0 || l.indexOf('meta.ai') >= 0 || l.indexOf('facebook.com') >= 0 ||
                l.indexOf('fbcdn.net') >= 0 || l.indexOf('fbsbx.com') >= 0 || l.indexOf('instagram.com') >= 0 ||
                l.indexOf('muse.ai') >= 0 || l.indexOf('google.com') >= 0 || l.indexOf('gstatic.com') >= 0 ||
                l.indexOf('recaptcha.net') >= 0 || l.indexOf('hcaptcha.com') >= 0 || l.indexOf('cloudflare.com') >= 0 ||
                l.indexOf('arkoselabs.com') >= 0 || l.indexOf('funcaptcha.com') >= 0 || l.indexOf('geetest.com') >= 0 ||
                l.indexOf('127.0.0.1') >= 0 || l.indexOf('localhost') >= 0;
            };
            window.fetch = function(input, init) {
              var isReq = (typeof Request !== 'undefined' && input instanceof Request);
              var rawU = typeof input === 'string'
                ? input
                : (typeof URL !== 'undefined' && input instanceof URL)
                  ? input.href
                  : (input && input.url) || '';
              if (rawU.indexOf('chrome-extension://') === 0) {
                var mappedU = rewriteExtUrl(rawU);
                if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) {
                  input = mappedU;
                } else if (isReq && typeof Request === 'function') {
                  try { input = new Request(mappedU, input); } catch(e){ input = mappedU; }
                }
                return pageOrigFetch.call(window, input, init);
              }
              var p = pageOrigFetch.call(window, input, init);
              if (
                rawU.indexOf('http') === 0 &&
                rawU.indexOf('.local/') < 0 &&
                !isFirstPartyOrCaptchaHost(rawU) &&
                G && typeof G.nativeFetch === 'function'
              ) {
                return p.catch(function(err) {
                  var method = (init && init.method) || (isReq && input.method) || 'GET';
                  var mergedHeaders = extractHeadersObj(isReq ? input.headers : null);
                  if (init && init.headers) {
                    var overrideHdrs = extractHeadersObj(init.headers);
                    Object.keys(overrideHdrs).forEach(function(k){ mergedHeaders[k] = overrideHdrs[k]; });
                  }
                  var rawBodyPromise = (init && init.body !== undefined)
                    ? Promise.resolve(init.body)
                    : (isReq && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD' && typeof input.clone === 'function'
                      ? input.clone().arrayBuffer().catch(function(){ return null; })
                      : Promise.resolve(null));
                  return rawBodyPromise.then(function(rawBody) {
                    return encodeFetchBody(rawBody, mergedHeaders);
                  }).then(function(encoded) {
                    return new Promise(function(res, rej) {
                      var id = 'pf_${safeSuffix}_' + (seq++);
                      pendingFetch[id] = {
                        resolve: function(r){ res(makeNativeFetchResponse(r, rawU)); },
                        reject: function(){ rej(err); }
                      };
                      if (encoded.isBinary && typeof G.nativeFetchBase64 === 'function') {
                        G.nativeFetchBase64(EXT_ID, SLOT_IDX, id, rawU, method, JSON.stringify(mergedHeaders), encoded.b64 || '');
                      } else {
                        G.nativeFetch(EXT_ID, SLOT_IDX, id, rawU, method, JSON.stringify(mergedHeaders), encoded.text || '');
                      }
                    });
                  });
                });
              }
              return p;
            };
            if (typeof window.XMLHttpRequest === 'function' && window.XMLHttpRequest.prototype && window.XMLHttpRequest.prototype.open) {
              var pageOrigXhrOpen = window.XMLHttpRequest.prototype.open;
              window.XMLHttpRequest.prototype.open = function(m, url) {
                var args = Array.prototype.slice.call(arguments);
                args[1] = rewriteExtUrl(url);
                return pageOrigXhrOpen.apply(this, args);
              };
            }
          }
        }

        if (${if (isBackground) "true" else "false"} && B) {
          self.clients = self.clients || {
            matchAll: function(){ return Promise.resolve([]); },
            claim: function(){ return Promise.resolve(); }
          };
          self.skipWaiting = self.skipWaiting || function(){ return Promise.resolve(); };

          var origFetch = window.fetch;
          window.fetch = function(input, init) {
            var isReq = (typeof Request !== 'undefined' && input instanceof Request);
            var rawU = typeof input === 'string'
              ? input
              : (typeof URL !== 'undefined' && input instanceof URL)
                ? input.href
                : (input && input.url) || '';
            var u = rewriteExtUrl(rawU);
            if (!u.startsWith('http') || u.indexOf('.local/') >= 0) {
              if (rawU.indexOf('chrome-extension://') === 0) {
                if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) {
                  input = u;
                } else if (isReq && typeof Request === 'function') {
                  try { input = new Request(u, input); } catch(e){ input = u; }
                }
              }
              return origFetch.call(window, input, init);
            }
            var method = (init && init.method) || (isReq && input.method) || 'GET';
            var mergedHeaders = extractHeadersObj(isReq ? input.headers : null);
            if (init && init.headers) {
              var overrideHdrs = extractHeadersObj(init.headers);
              Object.keys(overrideHdrs).forEach(function(k){ mergedHeaders[k] = overrideHdrs[k]; });
            }
            var rawBodyPromise = (init && init.body !== undefined)
              ? Promise.resolve(init.body)
              : (isReq && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD' && typeof input.clone === 'function'
                ? input.clone().arrayBuffer().catch(function(){ return null; })
                : Promise.resolve(null));

            return rawBodyPromise.then(function(rawBody) {
              return encodeFetchBody(rawBody, mergedHeaders);
            }).then(function(encoded) {
              return new Promise(function(res, rej) {
                var id = 'uf_${safeSuffix}_' + (seq++);
                pendingFetch[id] = {
                  resolve: function(r){ res(makeNativeFetchResponse(r, u)); },
                  reject: rej
                };
                if (encoded.isBinary && typeof B.nativeFetchBase64 === 'function') {
                  B.nativeFetchBase64(id, u, method, JSON.stringify(mergedHeaders), encoded.b64 || '');
                } else {
                  B.nativeFetch(id, u, method, JSON.stringify(mergedHeaders), encoded.text || '');
                }
              });
            });
          };

          if (typeof window.XMLHttpRequest === 'function') {
            var OrigXHR = window.XMLHttpRequest;
            window.XMLHttpRequest = function() {
              var rawXhr = new OrigXHR();
              var _url = '';
              var _method = 'GET';
              var _async = true;
              var _headers = {};
              var _useNative = false;
              var _listeners = {};
              var proxy = {
                readyState: 0,
                status: 0,
                statusText: '',
                responseType: '',
                response: null,
                responseText: '',
                timeout: 0,
                withCredentials: false,
                onreadystatechange: null,
                onload: null,
                onerror: null,
                onloadend: null,
                addEventListener: function(t, fn) {
                  if (!_useNative) {
                    _listeners[t] = _listeners[t] || [];
                    _listeners[t].push(fn);
                  } else {
                    rawXhr.addEventListener(t, fn);
                  }
                },
                removeEventListener: function(t, fn) {
                  if (_listeners[t]) _listeners[t] = _listeners[t].filter(function(x){ return x !== fn; });
                  rawXhr.removeEventListener(t, fn);
                },
                open: function(m, u, a) {
                  _method = String(m || 'GET');
                  _url = rewriteExtUrl(u);
                  _async = (a !== false);
                  _useNative = !_url.startsWith('http') || _url.indexOf('.local/') >= 0;
                  if (_useNative || !_async) {
                    _useNative = true;
                    rawXhr.responseType = proxy.responseType;
                    rawXhr.timeout = proxy.timeout;
                    rawXhr.withCredentials = proxy.withCredentials;
                    var openArgs = Array.prototype.slice.call(arguments);
                    openArgs[1] = _url;
                    return rawXhr.open.apply(rawXhr, openArgs);
                  }
                  proxy.readyState = 1;
                },
                setRequestHeader: function(k, v) {
                  if (_useNative) return rawXhr.setRequestHeader(k, v);
                  _headers[k] = v;
                },
                getAllResponseHeaders: function() {
                  return _useNative ? rawXhr.getAllResponseHeaders() : (proxy._rawHeadersStr || '');
                },
                getResponseHeader: function(k) {
                  if (_useNative) return rawXhr.getResponseHeader(k);
                  return proxy._respHeaders ? proxy._respHeaders.get(k) : null;
                },
                abort: function() {
                  if (_useNative) rawXhr.abort();
                },
                send: function(body) {
                  if (_useNative) {
                    rawXhr.responseType = proxy.responseType;
                    rawXhr.onreadystatechange = function(){
                      proxy.readyState = rawXhr.readyState;
                      proxy.status = rawXhr.status;
                      proxy.statusText = rawXhr.statusText;
                      if (proxy.responseType === '' || proxy.responseType === 'text') proxy.responseText = rawXhr.responseText;
                      proxy.response = rawXhr.response;
                      if (typeof proxy.onreadystatechange === 'function') proxy.onreadystatechange();
                    };
                    rawXhr.onload = function(e){ if (typeof proxy.onload === 'function') proxy.onload(e); };
                    rawXhr.onerror = function(e){ if (typeof proxy.onerror === 'function') proxy.onerror(e); };
                    rawXhr.onloadend = function(e){ if (typeof proxy.onloadend === 'function') proxy.onloadend(e); };
                    return rawXhr.send(body);
                  }
                  var emit = function(type, ev) {
                    var cbProp = proxy['on' + type];
                    if (typeof cbProp === 'function') { try { cbProp(ev || {}); } catch(e){} }
                    var arr = _listeners[type] || [];
                    for (var i = 0; i < arr.length; i++) { try { arr[i](ev || {}); } catch(e){} }
                  };
                  window.fetch(_url, { method: _method, headers: _headers, body: body }).then(function(resp) {
                    proxy.status = resp.status;
                    proxy.statusText = resp.statusText;
                    proxy._respHeaders = resp.headers;
                    var hLines = [];
                    try { resp.headers.forEach(function(v, k){ hLines.push(k + ': ' + v); }); } catch(e){}
                    proxy._rawHeadersStr = hLines.join('\r\n');
                    if (proxy.responseType === 'arraybuffer') return resp.arrayBuffer().then(function(ab){ proxy.response = ab; });
                    if (proxy.responseType === 'blob') return resp.blob().then(function(bl){ proxy.response = bl; });
                    if (proxy.responseType === 'json') return resp.json().then(function(j){ proxy.response = j; }).catch(function(){ proxy.response = null; });
                    return resp.text().then(function(t){ proxy.responseText = t; proxy.response = t; });
                  }).then(function() {
                    proxy.readyState = 4;
                    emit('readystatechange');
                    emit('load');
                    emit('loadend');
                  }).catch(function(err) {
                    proxy.readyState = 4;
                    proxy.status = 0;
                    emit('readystatechange');
                    emit('error', err);
                    emit('loadend');
                  });
                }
              };
              return proxy;
            };
          }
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
          var frameIds = Array.isArray(target.frameIds) ? target.frameIds : [];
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
            B.executeScriptInTab(reqId, tabId, allFrames, JSON.stringify(frameIds), JSON.stringify(files), funcStr, argsJson);
          });
          if (typeof cb === 'function') promise.then(function(r){ try { cb(r); } catch(e){} });
          return promise;
        }

        function insertCssImpl(injection, cb) {
          var target = (injection && injection.target) || {};
          var tabId = Number(target.tabId || 1000);
          var allFrames = Boolean(target.allFrames);
          var frameIds = Array.isArray(target.frameIds) ? target.frameIds : [];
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
            B.insertCssInTab(reqId, tabId, allFrames, JSON.stringify(frameIds), JSON.stringify(files), cssText);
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
              if (typeof q === 'function') { cb = q; q = {}; }
              q = q || {};
              var arr = [{ id: 1000 + (SLOT_IDX >= 0 ? SLOT_IDX : 0), index: (SLOT_IDX >= 0 ? SLOT_IDX : 0), windowId: 1, active: true, status: 'complete', url: location.href }];
              var lastSlot = -1;
              try {
                if (B && typeof B.queryTabs === 'function') {
                  var raw = JSON.parse(B.queryTabs() || '[]');
                  if (Array.isArray(raw) && raw.length > 0) arr = raw;
                }
                if (B && typeof B.getLastSenderSlot === 'function') {
                  lastSlot = Number(B.getLastSenderSlot());
                }
              } catch(e){}
              var matchUrlGlob = function(pattern, targetUrl) {
                var p = String(pattern || '').trim();
                if (!p || p === '<all_urls>' || p === '*') return true;
                try {
                  var sep = p.indexOf('://');
                  if (sep <= 0) return String(targetUrl || '').indexOf(p) >= 0;
                  var sc = p.slice(0, sep);
                  var rest = p.slice(sep + 3);
                  var slash = rest.indexOf('/');
                  var host = slash >= 0 ? rest.slice(0, slash) : rest;
                  var path = slash >= 0 ? rest.slice(slash) : '/*';
                  var esc = function(s){ return s.replace(/[.*+?^${'$'}{}()|[\]\\]/g, '\\$&'); };
                  var scRe = sc === '*' ? 'https?' : esc(sc);
                  var hostRe = host === '*' ? '[^/]+' : (host.indexOf('*.') === 0 ? '(?:[^/]+\\.)?' + esc(host.slice(2)) : esc(host));
                  var pathRe = path.split('*').map(esc).join('.*');
                  return new RegExp('^' + scRe + '://' + hostRe + pathRe + '$', 'i').test(String(targetUrl || ''));
                } catch(e){ return true; }
              };
              arr = arr.map(function(t) {
                var copy = Object.assign({}, t);
                if (SLOT_IDX >= 0) copy.active = (copy.index === SLOT_IDX);
                else if (lastSlot >= 0) copy.active = (copy.index === lastSlot);
                return copy;
              }).filter(function(t) {
                if (q.windowId !== undefined && Number(q.windowId) >= 0 && t.windowId !== Number(q.windowId)) return false;
                if (q.index !== undefined && t.index !== Number(q.index)) return false;
                if (q.status !== undefined && t.status !== q.status) return false;
                if (q.active !== undefined && Boolean(t.active) !== Boolean(q.active)) return false;
                if (q.url !== undefined) {
                  var pats = Array.isArray(q.url) ? q.url : [q.url];
                  if (!pats.some(function(p){ return matchUrlGlob(p, t.url); })) return false;
                }
                return true;
              });
              if (SLOT_IDX < 0 && lastSlot >= 0) {
                arr.sort(function(a, b) {
                  if (a.index === lastSlot && b.index !== lastSlot) return -1;
                  if (b.index === lastSlot && a.index !== lastSlot) return 1;
                  return (a.index || 0) - (b.index || 0);
                });
              }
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
              var sIdx = resolveSlotJs(tabId);
              var opts = (optsOrCb && typeof optsOrCb === 'object') ? optsOrCb : null;
              var targetFrameId = (opts && opts.frameId !== undefined) ? Number(opts.frameId) : -1;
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
                  B.sendToTabWithReply(tabReqId, sIdx, JSON.stringify(msg === undefined ? {} : msg), targetFrameId);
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
              var frameIds = details.frameId !== undefined ? [Number(details.frameId)] : undefined;
              return execScriptImpl({
                target: { tabId: tabId, allFrames: Boolean(details.allFrames), frameIds: frameIds },
                files: details.file ? [details.file] : (details.files || []),
                func: details.code ? new Function(details.code) : details.func
              }, cb);
            },
            insertCSS: function(tabIdOrDetails, detailsOrCb, maybeCb){
              var tabId = typeof tabIdOrDetails === 'number' ? tabIdOrDetails : 1000;
              var details = typeof tabIdOrDetails === 'object' ? tabIdOrDetails : (typeof detailsOrCb === 'object' ? detailsOrCb : {});
              var cb = typeof detailsOrCb === 'function' ? detailsOrCb : maybeCb;
              var frameIds = details.frameId !== undefined ? [Number(details.frameId)] : undefined;
              return insertCssImpl({
                target: { tabId: tabId, allFrames: Boolean(details.allFrames), frameIds: frameIds },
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
              var reqId = 'off_${safeSuffix}_' + (seq++);
              return new Promise(function(resolve){
                if (!B || !opts || !opts.url) {
                  if (typeof cb === 'function') cb();
                  resolve();
                  return;
                }
                pendingOffscreen[reqId] = function(){
                  if (typeof cb === 'function') try { cb(); } catch(e){}
                  resolve();
                };
                setTimeout(function(){
                  if (pendingOffscreen[reqId]) {
                    var fn = pendingOffscreen[reqId];
                    delete pendingOffscreen[reqId];
                    fn();
                  }
                }, 2800);
                if (typeof B.createOffscreenAsync === 'function') {
                  B.createOffscreenAsync(reqId, String(opts.url));
                } else if (typeof B.createOffscreen === 'function') {
                  B.createOffscreen(String(opts.url));
                  setTimeout(function(){
                    if (pendingOffscreen[reqId]) {
                      var fn = pendingOffscreen[reqId];
                      delete pendingOffscreen[reqId];
                      fn();
                    }
                  }, 300);
                }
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
            onBeforeRequest: { addListener: function(fn){ if (typeof fn === 'function') webReqBeforeListeners.push(fn); }, removeListener: function(fn){ webReqBeforeListeners = webReqBeforeListeners.filter(function(x){ return x !== fn; }); }, hasListener: function(fn){ return webReqBeforeListeners.indexOf(fn) >= 0; } },
            onBeforeSendHeaders: noopEvent(),
            onHeadersReceived: noopEvent(),
            onCompleted: { addListener: function(fn){ if (typeof fn === 'function') webReqCompletedListeners.push(fn); }, removeListener: function(fn){ webReqCompletedListeners = webReqCompletedListeners.filter(function(x){ return x !== fn; }); }, hasListener: function(fn){ return webReqCompletedListeners.indexOf(fn) >= 0; } }
          },
          declarativeNetRequest: {
            updateDynamicRules: function(o, cb){
              if (B && typeof B.updateDynamicRules === 'function') {
                B.updateDynamicRules(JSON.stringify(o || {}));
              }
              if (cb) cb();
              return Promise.resolve();
            },
            getDynamicRules: function(cb){
              var arr = [];
              try {
                if (B && typeof B.getDynamicRulesJson === 'function') {
                  arr = JSON.parse(B.getDynamicRulesJson() || '[]');
                }
              } catch(e){}
              if (cb) cb(arr);
              return Promise.resolve(arr);
            }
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
