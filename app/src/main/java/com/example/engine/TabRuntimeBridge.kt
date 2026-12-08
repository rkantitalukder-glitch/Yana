package com.example.engine

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import android.os.Message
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
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.example.model.CountryOption
import com.example.model.LogLine
import com.example.model.TabSlotState
import com.example.storage.VaultRepository
import java.io.ByteArrayInputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReferenceArray
import kotlin.coroutines.resume
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

class ScaledWebContainer(context: Context) : FrameLayout(context) {
  private val minLogicalWidthPx =
    (390f * context.resources.displayMetrics.density).roundToInt().coerceAtLeast(360)

  init {
    clipChildren = true
    clipToPadding = true
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val availW = MeasureSpec.getSize(widthMeasureSpec)
    val availH = MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(availW, availH)
    if (availW <= 0 || availH <= 0) {
      val zeroSpec = MeasureSpec.makeMeasureSpec(0, MeasureSpec.EXACTLY)
      for (i in 0 until childCount) {
        getChildAt(i).measure(zeroSpec, zeroSpec)
      }
      return
    }
    val scale = if (availW < minLogicalWidthPx) availW.toFloat() / minLogicalWidthPx.toFloat() else 1f
    val logicalW = if (scale < 1f) minLogicalWidthPx else availW
    val logicalH = if (scale < 1f) ceil(availH / scale).toInt() else availH
    val childWSpec = MeasureSpec.makeMeasureSpec(logicalW, MeasureSpec.EXACTLY)
    val childHSpec = MeasureSpec.makeMeasureSpec(logicalH, MeasureSpec.EXACTLY)
    for (i in 0 until childCount) {
      getChildAt(i).measure(childWSpec, childHSpec)
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    val availW = right - left
    val availH = bottom - top
    if (availW <= 0 || availH <= 0) return
    val scale = if (availW < minLogicalWidthPx) availW.toFloat() / minLogicalWidthPx.toFloat() else 1f
    val logicalW = if (scale < 1f) minLogicalWidthPx else availW
    val logicalH = if (scale < 1f) ceil(availH / scale).toInt() else availH
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      child.layout(0, 0, logicalW, logicalH)
      child.pivotX = 0f
      child.pivotY = 0f
      child.scaleX = scale
      child.scaleY = scale
    }
  }
}

class TabRuntimeBridge(
  private val context: Context,
  private val vaultRepo: VaultRepository,
  private val extHelper: ExtensionInjectionHelper,
) {
  companion object {
    const val TAB_COUNT = 4
    private const val ASSET_WORKER_URL = "https://appassets.androidplatform.net/ext/worker.html"
    private val MEDIA_BLOCK_EXTENSIONS = listOf(".mp4", ".webm", ".mp3")
    private val CAPTCHA_MEDIA_ALLOW_MARKERS =
      listOf("recaptcha", "hcaptcha", "cloudflare", "arkose", "funcaptcha", "geetest", "gstatic.com/recaptcha")

    fun isMediaRequestBlocked(url: String, mediaBlockingActive: Boolean): Boolean {
      if (!mediaBlockingActive) return false
      val lower = url.lowercase(Locale.US)
      if (!MEDIA_BLOCK_EXTENSIONS.any { lower.contains(it) }) return false
      return CAPTCHA_MEDIA_ALLOW_MARKERS.none { lower.contains(it) }
    }

    fun buildAssetLoader(ctx: Context): WebViewAssetLoader =
      WebViewAssetLoader.Builder()
        .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(ctx))
        .build()
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private val logSeq = AtomicLong(1L)
  private val tabIdSeq = AtomicInteger(100)
  private val actionSeq = AtomicInteger(1)

  private val assetLoader = buildAssetLoader(context)

  private val _tabStates =
    MutableStateFlow(List(TAB_COUNT) { idx -> TabSlotState(tabIndex = idx) })
  val tabStates: StateFlow<List<TabSlotState>> = _tabStates.asStateFlow()

  private val _logs = MutableStateFlow<List<LogLine>>(emptyList())
  val logs: StateFlow<List<LogLine>> = _logs.asStateFlow()

  // Persistent containers for page WebViews and 1dp worker WebViews
  private val pageContainers = Array(TAB_COUNT) { ScaledWebContainer(context) }
  private val workerContainer = FrameLayout(context)

  private val pageWebViews = arrayOfNulls<WebView>(TAB_COUNT)
  private val workerWebViews = arrayOfNulls<WebView>(TAB_COUNT)
  private val profiles = arrayOfNulls<Profile>(TAB_COUNT)

  private val activeTabIds = IntArray(TAB_COUNT) { idx -> 1000 + idx * 100 }
  private val tabUrls = AtomicReferenceArray(Array(TAB_COUNT) { "about:blank" })
  private val tabStatuses = AtomicReferenceArray(Array(TAB_COUNT) { "complete" })
  private val mediaBlockEnabled = BooleanArray(TAB_COUNT) { false }

  private val pendingScriptCallbacks = ConcurrentHashMap<String, (String) -> Unit>()
  private val pendingActionCallbacks = ConcurrentHashMap<String, (String) -> Unit>()
  private val pendingWorkerActions = Array(TAB_COUNT) { mutableListOf<JSONObject>() }
  private val workerReadyFlags = BooleanArray(TAB_COUNT) { false }

  init {
    runCatching { WebView.setWebContentsDebuggingEnabled(true) }
    extHelper.onExtensionLog = { slotIdx, msg ->
      appendLog(if (slotIdx in 0 until TAB_COUNT) slotIdx else 0, msg)
    }
  }

  fun getPageContainer(slotIndex: Int): FrameLayout = pageContainers[slotIndex]

  fun getWorkerContainer(): FrameLayout = workerContainer

  fun initializeAllSlots() {
    extHelper.syncBackgroundRunners()
    for (slot in 0 until TAB_COUNT) {
      if (slot == 0) {
        ensureSlotInitialized(0)
      } else {
        pageContainers[slot].postDelayed({ ensureSlotInitialized(slot) }, slot * 80L)
      }
    }
  }

  fun ensureSlotInitialized(slot: Int) {
    if (pageWebViews[slot] == null) {
      initPageWebView(slot)
    }
    if (workerWebViews[slot] == null) {
      initWorkerWebView(slot)
    }
  }

  private fun getSlotProfile(slotIndex: Int): Profile? {
    if (profiles[slotIndex] != null) return profiles[slotIndex]
    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
      return runCatching {
        ProfileStore.getInstance().getOrCreateProfile("meta_tab_$slotIndex").also {
          profiles[slotIndex] = it
        }
      }.getOrNull()
    }
    return null
  }

  private fun getSlotCookieManager(slotIndex: Int): CookieManager {
    val profile = getSlotProfile(slotIndex)
    return if (profile != null) profile.cookieManager else CookieManager.getInstance()
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun initPageWebView(slotIndex: Int, initialUrl: String = "about:blank") {
    pageWebViews[slotIndex]?.let { old ->
      extHelper.registerPageWebView(slotIndex, null)
      pageContainers[slotIndex].removeView(old)
      runCatching {
        old.stopLoading()
        old.destroy()
      }
    }

    val wv =
      WebView(context).apply {
        setBackgroundColor(0xFF0A0E17.toInt())
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
          getSlotProfile(slotIndex)?.let { prof ->
            runCatching { WebViewCompat.setProfile(this, prof.name) }
          }
        }
        val cleanUa = ExtensionInjectionHelper.sanitizeChromeUserAgent(settings.userAgentString)
        settings.apply {
          javaScriptEnabled = true
          domStorageEnabled = true
          databaseEnabled = true
          allowContentAccess = true
          allowFileAccess = true
          useWideViewPort = true
          loadWithOverviewMode = true
          setSupportZoom(false)
          builtInZoomControls = false
          displayZoomControls = false
          setSupportMultipleWindows(true)
          javaScriptCanOpenWindowsAutomatically = true
          mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
          mediaPlaybackRequiresUserGesture = false
          userAgentString = cleanUa
        }
        extHelper.updateSlotUserAgent(slotIndex, cleanUa)

        val cm = getSlotCookieManager(slotIndex)
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(this, true)

        addJavascriptInterface(PageScriptBridge(), "__ExtPageBridge")
        addJavascriptInterface(extHelper.createPageBridge(), "__UserExtGlobalBridge")

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
          runCatching {
            WebViewCompat.addDocumentStartJavaScript(
              this,
              extHelper.buildDocumentStartFrameBootstrapJs(slotIndex),
              setOf("*"),
            )
          }
        }

        webChromeClient =
          object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
              updateSlotState(slotIndex) {
                it.copy(
                  pageProgress = newProgress,
                  isLoading = newProgress < 100,
                )
              }
            }

            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
              val rawMsg = consoleMessage.message().orEmpty()
              val level = consoleMessage.messageLevel()
              val src = consoleMessage.sourceId().orEmpty()
              if (level == ConsoleMessage.MessageLevel.ERROR || level == ConsoleMessage.MessageLevel.WARNING) {
                val msg = rawMsg.take(200)
                if (msg.isNotBlank()) {
                  Log.e("MetaWebViewT${slotIndex + 1}", msg)
                  appendLog(slotIndex, "[WebErr] $msg")
                }
              } else if (
                rawMsg.contains("[Meta", ignoreCase = true) ||
                  rawMsg.contains("[Ext", ignoreCase = true) ||
                  rawMsg.contains("captcha", ignoreCase = true) ||
                  rawMsg.contains("solver", ignoreCase = true) ||
                  rawMsg.contains("Extension", ignoreCase = true) ||
                  rawMsg.contains("Uncaught", ignoreCase = true) ||
                  rawMsg.contains("Script error", ignoreCase = true) ||
                  src.contains(".local", ignoreCase = true) ||
                  src.contains("ext-", ignoreCase = true)
              ) {
                val msg = rawMsg.take(200)
                Log.d("MetaWebViewT${slotIndex + 1}", msg)
                appendLog(slotIndex, "[Console] $msg")
              }
              return super.onConsoleMessage(consoleMessage)
            }

            override fun onCreateWindow(
              view: WebView?,
              isDialog: Boolean,
              isUserGesture: Boolean,
              resultMsg: Message?,
            ): Boolean {
              val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
              val tempWebView =
                WebView(context).apply {
                  settings.javaScriptEnabled = true
                  settings.domStorageEnabled = true
                  settings.databaseEnabled = true
                  settings.userAgentString = cleanUa
                }
              var handled = false
              tempWebView.webViewClient =
                object : WebViewClient() {
                  override fun shouldOverrideUrlLoading(
                    v: WebView,
                    request: WebResourceRequest,
                  ): Boolean {
                    val targetUrl = request.url?.toString().orEmpty()
                    if (targetUrl.isNotBlank() && !handled) {
                      handled = true
                      view?.loadUrl(targetUrl)
                    }
                    runCatching { tempWebView.destroy() }
                    return true
                  }

                  override fun onPageStarted(v: WebView, url: String?, favicon: Bitmap?) {
                    val targetUrl = url.orEmpty()
                    if (targetUrl.isNotBlank() && targetUrl != "about:blank" && !handled) {
                      handled = true
                      view?.loadUrl(targetUrl)
                      runCatching { tempWebView.destroy() }
                    }
                  }
                }
              transport.webView = tempWebView
              resultMsg.sendToTarget()
              return true
            }
          }

        webViewClient =
          object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
              view: WebView,
              request: WebResourceRequest,
            ): Boolean {
              val url = request.url?.toString().orEmpty()
              val lower = url.lowercase(Locale.US)
              if (
                lower.startsWith("http://") ||
                  lower.startsWith("https://") ||
                  lower.startsWith("about:") ||
                  lower.startsWith("data:") ||
                  lower.startsWith("blob:")
              ) {
                return false
              }
              return true
            }

            override fun shouldInterceptRequest(
              view: WebView,
              request: WebResourceRequest,
            ): WebResourceResponse? {
              extHelper.maybeInterceptExtensionResource(request)?.let { return it }

              val url = request.url?.toString().orEmpty()
              val rType =
                if (request.isForMainFrame) {
                  "main_frame"
                } else {
                  val pathL = (request.url?.path ?: "").lowercase(Locale.US)
                  when {
                    pathL.endsWith(".js") || pathL.endsWith(".mjs") -> "script"
                    pathL.endsWith(".wasm") -> "other"
                    pathL.contains("/recaptcha/api2/payload") ||
                      pathL.contains("/recaptcha/enterprise/payload") ||
                      pathL.contains("/recaptcha/api2/reload") ||
                      pathL.contains("/recaptcha/enterprise/reload") ||
                      pathL.contains("/recaptcha/api2/userverify") ||
                      pathL.contains("/recaptcha/enterprise/userverify") -> "xmlhttprequest"
                    else -> "sub_frame"
                  }
                }
              extHelper.notifyWebRequestEvent(slotIndex, url, rType, "onBeforeRequest")

              if (isMediaRequestBlocked(url, mediaBlockEnabled[slotIndex])) {
                return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
              }

              val intercepted =
                extHelper.maybeInterceptSubframeForExtensions(
                  request,
                  getSlotCookieManager(slotIndex),
                  slotIndex,
                )
              if (intercepted != null) {
                extHelper.notifyWebRequestEvent(slotIndex, url, rType, "onCompleted")
              }
              return intercepted
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
              val safeUrl = url.orEmpty()
              tabUrls.set(slotIndex, safeUrl)
              tabStatuses.set(slotIndex, "loading")
              extHelper.updatePageUrl(slotIndex, safeUrl, clearTrackedFrames = true)
              extHelper.updatePageStatus(slotIndex, "loading")
              updateSlotState(slotIndex) {
                it.copy(currentUrl = safeUrl, isLoading = true)
              }
              dispatchTabUpdated(slotIndex, activeTabIds[slotIndex], "loading", safeUrl)
              if (safeUrl.startsWith("http")) {
                extHelper.injectMatchingScripts(view, safeUrl, "document_start", slotIndex)
                extHelper.notifyTabNavigationEvent(
                  slotIndex,
                  1000 + slotIndex,
                  "loading",
                  safeUrl,
                  "onCommitted",
                )
              }
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
              super.doUpdateVisitedHistory(view, url, isReload)
              val safeUrl = url.orEmpty()
              if (safeUrl.isNotBlank() && safeUrl != tabUrls.get(slotIndex)) {
                tabUrls.set(slotIndex, safeUrl)
                tabStatuses.set(slotIndex, "complete")
                extHelper.updatePageUrl(slotIndex, safeUrl, clearTrackedFrames = false)
                extHelper.updatePageStatus(slotIndex, "complete")
                updateSlotState(slotIndex) {
                  it.copy(currentUrl = safeUrl, isLoading = false, pageProgress = 100)
                }
                dispatchTabUpdated(slotIndex, activeTabIds[slotIndex], "complete", safeUrl)
                if (safeUrl.startsWith("http")) {
                  extHelper.injectMatchingScripts(view, safeUrl, "document_idle", slotIndex)
                  extHelper.reinitializeCaptchaSolvers(view, safeUrl, slotIndex)
                  extHelper.notifyTabNavigationEvent(
                    slotIndex,
                    1000 + slotIndex,
                    "complete",
                    safeUrl,
                    "onCompleted",
                  )
                  injectSaveLoginDismissHelper(view, safeUrl)
                }
              }
            }

            override fun onPageFinished(view: WebView, url: String?) {
              val safeUrl = view.url?.takeIf { it.isNotBlank() } ?: url.orEmpty()
              tabUrls.set(slotIndex, safeUrl)
              tabStatuses.set(slotIndex, "complete")
              extHelper.updatePageUrl(slotIndex, safeUrl, clearTrackedFrames = false)
              extHelper.updatePageStatus(slotIndex, "complete")
              updateSlotState(slotIndex) {
                it.copy(currentUrl = safeUrl, isLoading = false, pageProgress = 100)
              }
              dispatchTabUpdated(slotIndex, activeTabIds[slotIndex], "complete", safeUrl)
              if (safeUrl.startsWith("http")) {
                extHelper.injectMatchingScripts(view, safeUrl, "document_idle", slotIndex)
                extHelper.reinitializeCaptchaSolvers(view, safeUrl, slotIndex)
                extHelper.notifyTabNavigationEvent(
                  slotIndex,
                  1000 + slotIndex,
                  "complete",
                  safeUrl,
                  "onCompleted",
                )
                injectSaveLoginDismissHelper(view, safeUrl)
              }
            }

            override fun onRenderProcessGone(
              view: WebView,
              detail: RenderProcessGoneDetail,
            ): Boolean {
              appendLog(
                slotIndex,
                "WebView renderer recovered automatically (didCrash=${detail.didCrash()})",
              )
              pageContainers[slotIndex].post {
                val resumeUrl = tabUrls.get(slotIndex).ifBlank { "about:blank" }
                initPageWebView(slotIndex, resumeUrl)
              }
              return true
            }
          }
      }

    pageWebViews[slotIndex] = wv
    extHelper.registerPageWebView(slotIndex, wv)
    pageContainers[slotIndex].addView(
      wv,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      ),
    )
    if (initialUrl != "about:blank") {
      wv.loadUrl(initialUrl)
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun initWorkerWebView(slotIndex: Int) {
    workerWebViews[slotIndex]?.let { old ->
      workerContainer.removeView(old)
      runCatching {
        old.stopLoading()
        old.destroy()
      }
    }

    val worker =
      WebView(context).apply {
        setLayerType(View.LAYER_TYPE_SOFTWARE, null)
        setBackgroundColor(0x00000000)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
          runCatching {
            val workerProfile = ProfileStore.getInstance().getOrCreateProfile("meta_workers")
            WebViewCompat.setProfile(this, workerProfile.name)
          }
        }
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.cacheMode = WebSettings.LOAD_NO_CACHE
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        addJavascriptInterface(WorkerJsBridge(slotIndex), "AndroidWorkerBridge")
        webViewClient =
          object : WebViewClient() {
            override fun shouldInterceptRequest(
              view: WebView,
              request: WebResourceRequest,
            ): WebResourceResponse? {
              val uri = request.url ?: return null
              if (uri.path?.endsWith("/favicon.ico") == true) {
                return WebResourceResponse("image/x-icon", null, 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))
              }
              if (uri.host == "appassets.androidplatform.net" && uri.path?.startsWith("/ext/") == true) {
                return assetLoader.shouldInterceptRequest(uri)
              }
              return null
            }

            override fun onRenderProcessGone(
              view: WebView,
              detail: RenderProcessGoneDetail,
            ): Boolean {
              workerContainer.post { initWorkerWebView(slotIndex) }
              return true
            }
          }
      }

    workerWebViews[slotIndex] = worker
    workerContainer.addView(worker, FrameLayout.LayoutParams(1, 1))
    worker.loadUrl(ASSET_WORKER_URL)
  }

  fun startTab(slotIndex: Int, password: String, country: CountryOption) {
    ensureSlotInitialized(slotIndex)
    vaultRepo.setPassword(password)
    vaultRepo.setCountry(country)
    val payload =
      JSONObject().apply {
        put("action", "start")
        put("password", password)
        put("country", country.code)
      }
    sendActionToWorker(slotIndex, payload)
  }

  fun stopTab(slotIndex: Int) {
    val payload = JSONObject().apply { put("action", "stop") }
    sendActionToWorker(slotIndex, payload)
  }

  fun setCountryOnWorkers(country: CountryOption) {
    vaultRepo.setCountry(country)
    val payload =
      JSONObject().apply {
        put("action", "setCountry")
        put("country", country.code)
      }
    for (slot in 0 until TAB_COUNT) {
      sendActionToWorker(slot, payload)
    }
  }

  fun wipeTab(slotIndex: Int) {
    ensureSlotInitialized(slotIndex)
    scope.launch {
      stopTab(slotIndex)
      clearSlotSessionData(slotIndex)
      val wv = pageWebViews[slotIndex]
      if (wv != null) {
        wv.stopLoading()
        wv.clearHistory()
        wv.loadUrl("about:blank")
      }
      tabUrls.set(slotIndex, "about:blank")
      tabStatuses.set(slotIndex, "complete")
      updateSlotState(slotIndex) {
        it.copy(
          isRunning = false,
          currentStep = "wiped",
          currentUrl = "about:blank",
          isLoading = false,
          lastError = null,
        )
      }
      appendLog(slotIndex, "Session cookies, cache, and storage wiped cleanly.")
    }
  }

  fun refreshTab(slotIndex: Int) {
    pageWebViews[slotIndex]?.reload()
  }

  fun destroyAll() {
    for (i in 0 until TAB_COUNT) {
      extHelper.registerPageWebView(i, null)
      pageWebViews[i]?.let { wv ->
        pageContainers[i].removeView(wv)
        runCatching {
          wv.stopLoading()
          wv.destroy()
        }
      }
      pageWebViews[i] = null
      workerWebViews[i]?.let { wv ->
        workerContainer.removeView(wv)
        runCatching {
          wv.stopLoading()
          wv.destroy()
        }
      }
      workerWebViews[i] = null
    }
  }

  private fun sendActionToWorker(slotIndex: Int, payload: JSONObject) {
    val worker = workerWebViews[slotIndex]
    if (worker == null || !workerReadyFlags[slotIndex]) {
      synchronized(pendingWorkerActions[slotIndex]) {
        pendingWorkerActions[slotIndex].add(payload)
      }
      return
    }
    val reqId = "act_${slotIndex}_${actionSeq.incrementAndGet()}"
    val callJs =
      "window.__dispatchRuntimeAction && window.__dispatchRuntimeAction(${JSONObject.quote(reqId)}, ${JSONObject.quote(payload.toString())});"
    worker.post { worker.evaluateJavascript(callJs, null) }
  }

  private fun dispatchTabUpdated(slotIndex: Int, tabId: Int, status: String, url: String) {
    val worker = workerWebViews[slotIndex] ?: return
    val changeInfo = JSONObject().apply {
      put("status", status)
      put("url", url)
    }
    val tabObj = JSONObject().apply {
      put("id", tabId)
      put("url", url)
      put("status", status)
      put("active", true)
    }
    val js =
      "window.__dispatchTabUpdated && window.__dispatchTabUpdated($tabId, ${JSONObject.quote(changeInfo.toString())}, ${JSONObject.quote(tabObj.toString())});"
    worker.post { worker.evaluateJavascript(js, null) }
  }

  private fun resolveWorkerAsync(slotIndex: Int, reqId: String, ok: Boolean, payloadJson: String) {
    val worker = workerWebViews[slotIndex] ?: return
    val js =
      "window.__resolveBridgeAsync && window.__resolveBridgeAsync(${JSONObject.quote(reqId)}, $ok, ${JSONObject.quote(payloadJson)});"
    worker.post { worker.evaluateJavascript(js, null) }
  }

  private suspend fun clearSlotSessionData(slotIndex: Int) {
    withContext(Dispatchers.Main) {
      runCatching {
        val wv = pageWebViews[slotIndex]
        val profile = getSlotProfile(slotIndex)
        wv?.stopLoading()
        wv?.clearFormData()
        wv?.clearHistory()
        if (profile != null) {
          wv?.clearCache(true)
        } else {
          wv?.clearCache(false)
        }
        if (profile != null) {
          withTimeoutOrNull(1800) {
            suspendCancellableCoroutine<Unit> { cont ->
              profile.cookieManager.removeAllCookies {
                runCatching { profile.cookieManager.flush() }
                if (cont.isActive) cont.resume(Unit)
              }
            }
          }
          runCatching { profile.webStorage.deleteAllData() }
        } else {
          // On Android 10-12 without MULTI_PROFILE: expire target domains without crashing other tabs
          val cm = CookieManager.getInstance()
          val domains =
            listOf(
              "https://www.meta.ai",
              "https://meta.ai",
              "https://auth.meta.com",
              "https://accountscenter.meta.com",
              "https://meta.com",
              "https://www.meta.com",
              "https://muse.ai",
              "https://www.facebook.com",
            )
          val otherTabsRunning = _tabStates.value.any { it.tabIndex != slotIndex && it.isRunning }
          if (!otherTabsRunning) {
            withTimeoutOrNull(1800) {
              suspendCancellableCoroutine<Unit> { cont ->
                cm.removeAllCookies {
                  runCatching { cm.flush() }
                  if (cont.isActive) cont.resume(Unit)
                }
              }
            }
            runCatching { WebStorage.getInstance().deleteAllData() }
          } else {
            for (d in domains) {
              expireCookiesForUrl(cm, d)
            }
            runCatching { cm.flush() }
          }
        }
      }
    }
  }

  private fun expireCookiesForUrl(cm: CookieManager, url: String) {
    val raw = cm.getCookie(url).orEmpty()
    if (raw.isBlank()) return
    raw.split(";").forEach { part ->
      val name = part.substringBefore("=").trim()
      if (name.isNotBlank()) {
        cm.setCookie(url, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/")
      }
    }
  }

  private fun injectSaveLoginDismissHelper(view: WebView, url: String) {
    val lower = url.lowercase(Locale.US)
    if (
      !lower.contains("meta.ai") &&
      !lower.contains("meta.com") &&
      !lower.contains("facebook.com")
    ) {
      return
    }
    val js =
      """
      (function() {
        try {
          if (window.__metaAutoSaveDismissInstalled) {
            if (typeof window.__metaAutoDismissSaveLogin === 'function') {
              window.__metaAutoDismissSaveLogin();
            }
            return;
          }
          window.__metaAutoSaveDismissInstalled = true;
          var lastNotNowAt = 0;
          var lastStayAt = 0;

          var isVisible = function(el) {
            if (!el || !el.isConnected) return false;
            var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (!rect || rect.width < 10 || rect.height < 10) return false;
            var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) {
              return false;
            }
            return true;
          };

          var clickElement = function(el) {
            try {
              el.scrollIntoView({ block: 'center', inline: 'center' });
            } catch(_) {}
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
            } catch(_) {}
          };

          window.__metaAutoDismissSaveLogin = function() {
            try {
              var now = Date.now();
              var bodyText = ((document.body && (document.body.innerText || document.body.textContent)) || '').toLowerCase();
              var hostOverlay = document.getElementById('meta-ai-auto-task-overlay-host');

              var hasSaveLogin =
                bodyText.indexOf('save your login info') !== -1 ||
                bodyText.indexOf('save login info') !== -1;
              var hasLeavePage =
                bodyText.indexOf('leave page') !== -1 &&
                (bodyText.indexOf('your change may not be saved') !== -1 ||
                  bodyText.indexOf('stay on page') !== -1);

              if (!hasSaveLogin && !hasLeavePage) return;

              var getNormText = function(el) {
                return ((el && (el.innerText || el.textContent || (el.getAttribute && el.getAttribute('aria-label')) || '')) + '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .toLowerCase();
              };

              var findTargetButton = function(targetText, forbidText) {
                var primary = document.querySelectorAll('button, [role="button"], a, div[tabindex], span[tabindex]');
                for (var i = 0; i < primary.length; i++) {
                  var el = primary[i];
                  if (hostOverlay && hostOverlay.contains(el)) continue;
                  var txt = getNormText(el);
                  if (txt === targetText && isVisible(el)) return el;
                }
                var dialogNodes = document.querySelectorAll('[role="dialog"] *, [aria-modal="true"] *');
                for (var j = 0; j < dialogNodes.length; j++) {
                  var node = dialogNodes[j];
                  if (hostOverlay && hostOverlay.contains(node)) continue;
                  var nodeTxt = getNormText(node);
                  if (nodeTxt === targetText && isVisible(node)) {
                    var clickTarget = (node.closest && node.closest('[role="button"], button, a, div[tabindex], span[tabindex]')) || node;
                    var parentTxt = getNormText(clickTarget);
                    if (parentTxt === targetText && (!forbidText || parentTxt.indexOf(forbidText) === -1) && isVisible(clickTarget)) {
                      return clickTarget;
                    }
                    return node;
                  }
                }
                return null;
              };

              if (hasLeavePage && now - lastStayAt >= 800) {
                var stayBtn = findTargetButton('stay on page', 'leave page');
                if (stayBtn) {
                  lastStayAt = now;
                  clickElement(stayBtn);
                  return;
                }
              }
              if (hasSaveLogin && now - lastNotNowAt >= 1200) {
                var notNowBtn = findTargetButton('not now', 'save');
                if (notNowBtn) {
                  lastNotNowAt = now;
                  clickElement(notNowBtn);
                  return;
                }
              }
            } catch(_) {}
          };

          var observer = new MutationObserver(function() {
            window.__metaAutoDismissSaveLogin();
          });
          var rootTarget = document.documentElement || document.body;
          if (rootTarget) {
            observer.observe(rootTarget, { childList: true, subtree: true, characterData: true });
          }
          setInterval(function() {
            window.__metaAutoDismissSaveLogin();
          }, 500);
          setTimeout(function() {
            window.__metaAutoDismissSaveLogin();
          }, 150);
        } catch(_) {}
      })();
      """.trimIndent()
    view.post { view.evaluateJavascript(js, null) }
  }

  private fun updateSlotState(slotIndex: Int, transform: (TabSlotState) -> TabSlotState) {
    _tabStates.value =
      _tabStates.value.mapIndexed { i, item -> if (i == slotIndex) transform(item) else item }
  }

  private fun appendLog(slotIndex: Int, message: String) {
    val ts = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
    val line = LogLine(logSeq.incrementAndGet(), slotIndex, ts, message)
    val current = _logs.value
    _logs.value = (current + line).takeLast(250)
  }

  inner class PageScriptBridge {
    @JavascriptInterface
    fun onScriptResult(reqId: String, payloadJson: String) {
      pendingScriptCallbacks.remove(reqId)?.invoke(payloadJson)
    }
  }

  inner class WorkerJsBridge(private val slotIndex: Int) {

    @JavascriptInterface
    fun getSlotIndex(): Int = slotIndex

    @JavascriptInterface
    fun onWorkerReady(slot: Int) {
      workerReadyFlags[slot] = true
      updateSlotState(slot) { it.copy(isWorkerReady = true) }
      val queued =
        synchronized(pendingWorkerActions[slot]) {
          pendingWorkerActions[slot].toList().also { pendingWorkerActions[slot].clear() }
        }
      for (payload in queued) {
        sendActionToWorker(slot, payload)
      }
    }

    @JavascriptInterface
    fun onRuntimeMessage(slot: Int, messageJson: String) {
      val obj = runCatching { JSONObject(messageJson) }.getOrNull() ?: return
      when (obj.optString("type")) {
        "log" -> {
          val msg = obj.optString("msg", obj.optString("message"))
          if (msg.isNotBlank()) appendLog(slot, msg)
          obj.optJSONObject("state")?.let { st ->
            updateSlotState(slot) {
              it.copy(
                isRunning = st.optBoolean("isRunning", it.isRunning),
                currentStep = st.optString("currentStep", it.currentStep),
                completedCount = st.optInt("taskCount", it.completedCount),
              )
            }
          }
        }
        "stateUpdate" -> {
          obj.optJSONObject("state")?.let { st ->
            updateSlotState(slot) {
              it.copy(
                isRunning = st.optBoolean("isRunning", it.isRunning),
                currentStep = st.optString("currentStep", it.currentStep),
                completedCount = st.optInt("taskCount", it.completedCount),
              )
            }
          }
        }
        "step" -> {
          val name = obj.optString("name")
          if (name.isNotBlank()) updateSlotState(slot) { it.copy(currentStep = name) }
        }
        "count" -> {
          val count = obj.optInt("val", -1)
          if (count >= 0) updateSlotState(slot) { it.copy(completedCount = count) }
        }
      }
    }

    @JavascriptInterface
    fun onActionResponse(slot: Int, actionReqId: String, respJson: String) {
      pendingActionCallbacks.remove(actionReqId)?.invoke(respJson)
      val obj = runCatching { JSONObject(respJson) }.getOrNull() ?: return
      if (!obj.optBoolean("ok", true)) {
        val err = obj.optString("error")
        if (err.isNotBlank()) {
          updateSlotState(slot) { it.copy(lastError = err) }
          appendLog(slot, "Error: $err")
        }
      }
      obj.optJSONObject("state")?.let { st ->
        updateSlotState(slot) {
          it.copy(
            isRunning = st.optBoolean("isRunning", it.isRunning),
            currentStep = st.optString("currentStep", it.currentStep),
            completedCount = st.optInt("taskCount", it.completedCount),
          )
        }
      }
    }

    @JavascriptInterface
    fun nativeFetch(reqId: String, url: String, method: String, headersJson: String, body: String) {
      scope.launch(Dispatchers.IO) {
        try {
          val headersMap = mutableMapOf<String, String>()
          val hObj = runCatching { JSONObject(headersJson) }.getOrNull()
          if (hObj != null) {
            val it = hObj.keys()
            while (it.hasNext()) {
              val k = it.next()
              headersMap[k] = hObj.optString(k)
            }
          }
          val resp = NativeHttpClient.execute(url, method, headersMap, body)
          val payload =
            JSONObject().apply {
              put("status", resp.status)
              put("statusText", resp.statusText)
              put("bodyText", resp.bodyText)
              put("headers", JSONObject(resp.headers))
            }
          resolveWorkerAsync(slotIndex, reqId, true, payload.toString())
        } catch (t: Throwable) {
          val err = JSONObject().apply { put("error", t.message ?: "Network failure") }
          resolveWorkerAsync(slotIndex, reqId, false, err.toString())
        }
      }
    }

    @JavascriptInterface
    fun storageGet(slot: Int, keysJson: String): String = vaultRepo.storageGet(slot, keysJson)

    @JavascriptInterface
    fun storageSet(slot: Int, objJson: String) = vaultRepo.storageSet(slot, objJson)

    @JavascriptInterface
    fun storageRemove(slot: Int, keysJson: String) = vaultRepo.storageRemove(slot, keysJson)

    @JavascriptInterface
    fun tabsGet(slot: Int, tabId: Int): String {
      return JSONObject()
        .apply {
          put("id", activeTabIds[slot])
          put("url", tabUrls.get(slot))
          put("status", tabStatuses.get(slot))
          put("active", true)
        }
        .toString()
    }

    @JavascriptInterface
    fun tabsQuery(slot: Int, queryJson: String): String {
      return JSONArray()
        .apply {
          put(
            JSONObject().apply {
              put("id", activeTabIds[slot])
              put("url", tabUrls.get(slot))
              put("status", tabStatuses.get(slot))
              put("active", true)
            }
          )
        }
        .toString()
    }

    @JavascriptInterface
    fun tabsCreate(reqId: String, slot: Int, url: String) {
      scope.launch {
        val newId = tabIdSeq.incrementAndGet() + (slot + 1) * 1000
        activeTabIds[slot] = newId
        val targetUrl = url.trim().ifBlank { "about:blank" }
        val wv = pageWebViews[slot]
        if (wv != null) {
          if (targetUrl == "about:blank") {
            wv.stopLoading()
            wv.clearHistory()
            tabUrls.set(slot, "about:blank")
            tabStatuses.set(slot, "complete")
            wv.loadUrl("about:blank")
            updateSlotState(slot) {
              it.copy(currentUrl = "about:blank", isLoading = false, pageProgress = 100)
            }
            dispatchTabUpdated(slot, newId, "complete", "about:blank")
          } else {
            val currentCommitted = wv.url?.takeIf { it.isNotBlank() } ?: tabUrls.get(slot)
            tabUrls.set(slot, currentCommitted)
            tabStatuses.set(slot, "loading")
            updateSlotState(slot) { it.copy(isLoading = true) }
            dispatchTabUpdated(slot, newId, "loading", currentCommitted)
            wv.loadUrl(targetUrl)
          }
        }
        val tabJson =
          JSONObject()
            .apply {
              put("id", newId)
              put("url", tabUrls.get(slot))
              put("status", tabStatuses.get(slot))
              put("active", true)
            }
            .toString()
        resolveWorkerAsync(slot, reqId, true, tabJson)
      }
    }

    @JavascriptInterface
    fun tabsUpdate(reqId: String, slot: Int, tabId: Int, url: String) {
      scope.launch {
        val wv = pageWebViews[slot]
        val targetUrl = url.trim()
        if (wv != null && targetUrl.isNotBlank()) {
          if (targetUrl == "about:blank") {
            wv.stopLoading()
            tabUrls.set(slot, "about:blank")
            tabStatuses.set(slot, "complete")
            wv.loadUrl("about:blank")
            updateSlotState(slot) {
              it.copy(currentUrl = "about:blank", isLoading = false, pageProgress = 100)
            }
            dispatchTabUpdated(slot, activeTabIds[slot], "complete", "about:blank")
          } else {
            val currentCommitted = wv.url?.takeIf { it.isNotBlank() } ?: tabUrls.get(slot)
            tabUrls.set(slot, currentCommitted)
            tabStatuses.set(slot, "loading")
            updateSlotState(slot) { it.copy(isLoading = true) }
            dispatchTabUpdated(slot, activeTabIds[slot], "loading", currentCommitted)
            wv.loadUrl(targetUrl)
          }
        }
        val tabJson =
          JSONObject()
            .apply {
              put("id", activeTabIds[slot])
              put("url", tabUrls.get(slot))
              put("status", tabStatuses.get(slot))
              put("active", true)
            }
            .toString()
        resolveWorkerAsync(slot, reqId, true, tabJson)
      }
    }

    @JavascriptInterface
    fun tabsRemove(slot: Int, tabId: Int) {
      // Keep the attached WebView container intact so no black screen ever occurs
    }

    @JavascriptInterface
    fun tabsReload(reqId: String, slot: Int, tabId: Int) {
      scope.launch {
        pageWebViews[slot]?.reload()
        resolveWorkerAsync(slot, reqId, true, "{}")
      }
    }

    @JavascriptInterface
    fun executeScript(
      reqId: String,
      slot: Int,
      tabId: Int,
      allFrames: Boolean,
      frameIdsJson: String,
      funcStr: String,
      argsJson: String,
    ) {
      scope.launch {
        val wv = pageWebViews[slot]
        if (wv == null || funcStr.isBlank()) {
          resolveWorkerAsync(slot, reqId, true, "[]")
          return@launch
        }

        val internalReqId = "page_${slot}_${actionSeq.incrementAndGet()}"
        val escapedArgs = argsJson.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        val script =
          """
          (function(){
            var __id = ${JSONObject.quote(internalReqId)};
            var __reply = function(arr) {
              if (window.__ExtPageBridge && window.__ExtPageBridge.onScriptResult) {
                window.__ExtPageBridge.onScriptResult(__id, JSON.stringify(arr));
              }
            };
            try {
              var __fn = ($funcStr);
              var __args = $escapedArgs;
              Promise.resolve(__fn.apply(null, __args)).then(
                function(res) {
                  var out = [{ frameId: 0, result: res === undefined ? null : res }];
                  if ($allFrames && window.frames && window.frames.length > 0) {
                    var crossPending = false;
                    var frameSeq = 1;
                    for (var i = 0; i < window.frames.length; i++) {
                      try {
                        var fw = window.frames[i];
                        if (fw && fw.document) {
                          var subRes = __fn.apply(fw, __args);
                          if (subRes !== undefined && !(subRes && typeof subRes.then === 'function')) {
                            out.push({ frameId: frameSeq++, result: subRes });
                          }
                        } else if (fw) {
                          crossPending = true;
                        }
                      } catch(e) {
                        crossPending = true;
                      }
                    }
                    if (crossPending) {
                      var finished = false;
                      var onCrossReply = function(ev) {
                        var d = ev && ev.data;
                        if (!d || !d.__metaExtExecReply || d.execId !== __id) return;
                        out.push({ frameId: frameSeq++, result: d.result === undefined ? null : d.result });
                      };
                      window.addEventListener('message', onCrossReply);
                      for (var j = 0; j < window.frames.length; j++) {
                        try {
                          window.frames[j].postMessage({
                            __metaExtExecCmd: true,
                            action: 'evalFunc',
                            execId: __id,
                            funcStr: ${JSONObject.quote(funcStr)},
                            args: __args
                          }, '*');
                        } catch(e){}
                      }
                      setTimeout(function(){
                        if (finished) return;
                        finished = true;
                        window.removeEventListener('message', onCrossReply);
                        __reply(out);
                      }, 220);
                      return;
                    }
                  }
                  __reply(out);
                },
                function() { __reply([{ frameId: 0, result: null }]); }
              );
            } catch(e) {
              __reply([{ frameId: 0, result: null }]);
            }
          })();
          """.trimIndent()

        val resultJson =
          withTimeoutOrNull(3500L) {
            suspendCancellableCoroutine<String> { cont ->
              pendingScriptCallbacks[internalReqId] = { payload ->
                if (cont.isActive) cont.resume(payload)
              }
              cont.invokeOnCancellation { pendingScriptCallbacks.remove(internalReqId) }
              wv.evaluateJavascript(script, null)
            }
          } ?: run {
            pendingScriptCallbacks.remove(internalReqId)
            "[{ \"frameId\": 0, \"result\": null }]"
          }

        resolveWorkerAsync(slot, reqId, true, resultJson)
      }
    }

    @JavascriptInterface
    fun cookiesGetAll(slot: Int, domain: String): String {
      val cm = getSlotCookieManager(slot)
      val host = domain.trim().trimStart('.')
      val url = if (host.isNotBlank()) "https://$host/" else "https://www.meta.ai/"
      val raw = cm.getCookie(url).orEmpty()
      val arr = JSONArray()
      if (raw.isNotBlank()) {
        raw.split(";").forEach { pair ->
          val eq = pair.indexOf('=')
          if (eq > 0) {
            val name = pair.substring(0, eq).trim()
            val value = pair.substring(eq + 1).trim()
            if (name.isNotBlank()) {
              arr.put(
                JSONObject().apply {
                  put("name", name)
                  put("value", value)
                  put("domain", host.ifBlank { "meta.ai" })
                  put("path", "/")
                  put("secure", true)
                }
              )
            }
          }
        }
      }
      return arr.toString()
    }

    @JavascriptInterface
    fun cookiesRemove(slot: Int, url: String, name: String): Boolean {
      if (url.isBlank() || name.isBlank()) return false
      val cm = getSlotCookieManager(slot)
      cm.setCookie(url, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/")
      return true
    }

    @JavascriptInterface
    fun browsingDataRemove(reqId: String, slot: Int) {
      scope.launch {
        clearSlotSessionData(slot)
        resolveWorkerAsync(slot, reqId, true, "true")
      }
    }

    @JavascriptInterface
    fun downloadFile(slot: Int, url: String, filename: String): Int {
      return vaultRepo.saveDataUrlDownload(url, filename)
    }

    @JavascriptInterface
    fun updateSessionRules(slot: Int, optsJson: String) {
      val obj = runCatching { JSONObject(optsJson) }.getOrNull() ?: return
      val addRules = obj.optJSONArray("addRules")
      mediaBlockEnabled[slot] = addRules != null && addRules.length() > 0
    }
  }
}
