function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRunAborted() {
  return (
    typeof globalThis.__isAutomationAborted === "function" &&
    Boolean(globalThis.__isAutomationAborted())
  );
}

async function interruptibleDelay(ms) {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < end) {
    if (isRunAborted()) return false;
    await delay(Math.min(25, end - Date.now()));
  }
  return !isRunAborted();
}

function findByText(root, tag, text) {
  return [...root.querySelectorAll(tag)].find((el) =>
    el.textContent.trim().includes(text)
  );
}

function isSupportedOverlayUrl(url) {
  const u = String(url || "").toLowerCase();
  return (
    u.includes("meta.ai") ||
    u.includes("meta.com") ||
    u.includes("muse.ai") ||
    u.includes("facebook.com") ||
    u.includes("tempmail.plus")
  );
}

function sendLog(message) {
  if (typeof globalThis.__recordAndSendLog === "function") {
    globalThis.__recordAndSendLog(message);
    return;
  }

  const timestamp = new Date().toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
    chrome.runtime
      .sendMessage({
        type: "log",
        timestamp,
        msg: String(message),
        message: String(message),
      })
      .catch(() => {});
  }
}

function buildFrameTarget(tabId, frameId) {
  if (typeof frameId === "number" && frameId !== 0) {
    return { tabId, frameIds: [frameId] };
  }
  return { tabId };
}

function withTimeout(promise, timeoutMs = 8000, fallbackValue = null) {
  let timerId = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      timerId = setTimeout(() => resolve(fallbackValue), timeoutMs);
    }),
  ]).finally(() => {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  });
}

async function executeInAllFrames(tabId, func, args = [], options = {}) {
  const acceptResult =
    typeof options.acceptResult === "function"
      ? options.acceptResult
      : (val) => val !== null && val !== undefined && val !== false && val !== -1;

  const topFrameExec = async () => {
    try {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId },
          func,
          args,
        }),
        1400,
        []
      );
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  };

  if (options.topOnly === true) {
    return await topFrameExec();
  }

  if (options.forceAllFrames !== true) {
    const topRes = await topFrameExec();
    if (topRes.some((entry) => entry && acceptResult(entry.result))) {
      return topRes;
    }
    if (options.skipSubframes === true) {
      return topRes;
    }

    try {
      const allRes = await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func,
          args,
        }),
        320,
        null
      );
      if (Array.isArray(allRes) && allRes.length > 0) {
        return allRes;
      }
    } catch {}

    return topRes;
  }

  try {
    const allRes = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func,
        args,
      }),
      700,
      null
    );
    if (Array.isArray(allRes) && allRes.length > 0) {
      return allRes;
    }
  } catch {}

  return await topFrameExec();
}

const NETWORK_ERROR_PHRASES = [
  "this site can't be reached",
  "this page isn't working",
  "there is no internet connection",
  "no internet",
  "err_internet_disconnected",
  "err_name_not_resolved",
  "err_connection_timed_out",
  "err_connection_reset",
  "err_connection_refused",
  "err_connection_aborted",
  "err_connection_closed",
  "err_network_changed",
  "err_timed_out",
  "err_ssl_protocol_error",
  "dns_probe_finished",
  "took too long to respond",
  "server ip address could not be found",
  "the connection was reset",
  "http error 502",
  "http error 503",
  "http error 504",
  "502 bad gateway",
  "503 service unavailable",
  "504 gateway timeout",
  "unable to connect",
  "check your internet connection",
  "check your connection",
];

async function inspectTabHealth(tabId) {
  const result = {
    url: "",
    status: "",
    isBrowserLoading: false,
    isDomLoading: false,
    isLoading: false,
    isNetworkError: false,
    errorReason: "",
    isOffline: false,
    isBlankShell: false,
  };
  if (!tabId) return result;

  try {
    const tab = await withTimeout(chrome.tabs.get(tabId), 1500, null);
    if (!tab) return result;
    const tabUrl = String(tab.url || "");
    const tabUrlLower = tabUrl.toLowerCase();
    result.url = tabUrl;
    result.status = String(tab.status || "");
    result.isBrowserLoading = tab.status === "loading";

    if (
      tabUrlLower.startsWith("chrome-error://") ||
      tabUrlLower.startsWith("about:neterror")
    ) {
      result.isNetworkError = true;
      result.errorReason = "browser error page";
      return result;
    }

    const isHttp = tabUrlLower.startsWith("http://") || tabUrlLower.startsWith("https://");
    if (isHttp) {
      try {
        const probe = await withTimeout(
          chrome.scripting.executeScript({
            target: { tabId },
            func: (phrases) => {
              const readyState = String(document.readyState || "");
              const isOffline =
                typeof navigator !== "undefined" && navigator.onLine === false;
              const rawText = (document.body && document.body.innerText) || "";
              const bodyLower = rawText.replace(/\s+/g, " ").trim().toLowerCase();
              const matchedPhrase =
                bodyLower.length <= 2400
                  ? phrases.find((p) => bodyLower.includes(p)) || ""
                  : "";
              const hasInteractive = Boolean(
                document.querySelector(
                  "input, button, a, select, textarea, iframe, [role='button']"
                )
              );
              const isBlankShell =
                readyState === "complete" &&
                bodyLower.length === 0 &&
                !hasInteractive;
              return {
                readyState,
                isOffline,
                matchedPhrase,
                isBlankShell,
              };
            },
            args: [NETWORK_ERROR_PHRASES],
          }),
          1100,
          null
        );
        const info = probe && probe[0] && probe[0].result;
        if (info) {
          result.isDomLoading = info.readyState !== "complete";
          result.isOffline = Boolean(info.isOffline);
          result.isBlankShell = Boolean(info.isBlankShell);
          if (info.matchedPhrase) {
            result.isNetworkError = true;
            result.errorReason = info.matchedPhrase;
          } else if (info.isOffline && result.isBlankShell) {
            result.isNetworkError = true;
            result.errorReason = "navigator offline";
          }
        }
      } catch {
        // Ignore script injection failures on transitional frames
      }
    }

    result.isLoading = result.isBrowserLoading || result.isDomLoading;
  } catch {}

  return result;
}

async function recoverFromNetworkOrLoading(tabId, options = {}) {
  if (!tabId || isRunAborted()) return { recovered: false };
  const maxReloads = Number.isFinite(options.maxReloads)
    ? Math.min(2, Math.max(0, options.maxReloads))
    : 2;
  const maxLoadingWaitMs = Number.isFinite(options.maxLoadingWaitMs)
    ? options.maxLoadingWaitMs
    : 30000;
  const fallbackUrl = typeof options.fallbackUrl === "string" ? options.fallbackUrl : "";

  let reloads = 0;
  const deadline = Date.now() + maxLoadingWaitMs;

  while (Date.now() < deadline) {
    if (isRunAborted()) return { recovered: false };
    const health = await inspectTabHealth(tabId);

    if (health.isNetworkError || health.isOffline || health.isBlankShell) {
      if (health.isOffline) {
        sendLog("Network connection offline — waiting before refreshing...");
        const offlineEnd = Math.min(deadline, Date.now() + 6000);
        while (Date.now() < offlineEnd && !isRunAborted()) {
          await interruptibleDelay(400);
          const check = await inspectTabHealth(tabId);
          if (!check.isOffline) break;
        }
      }

      if (reloads >= maxReloads) {
        return { recovered: false, health };
      }

      reloads += 1;
      const reason = health.errorReason || (health.isBlankShell ? "blank page" : "network stall");
      sendLog(`Browser/network issue detected (${reason}) — refreshing tab (${reloads}/${maxReloads})...`);
      try {
        if (
          fallbackUrl &&
          (health.url.toLowerCase().startsWith("chrome-error://") || health.url === "about:blank")
        ) {
          await withTimeout(chrome.tabs.update(tabId, { url: fallbackUrl }), 3000, null);
        } else {
          await withTimeout(chrome.tabs.reload(tabId), 3000, null);
        }
      } catch {}
      await interruptibleDelay(350);
      await waitForTabComplete(tabId, 20000);
      continue;
    }

    if (health.isBrowserLoading || health.isDomLoading) {
      await interruptibleDelay(250);
      continue;
    }

    return { recovered: true, health, reloads };
  }

  return { recovered: false };
}

async function waitForTabComplete(tabId, timeoutMs = 10000, expectedHost = "", options = {}) {
  const startAt = Date.now();
  const baseDeadline = startAt + timeoutMs;
  const hardDeadline =
    startAt + Math.max(timeoutMs, Number(options.loadingGraceMs) || 32000);
  const hostNeedle = String(expectedHost || "").toLowerCase();
  const hostWaitCutoff = startAt + Math.min(timeoutMs, 2200);
  let netReloadCount = 0;

  while (Date.now() < hardDeadline) {
    if (isRunAborted()) {
      return null;
    }
    try {
      const tab = await withTimeout(chrome.tabs.get(tabId), 1500, null);
      const tabUrl = (tab && tab.url) || "";
      const tabUrlLower = tabUrl.toLowerCase();
      const isHttp = tabUrlLower.startsWith("http://") || tabUrlLower.startsWith("https://");

      if (
        (tabUrlLower.startsWith("chrome-error://") || tabUrlLower.startsWith("about:neterror")) &&
        netReloadCount < 2
      ) {
        netReloadCount += 1;
        sendLog(`Browser load error detected — refreshing tab (${netReloadCount}/2)...`);
        await withTimeout(chrome.tabs.reload(tabId), 3000, null).catch(() => {});
        if (!(await interruptibleDelay(400))) return null;
        continue;
      }

      if (hostNeedle && !tabUrlLower.includes(hostNeedle) && Date.now() < hostWaitCutoff) {
        if (!(await interruptibleDelay(25))) {
          return null;
        }
        continue;
      }

      if (isHttp) {
        try {
          const check = await withTimeout(
            chrome.scripting.executeScript({
              target: { tabId },
              func: (phrases) => {
                const ready = document.readyState === "complete";
                const interactive = document.readyState === "interactive";
                const bodyText = (document.body && document.body.innerText) || "";
                const bodyLower = bodyText.replace(/\s+/g, " ").trim().toLowerCase();
                const scripts = Array.from(document.querySelectorAll("script"))
                  .map((s) => s.textContent || "")
                  .join(" ");
                const isChallengeStub =
                  scripts.includes("__rd_verify") && bodyText.trim().length < 20;
                const matchedNetErr =
                  bodyLower.length <= 2400
                    ? phrases.find((p) => bodyLower.includes(p)) || ""
                    : "";
                return {
                  ready,
                  interactive,
                  isChallengeStub,
                  matchedNetErr,
                  hasContent: bodyText.trim().length > 12,
                };
              },
              args: [NETWORK_ERROR_PHRASES],
            }),
            1200,
            null
          );
          const info = check && check[0] && check[0].result;
          if (info && info.matchedNetErr && netReloadCount < 2) {
            netReloadCount += 1;
            sendLog(`Network error page ("${info.matchedNetErr}") — reloading tab (${netReloadCount}/2)...`);
            await withTimeout(chrome.tabs.reload(tabId), 3000, null).catch(() => {});
            if (!(await interruptibleDelay(500))) return null;
            continue;
          }
          if (
            info &&
            !info.isChallengeStub &&
            (info.ready ||
              (tab && tab.status === "complete") ||
              (info.interactive && info.hasContent))
          ) {
            return tab;
          }
        } catch {
          if (tab && tab.status === "complete") {
            return tab;
          }
        }
      } else if (tab && tab.status === "complete") {
        return tab;
      }

      // After base timeout, only keep waiting if browser is genuinely still loading
      if (Date.now() >= baseDeadline && (!tab || tab.status !== "loading")) {
        return tab;
      }
    } catch {
      if (Date.now() >= baseDeadline) break;
    }
    if (!(await interruptibleDelay(25))) {
      return null;
    }
  }

  try {
    return await withTimeout(chrome.tabs.get(tabId), 1500, null);
  } catch {
    return null;
  }
}

function isExtensionPopupUrl(url) {
  if (!url) return false;
  return (
    url.startsWith("chrome-extension://") ||
    url.startsWith("moz-extension://") ||
    url.startsWith("devtools://") ||
    url.startsWith("extension://")
  );
}

function isProtectedNewTabUrl(url) {
  if (!url) return false;
  return (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-native://") ||
    url.startsWith("chrome-search://") ||
    url.startsWith("edge://") ||
    url.startsWith("edge-native://") ||
    url.startsWith("quetta://") ||
    url.startsWith("kiwi://") ||
    url.startsWith("mises://") ||
    url.startsWith("lemur://") ||
    url.startsWith("yandex://") ||
    url.startsWith("browser://") ||
    url.startsWith("vivaldi://") ||
    url.startsWith("opera://") ||
    url.startsWith("about:newtab") ||
    url.startsWith("about:home")
  );
}

function scoreWebTab(tab) {
  if (!tab || tab.id === undefined || isExtensionPopupUrl(tab.url)) return -1;
  const u = String(tab.url || "").toLowerCase();
  if (u.includes("auth.meta.com") || u.includes("accountscenter.meta.com")) {
    return tab.active ? 110 : 90;
  }
  if (u.includes("meta.ai") || u.includes("muse.ai") || u.includes("facebook.com")) {
    return tab.active ? 95 : 75;
  }
  if ((u.startsWith("http://") || u.startsWith("https://")) && !isProtectedNewTabUrl(u)) {
    return tab.active ? 60 : 40;
  }
  return tab.active ? 20 : 10;
}

function isAuthPriorityUrl(url) {
  const u = String(url || "").toLowerCase();
  return (
    u.includes("auth.meta.com") ||
    u.includes("accountscenter.meta.com") ||
    u.includes("facebook.com/login") ||
    u.includes("facebook.com/checkpoint")
  );
}

function isPlainMetaLanding(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (host === "meta.ai" || host === "www.meta.ai") && !parsed.pathname.includes("login");
  } catch {
    return /^https?:\/\/(www\.)?meta\.ai\/?(\?.*)?(#.*)?$/i.test(String(url));
  }
}

async function findTargetWebTab(preferredTabId = null, options = {}) {
  const stickToPreferred = Boolean(options && options.stickToPreferred);
  const allowChildAuthSwitch = Boolean(options && options.allowChildAuthSwitch);
  const knownTabIds = options && options.knownTabIds instanceof Set ? options.knownTabIds : null;
  let preferredTab = null;

  if (preferredTabId !== null && preferredTabId !== undefined) {
    try {
      const existing = await withTimeout(chrome.tabs.get(preferredTabId), 2000, null);
      if (existing && existing.id !== undefined && !isExtensionPopupUrl(existing.url)) {
        preferredTab = existing;
        if (stickToPreferred) {
          return preferredTab;
        }
      }
    } catch {}
  }

  const queries = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true },
  ];

  let activeWebTab = null;
  for (const q of queries) {
    try {
      const list = await withTimeout(chrome.tabs.query(q), 2000, []);
      if (Array.isArray(list) && list.length > 0) {
        const match = list.find((t) => t && t.id !== undefined && !isExtensionPopupUrl(t.url));
        if (match) {
          activeWebTab = match;
          break;
        }
      }
    } catch {}
  }

  if (preferredTab) {
    if (activeWebTab && activeWebTab.id !== preferredTab.id) {
      const spawnedFromPreferred = activeWebTab.openerTabId === preferredTab.id;
      const isNewAuthTab =
        allowChildAuthSwitch &&
        isAuthPriorityUrl(activeWebTab.url) &&
        (!knownTabIds || !knownTabIds.has(activeWebTab.id));
      if (spawnedFromPreferred || isNewAuthTab) {
        return activeWebTab;
      }
    }

    if (allowChildAuthSwitch && isPlainMetaLanding(preferredTab.url)) {
      try {
        const allTabs = await withTimeout(chrome.tabs.query({}), 2000, []);
        if (Array.isArray(allTabs)) {
          const childAuthTab = allTabs.find(
            (t) =>
              t &&
              t.id !== undefined &&
              t.id !== preferredTab.id &&
              !isExtensionPopupUrl(t.url) &&
              (t.openerTabId === preferredTab.id ||
                (knownTabIds && !knownTabIds.has(t.id) && isAuthPriorityUrl(t.url)))
          );
          if (childAuthTab) {
            return childAuthTab;
          }
        }
      } catch {}
    }

    return preferredTab;
  }

  if (activeWebTab) {
    return activeWebTab;
  }

  try {
    const allTabs = await withTimeout(chrome.tabs.query({}), 2000, []);
    if (Array.isArray(allTabs) && allTabs.length > 0) {
      const scored = allTabs
        .map((t) => ({ tab: t, score: scoreWebTab(t) }))
        .filter((item) => item.score >= 0)
        .sort((a, b) => b.score - a.score);
      if (scored.length > 0) {
        return scored[0].tab;
      }
    }
  } catch {}

  return null;
}

async function syncActiveTabId(fallbackTabId, options = {}) {
  const best = await findTargetWebTab(fallbackTabId, options);
  if (best && best.id !== undefined) {
    return best.id;
  }
  return fallbackTabId;
}

async function getTabUrl(tabId) {
  try {
    const tab = await withTimeout(chrome.tabs.get(tabId), 1200, null);
    return (tab && tab.url) || "";
  } catch {
    return "";
  }
}

async function navigateAndWait(url, waitMs = 250, preferredTabId = null) {
  let activeTab = await findTargetWebTab(preferredTabId, {
    stickToPreferred: preferredTabId !== null && preferredTabId !== undefined,
  });
  let tabId;

  let targetHost = "";
  let targetRootHost = "";
  let targetPathname = "";
  try {
    const parsedTarget = new URL(url);
    targetHost = parsedTarget.hostname.toLowerCase();
    targetPathname = (parsedTarget.pathname || "").replace(/\/+$/, "").toLowerCase();
    const parts = targetHost.split(".");
    targetRootHost = parts.length >= 2 ? parts.slice(-2).join(".") : targetHost;
  } catch {}

  const normalizeComparableUrl = (candidateUrl) =>
    String(candidateUrl || "").trim().replace(/\/+$/, "").toLowerCase();

  const urlMatchesTargetOrigin = (candidateUrl) => {
    const u = String(candidateUrl || "").toLowerCase();
    if (!u || u === "about:blank") return false;
    if (!targetHost) return u.startsWith(String(url || "").toLowerCase());
    try {
      const h = new URL(candidateUrl).hostname.toLowerCase();
      return (
        h === targetHost ||
        (targetRootHost && (h === targetRootHost || h.endsWith("." + targetRootHost))) ||
        h.includes("auth.meta.com") ||
        h.includes("accountscenter.meta.com")
      );
    } catch {
      return u.includes(targetHost);
    }
  };

  let sawLoading = false;
  let sawCompleteAfterLoading = false;
  let listener = null;

  if (
    typeof chrome !== "undefined" &&
    chrome.tabs &&
    chrome.tabs.onUpdated &&
    typeof chrome.tabs.onUpdated.addListener === "function"
  ) {
    listener = (updatedTabId, changeInfo) => {
      if (tabId !== undefined && updatedTabId !== tabId) return;
      if (changeInfo.status === "loading" || (changeInfo.url && urlMatchesTargetOrigin(changeInfo.url))) {
        sawLoading = true;
      } else if (changeInfo.status === "complete" && sawLoading) {
        sawCompleteAfterLoading = true;
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  }

  try {
    if (!activeTab || activeTab.id === undefined) {
      activeTab = await withTimeout(chrome.tabs.create({ url, active: true }), 4000, null);
      if (!activeTab || activeTab.id === undefined) {
        throw new Error(`Failed to create tab for ${url}`);
      }
      tabId = activeTab.id;
    } else {
      const initialUrl = activeTab.url || "";
      tabId = activeTab.id;
      const isSameTargetUrl =
        Boolean(initialUrl) &&
        normalizeComparableUrl(initialUrl) === normalizeComparableUrl(url);

      let initialHost = "";
      let initialPathname = "";
      try {
        const parsedInitial = new URL(initialUrl);
        initialHost = parsedInitial.hostname.toLowerCase();
        initialPathname = (parsedInitial.pathname || "").replace(/\/+$/, "").toLowerCase();
      } catch {}

      const needsDifferentPathOnSameHost =
        Boolean(targetPathname) &&
        Boolean(initialHost) &&
        initialHost === targetHost &&
        initialPathname !== targetPathname;

      const isUrlCommitted = (candidateUrl) => {
        if (!candidateUrl) return false;
        if (!isSameTargetUrl && normalizeComparableUrl(candidateUrl) === normalizeComparableUrl(initialUrl)) {
          return false;
        }
        if (needsDifferentPathOnSameHost) {
          try {
            const cPath = (new URL(candidateUrl).pathname || "").replace(/\/+$/, "").toLowerCase();
            if (cPath === targetPathname || cPath.includes(targetPathname)) return true;
          } catch {}
        }
        return urlMatchesTargetOrigin(candidateUrl) || candidateUrl !== initialUrl;
      };

      try {
        activeTab = await withTimeout(chrome.tabs.update(tabId, { url, active: true }), 3000, null);
        if (!activeTab) throw new Error("tabs.update timeout");
      } catch {
        try {
          activeTab = await withTimeout(chrome.tabs.update(tabId, { url }), 3000, null);
          if (!activeTab) throw new Error("tabs.update fallback timeout");
        } catch {
          activeTab = await withTimeout(chrome.tabs.create({ url, active: true }), 3500, null);
          if (!activeTab || activeTab.id === undefined) {
            throw new Error(`Failed to navigate tab to ${url}`);
          }
          tabId = activeTab.id;
        }
      }

      if (isProtectedNewTabUrl(initialUrl)) {
        await interruptibleDelay(200);
        try {
          const checkTab = await withTimeout(chrome.tabs.get(tabId), 1500, null);
          if (
            checkTab &&
            checkTab.status !== "loading" &&
            isProtectedNewTabUrl(checkTab.url)
          ) {
            const created = await withTimeout(chrome.tabs.create({ url, active: true }), 3500, null);
            if (created && created.id !== undefined) tabId = created.id;
          }
        } catch {
          const created = await withTimeout(chrome.tabs.create({ url, active: true }), 3500, null);
          if (created && created.id !== undefined) tabId = created.id;
        }
      }

      // Check shortly whether navigation actually initiated; Android Chromium sometimes ignores tabs.update on active web tabs
      const navStartDeadline = Date.now() + 450;
      let navCommitted = false;
      while (Date.now() < navStartDeadline) {
        if (isRunAborted() || sawLoading || sawCompleteAfterLoading) {
          navCommitted = true;
          break;
        }
        try {
          const cur = await withTimeout(chrome.tabs.get(tabId), 1000, null);
          if (cur) {
            if (cur.status === "loading") {
              sawLoading = true;
              navCommitted = true;
              break;
            }
            if (isUrlCommitted(cur.url)) {
              navCommitted = true;
              break;
            }
          }
        } catch {
          break;
        }
        await delay(30);
      }

      // Fallback 1: If cross-origin/new navigation did not start (still on initialUrl), trigger window.location.assign directly in-tab
      const stuckSameHost =
        !navCommitted &&
        targetHost &&
        initialHost &&
        initialHost !== targetHost &&
        !urlMatchesTargetOrigin(initialUrl);

      if (!navCommitted || stuckSameHost) {
        try {
          const curCheck = await withTimeout(chrome.tabs.get(tabId), 1000, null);
          const curUrlNow = (curCheck && curCheck.url) || "";
          const stillOnInitial =
            curUrlNow === initialUrl &&
            targetHost &&
            (!urlMatchesTargetOrigin(curUrlNow) || needsDifferentPathOnSameHost);
          if (
            stillOnInitial &&
            chrome.scripting &&
            typeof chrome.scripting.executeScript === "function"
          ) {
            await withTimeout(
              chrome.scripting.executeScript({
                target: { tabId },
                func: (dest) => {
                  try {
                    window.location.assign(dest);
                  } catch {
                    window.location.href = dest;
                  }
                  return true;
                },
                args: [url],
              }),
              1200,
              null
            ).catch(() => null);

            const assignWaitEnd = Date.now() + 550;
            while (!sawLoading && !sawCompleteAfterLoading && Date.now() < assignWaitEnd) {
              if (isRunAborted()) break;
              const checkAfter = await withTimeout(chrome.tabs.get(tabId), 900, null);
              if (
                checkAfter &&
                (checkAfter.status === "loading" || isUrlCommitted(checkAfter.url))
              ) {
                if (checkAfter.status === "loading") sawLoading = true;
                navCommitted = true;
                break;
              }
              await delay(35);
            }
          }
        } catch {}
      }

      // Fallback 2: If tab still stubbornly stays on old host or wrong path (e.g. muse.ai/access or accountscenter.meta.com root), open a fresh active tab
      if (!navCommitted && targetHost) {
        try {
          const finalPreCheck = await withTimeout(chrome.tabs.get(tabId), 1000, null);
          const stillStuckUrl = (finalPreCheck && finalPreCheck.url) || "";
          if (
            finalPreCheck &&
            finalPreCheck.status !== "loading" &&
            (!urlMatchesTargetOrigin(stillStuckUrl) || needsDifferentPathOnSameHost) &&
            stillStuckUrl === initialUrl
          ) {
            const oldStuckId = tabId;
            const created = await withTimeout(chrome.tabs.create({ url, active: true }), 3500, null);
            if (created && created.id !== undefined) {
              tabId = created.id;
              if (oldStuckId !== tabId && chrome.tabs && typeof chrome.tabs.remove === "function") {
                chrome.tabs.remove(oldStuckId).catch(() => {});
              }
            }
          }
        } catch {}
      }
    }

    if (!isRunAborted()) {
      await waitForTabComplete(tabId, 10000, targetRootHost || targetHost);
    }
  } finally {
    if (
      listener &&
      typeof chrome !== "undefined" &&
      chrome.tabs &&
      chrome.tabs.onUpdated &&
      typeof chrome.tabs.onUpdated.removeListener === "function"
    ) {
      chrome.tabs.onUpdated.removeListener(listener);
    }
  }

  if (waitMs > 0) {
    await interruptibleDelay(waitMs);
  }
  return { tabId, url: (await getTabUrl(tabId)) || url };
}

/**
 * Step 9: Powerful Detector + Auto-Scroll Search.
 * Scrolls window & scrollable modal/dialog containers if target is not immediately visible.
 */
async function scrollSearchContainers(tabId, stepIndex = 0) {
  try {
    await executeInAllFrames(
      tabId,
      (idx) => {
        const direction = idx % 2 === 0 ? 1 : -1;
        const stepPx = 340 * direction;

        const scrollables = Array.from(
          document.querySelectorAll('[role="dialog"], [role="main"], main, section, div')
        ).filter((el) => {
          if (!el || el.id === "meta-ai-auto-task-overlay-host") return false;
          if (el.scrollHeight <= el.clientHeight + 24) return false;
          const st = window.getComputedStyle(el);
          return /auto|scroll|overlay/i.test(st.overflowY || st.overflow || "");
        });

        let scrolledAny = false;
        for (const sc of scrollables) {
          const prev = sc.scrollTop;
          sc.scrollTop = Math.max(0, prev + stepPx);
          if (sc.scrollTop !== prev) {
            sc.dispatchEvent(new Event("scroll", { bubbles: true }));
            scrolledAny = true;
          }
        }

        const maxScroll = Math.max(
          0,
          (document.documentElement?.scrollHeight || 0) - (window.innerHeight || 800)
        );
        if (maxScroll > 16) {
          const nextY =
            idx % 4 === 0
              ? 0
              : Math.min(maxScroll, Math.max(0, (window.scrollY || 0) + stepPx));
          window.scrollTo({ top: nextY, behavior: "instant" });
          scrolledAny = true;
        }
        return scrolledAny;
      },
      [stepIndex],
      { topOnly: true }
    );
  } catch {}
}

async function waitForElement(tabId, selectorOrText, timeoutMs = 12000, options = {}) {
  const pollIntervalMs = 25;
  const startAt = Date.now();
  let deadline = startAt + timeoutMs;
  const hardLoadingDeadline =
    startAt + timeoutMs + (timeoutMs >= 1500 ? 25000 : 0);
  const targets = Array.isArray(selectorOrText) ? selectorOrText : [selectorOrText];
  const autoScroll = options.autoScroll !== false;
  let pollCycle = 0;
  let netReloadCount = 0;
  let loggedSlowLoading = false;

  while (true) {
    if (isRunAborted()) {
      return null;
    }

    try {
      const checkSubframesNow =
        options.includeSubframes === true ||
        (timeoutMs >= 600 && (pollCycle === 0 || pollCycle % 6 === 0));
      const results = await executeInAllFrames(
        tabId,
        (targetList) => {
          function findByText(root, tag, text) {
            return [...root.querySelectorAll(tag)].find((el) =>
              el.textContent.trim().includes(text)
            );
          }

          const queryDeep = (sel) => {
            const out = [];
            const visit = (root) => {
              if (!root || typeof root.querySelectorAll !== "function") return;
              try {
                out.push(...Array.from(root.querySelectorAll(sel)));
              } catch {
                return;
              }
              const all = root.querySelectorAll("*");
              for (let i = 0; i < all.length; i++) {
                if (all[i] && all[i].shadowRoot) {
                  visit(all[i].shadowRoot);
                }
              }
            };
            visit(document);
            return out;
          };

          const getEffectiveRect = (node) => {
            const rect = node.getBoundingClientRect();
            if (rect && rect.width >= 2 && rect.height >= 2) return rect;
            const style = window.getComputedStyle(node);
            if (style.display === "contents" && node.children) {
              for (const child of Array.from(node.children)) {
                const cRect = getEffectiveRect(child);
                if (cRect && cRect.width >= 2 && cRect.height >= 2) return cRect;
              }
            }
            return rect;
          };

          const isVisible = (node) => {
            if (!node) return false;
            if (node.id === "meta-ai-auto-task-overlay-host") return false;
            if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
            if (node.closest && node.closest('[aria-hidden="true"], [inert]')) return false;

            const selfStyle = window.getComputedStyle(node);
            if (selfStyle.display !== "contents" && typeof node.checkVisibility === "function") {
              try {
                if (!node.checkVisibility({ checkVisibilityCSS: true })) {
                  return false;
                }
              } catch {}
            }

            let cur = node;
            while (cur && cur.nodeType === 1) {
              const style = window.getComputedStyle(cur);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse" ||
                style.opacity === "0"
              ) {
                return false;
              }
              if (
                cur !== node &&
                (style.overflow === "hidden" ||
                  style.overflow === "clip" ||
                  style.overflowX === "hidden" ||
                  style.overflowY === "hidden")
              ) {
                const pr = cur.getBoundingClientRect();
                if (pr && (pr.width < 2 || pr.height < 2)) {
                  return false;
                }
              }
              cur = cur.parentElement;
            }

            const rect = getEffectiveRect(node);
            if (!rect || rect.width < 2 || rect.height < 2) return false;
            const vw = window.innerWidth || 1280;
            if (rect.right <= 2 || rect.left >= vw - 2) return false;
            return true;
          };

          const getLabel = (node) =>
            (
              node.innerText ||
              node.textContent ||
              node.value ||
              node.getAttribute("aria-label") ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim()
              .toLowerCase();

          const accessDeniedBody = ((document.body && document.body.innerText) || "")
            .replace(/\s+/g, " ")
            .toLowerCase();
          if (
            accessDeniedBody.includes("you are not allowed to access this page at this time") ||
            (accessDeniedBody.includes("access denied") &&
              queryDeep("h1, h2, h3, h4, span, div, p").some(
                (n) => isVisible(n) && getLabel(n) === "access denied"
              ))
          ) {
            return "__META_ACCESS_DENIED__";
          }

          for (const target of targetList) {
            if (!target) continue;

            try {
              const allBySelector = queryDeep(target);
              const visibleMatch = allBySelector.find(isVisible);
              if (visibleMatch) {
                return target;
              }
            } catch {}

            const rawTarget = String(target).trim();
            const needle = rawTarget.replace(/\s+/g, " ").toLowerCase();
            if (!needle) continue;

            const interactiveTags =
              'a, button, [role="button"], [role="link"], input[type="button"], input[type="submit"], [tabindex="0"]';
            const interactiveNodes = queryDeep(interactiveTags).filter(isVisible);

            if (interactiveNodes.some((node) => getLabel(node) === needle)) {
              return target;
            }

            const interactivePartial = findByText(document, interactiveTags, rawTarget);
            if (
              (interactivePartial && isVisible(interactivePartial)) ||
              interactiveNodes.some((node) => getLabel(node).includes(needle))
            ) {
              return target;
            }

            const textTags = "h1, h2, h3, h4, p, span, label, div";
            const textNodes = queryDeep(textTags).filter(isVisible);

            if (textNodes.some((node) => getLabel(node) === needle)) {
              return target;
            }

            const looseMatch = textNodes.find((node) => getLabel(node).includes(needle));
            if (looseMatch) {
              return target;
            }
          }

          return null;
        },
        [targets],
        {
          acceptResult: (val) => Boolean(val),
          skipSubframes: !checkSubframesNow,
        }
      );

      if (Array.isArray(results)) {
        const deniedHit = results.find(
          (entry) => entry && entry.result === "__META_ACCESS_DENIED__"
        );
        if (deniedHit) {
          throw new Error(
            "ACCESS_DENIED_RESET:You are not allowed to access this page at this time."
          );
        }
        const hit = results.find((entry) => entry && entry.result);
        if (hit && hit.result) {
          return hit.result;
        }
      }
    } catch (err) {
      if (err && err.message && err.message.startsWith("ACCESS_DENIED_RESET:")) {
        throw err;
      }
    }

    pollCycle += 1;
    if (timeoutMs >= 1500 && pollCycle % 16 === 0) {
      const health = await inspectTabHealth(tabId);
      if (health.isNetworkError && netReloadCount < 2) {
        netReloadCount += 1;
        sendLog(`Network issue during wait (${health.errorReason || "load error"}) — refreshing tab...`);
        await withTimeout(chrome.tabs.reload(tabId), 3000, null).catch(() => {});
        await waitForTabComplete(tabId, 20000);
        deadline = Math.min(hardLoadingDeadline, Math.max(deadline, Date.now() + Math.min(timeoutMs, 10000)));
        continue;
      }
      if (health.isLoading && Date.now() + 2000 >= deadline && Date.now() < hardLoadingDeadline) {
        deadline = Math.min(hardLoadingDeadline, Date.now() + 5000);
        if (!loggedSlowLoading) {
          loggedSlowLoading = true;
          sendLog("Browser still loading — extending wait to avoid timeout...");
        }
      }
    }

    if (autoScroll && timeoutMs >= 1000 && pollCycle >= 8 && pollCycle % 8 === 0) {
      await scrollSearchContainers(tabId, Math.floor(pollCycle / 8));
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    if (!(await interruptibleDelay(Math.min(pollIntervalMs, remainingMs)))) {
      return null;
    }
  }

  return null;
}

async function readInputValues(tabId, selector) {
  try {
    const res = await executeInAllFrames(
      tabId,
      (sel) => {
        const queryDeep = (s) => {
          const out = [];
          const visit = (root) => {
            if (!root || typeof root.querySelectorAll !== "function") return;
            try {
              out.push(...Array.from(root.querySelectorAll(s)));
            } catch {
              return;
            }
            const all = root.querySelectorAll("*");
            for (let i = 0; i < all.length; i++) {
              if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
            }
          };
          visit(document);
          return out;
        };
        const isVisible = (node) => {
          if (!node) return false;
          if (node.closest && node.closest('[aria-hidden="true"]')) return false;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const style = window.getComputedStyle(cur);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              style.visibility === "collapse" ||
              style.opacity === "0"
            ) {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        return queryDeep(sel)
          .filter((n) => isVisible(n) && !n.disabled)
          .map((n) => String(n.value ?? ""));
      },
      [selector]
    );
    const values = [];
    if (Array.isArray(res)) {
      for (const r of res) {
        if (r && Array.isArray(r.result)) {
          values.push(...r.result);
        }
      }
    }
    return values;
  } catch {
    return [];
  }
}

async function fillInput(tabId, selector, value, options = {}) {
  const targetVal = String(value ?? "");
  const verifyDelayMs = Number.isFinite(options.verifyDelayMs) ? options.verifyDelayMs : 40;
  const maxFillAttempts = Number.isFinite(options.maxFillAttempts) ? options.maxFillAttempts : 4;
  const matchDigitsOnly = Boolean(options && options.matchDigitsOnly);
  const targetDigits = matchDigitsOnly ? targetVal.replace(/\D/g, "") : "";

  const fillOnce = async (preferExecCommand = false) => {
    const probeResults = await executeInAllFrames(
      tabId,
      (sel) => {
        const queryDeep = (s) => {
          const out = [];
          const visit = (root) => {
            if (!root || typeof root.querySelectorAll !== "function") return;
            try {
              out.push(...Array.from(root.querySelectorAll(s)));
            } catch {
              return;
            }
            const all = root.querySelectorAll("*");
            for (let i = 0; i < all.length; i++) {
              if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
            }
          };
          visit(document);
          return out;
        };

        const isVisible = (node) => {
          if (!node) return false;
          if (node.closest && node.closest('[aria-hidden="true"]')) return false;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const style = window.getComputedStyle(cur);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              style.visibility === "collapse" ||
              style.opacity === "0"
            ) {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const candidates = queryDeep(sel);
        if (candidates.some((n) => isVisible(n) && !n.disabled)) return 2;
        if (candidates.some((n) => !n.disabled)) return 1;
        return 0;
      },
      [selector]
    );

    let targetFrameId = 0;
    if (Array.isArray(probeResults)) {
      const best =
        probeResults.find((r) => r && r.result === 2) ||
        probeResults.find((r) => r && r.result === 1);
      if (best && typeof best.frameId === "number") {
        targetFrameId = best.frameId;
      }
    }

    const fillRunner = (sel, val, useExec) => {
      const queryDeep = (s) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(s)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            style.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const candidates = queryDeep(sel);
      const el =
        candidates.find((node) => isVisible(node) && !node.disabled && !node.readOnly) ||
        candidates.find((node) => isVisible(node) && !node.disabled) ||
        candidates.find((node) => !node.disabled) ||
        candidates[0];

      if (!el) {
        return { ok: false, error: `Element not found: ${sel}` };
      }

      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", behavior: "instant" });
      }
      el.focus();
      if (typeof el.click === "function") {
        try {
          el.click();
        } catch {}
      }

      const proto =
        el instanceof window.HTMLTextAreaElement
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const valueSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

      const resetTracker = (node) => {
        try {
          if (node._valueTracker && typeof node._valueTracker.setValue === "function") {
            node._valueTracker.setValue("__reset__");
          }
        } catch {}
      };

      const dispatchInputEvents = (node, inputVal) => {
        try {
          if (typeof InputEvent === "function") {
            node.dispatchEvent(
              new InputEvent("beforeinput", {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: "insertText",
                data: inputVal,
              })
            );
          }
        } catch {}
        try {
          if (typeof InputEvent === "function") {
            node.dispatchEvent(
              new InputEvent("input", {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: "insertText",
                data: inputVal,
              })
            );
          } else {
            node.dispatchEvent(new Event("input", { bubbles: true }));
          }
        } catch {
          node.dispatchEvent(new Event("input", { bubbles: true }));
        }
        node.dispatchEvent(new Event("change", { bubbles: true }));
      };

      if (el.value) {
        resetTracker(el);
        if (valueSetter) {
          valueSetter.call(el, "");
        } else {
          el.value = "";
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }

      let execWorked = false;
      if (useExec && typeof document.execCommand === "function") {
        try {
          el.focus();
          if (typeof el.select === "function") el.select();
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, val);
          execWorked = String(el.value || "").trim() === String(val).trim();
        } catch {}
      }

      if (!execWorked) {
        resetTracker(el);
        if (valueSetter) {
          valueSetter.call(el, val);
        } else {
          el.value = val;
        }
        dispatchInputEvents(el, val);
      } else {
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { ok: true, value: el.value };
    };

    let results = null;
    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    try {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func: fillRunner,
          args: [selector, targetVal, preferExecCommand],
        }),
        3000,
        null
      );
    } catch {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func: fillRunner,
          args: [selector, targetVal, preferExecCommand],
        }),
        3000,
        null
      );
    }

    const outcome = results && results[0] && results[0].result;
    if (!outcome || !outcome.ok) {
      throw new Error((outcome && outcome.error) || `Failed to fill input: ${selector}`);
    }
    return outcome;
  };

  let lastError = null;
  for (let attempt = 0; attempt < maxFillAttempts; attempt++) {
    if (isRunAborted()) throw new Error("Aborted");
    try {
      await fillOnce(attempt >= 1);
      if (verifyDelayMs > 0) {
        await interruptibleDelay(verifyDelayMs);
      }
      const currentValues = await readInputValues(tabId, selector);
      if (
        currentValues.some((v) => v.trim() === targetVal.trim()) ||
        (matchDigitsOnly &&
          targetDigits.length >= 6 &&
          currentValues.some((v) => {
            const digits = String(v).replace(/\D/g, "");
            return digits === targetDigits || digits.endsWith(targetDigits);
          })) ||
        (currentValues.length === 0 && targetVal === "")
      ) {
        return true;
      }
      lastError = new Error(
        `Input "${selector}" did not retain value after settle (got: ${JSON.stringify(currentValues)})`
      );
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxFillAttempts - 1) {
      await interruptibleDelay(50);
    }
  }

  throw lastError || new Error(`Failed to verify filled input: ${selector}`);
}

async function fillDobFields(tabId, dob, options = { yearOnly: false }) {
  const probeResults = await executeInAllFrames(tabId, () => {
    const controls = document.querySelectorAll(
      "select, input:not([type='hidden']):not([type='password']), [role='combobox'], [role='button'], [aria-haspopup='listbox'], [aria-haspopup='menu'], button, [tabindex='0']"
    );
    return controls.length >= 1;
  });

  let targetFrameId = 0;
  if (Array.isArray(probeResults)) {
    const found =
      probeResults.find((r) => r && r.result === true && r.frameId === 0) ||
      probeResults.find((r) => r && r.result === true);
    if (found && typeof found.frameId === "number") {
      targetFrameId = found.frameId;
    }
  }

  const runInFrame = async (func, args) => {
    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    try {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func,
          args,
        }),
        3000,
        null
      );
      return res && res[0] ? res[0].result : null;
    } catch {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func,
          args,
        }),
        3000,
        null
      );
      return res && res[0] ? res[0].result : null;
    }
  };

  const selectComboOrField = async (roleType, targetCandidates, yearMatchRegex = null) => {
    const prep = await runInFrame(
      ({ role, candidates, yearRegexSource }) => {
        const MONTH_NAMES = [
          "january", "february", "march", "april", "may", "june",
          "july", "august", "september", "october", "november", "december",
        ];

        const queryDeep = (sel) => {
          const out = [];
          const visit = (root) => {
            if (!root || typeof root.querySelectorAll !== "function") return;
            try {
              out.push(...Array.from(root.querySelectorAll(sel)));
            } catch {
              return;
            }
            const all = root.querySelectorAll("*");
            for (let i = 0; i < all.length; i++) {
              if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
            }
          };
          visit(document);
          return out;
        };

        const getEffectiveRect = (node) => {
          const rect = node.getBoundingClientRect();
          if (rect && rect.width >= 2 && rect.height >= 2) return rect;
          const style = window.getComputedStyle(node);
          if (style.display === "contents" && node.children) {
            for (const child of Array.from(node.children)) {
              const cRect = getEffectiveRect(child);
              if (cRect && cRect.width >= 2 && cRect.height >= 2) return cRect;
            }
          }
          return rect;
        };

        const isVisible = (node) => {
          if (!node) return false;
          if (node.id === "meta-ai-auto-task-overlay-host") return false;
          if (node.closest && node.closest('[aria-hidden="true"]')) return false;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const style = window.getComputedStyle(cur);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              style.visibility === "collapse" ||
              style.opacity === "0"
            ) {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = getEffectiveRect(node);
          return rect && rect.width >= 2 && rect.height >= 2;
        };

        const resetTracker = (node) => {
          try {
            if (node._valueTracker && typeof node._valueTracker.setValue === "function") {
              node._valueTracker.setValue("__reset__");
            }
          } catch {}
        };

        const setInputVal = (el, val) => {
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value"
          )?.set;
          resetTracker(el);
          if (setter) {
            setter.call(el, "");
            el.dispatchEvent(new Event("input", { bubbles: true }));
            resetTracker(el);
            setter.call(el, String(val));
          } else {
            el.value = String(val);
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          try {
            el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "0" }));
          } catch {}
          el.dispatchEvent(new Event("blur", { bubbles: true }));
        };

        const setSelectVal = (el, candList) => {
          const lowerCands = candList.map((c) => String(c).trim().toLowerCase());
          const opts = Array.from(el.options || []);
          const match = opts.find((opt) => {
            const val = String(opt.value || "").trim().toLowerCase();
            const txt = String(opt.textContent || "").trim().toLowerCase();
            return lowerCands.some((c) => val === c || txt === c || txt.startsWith(c));
          });
          if (!match) return false;
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLSelectElement.prototype,
            "value"
          )?.set;
          if (setter) setter.call(el, match.value);
          else el.value = match.value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        };

        const dispatchFullClick = (clickable) => {
          if (!clickable) return;
          if (typeof clickable.scrollIntoView === "function") {
            clickable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          }
          if (typeof clickable.focus === "function") {
            clickable.focus();
          }
          const rect = getEffectiveRect(clickable);
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const baseInit = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            clientX: cx,
            clientY: cy,
            button: 0,
          };
          try {
            clickable.dispatchEvent(
              new PointerEvent("pointerdown", { ...baseInit, buttons: 1, pointerId: 1, isPrimary: true })
            );
          } catch {}
          clickable.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));
          try {
            clickable.dispatchEvent(
              new PointerEvent("pointerup", { ...baseInit, buttons: 0, pointerId: 1, isPrimary: true })
            );
          } catch {}
          clickable.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));
          clickable.click();
        };

        const maxAllowedWidth = Math.max(640, (window.innerWidth || 1280) * 0.96);
        const rawCombos = queryDeep(
          'select, input:not([type="hidden"]):not([type="password"]), [role="combobox"], [role="button"], [aria-haspopup="listbox"], [aria-haspopup="menu"], button, [tabindex="0"]'
        ).filter(isVisible);

        const isDedicatedPickerControl = (node) =>
          node.tagName === "SELECT" ||
          node.tagName === "INPUT" ||
          node.getAttribute("role") === "combobox" ||
          node.hasAttribute("aria-haspopup");

        const parsedControls = [];
        for (const c of rawCombos) {
          if (c.disabled) continue;
          if (
            c.getAttribute("role") !== "combobox" &&
            c.querySelector('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"], select')
          ) {
            continue;
          }
          const r = getEffectiveRect(c);
          if (
            c.tagName !== "SELECT" &&
            (r.height > 96 || r.height < 20 || r.width < 45 || r.width > maxAllowedWidth)
          ) {
            continue;
          }

          const t = [
            c.innerText || c.textContent || "",
            c.getAttribute("aria-label") || "",
            c.getAttribute("placeholder") || "",
            c.getAttribute("name") || "",
            c.getAttribute("id") || "",
            c.getAttribute("autocomplete") || "",
            c.value || "",
          ]
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();

          if (
            !t ||
            t.includes("continue") ||
            t.includes("already have") ||
            t.includes("save login") ||
            t.includes("log in") ||
            t.includes("sign in") ||
            t.includes("sign up") ||
            t.includes("terms") ||
            t.includes("privacy") ||
            t.includes("cookie") ||
            t.includes("meta platforms") ||
            t.includes("©") ||
            t.includes("email") ||
            t.includes("password")
          ) {
            continue;
          }

          let detectedRole = "";
          if (
            /\byear\b|\byyyy\b|bday-year/.test(t) ||
            (/\b(19\d\d|20\d\d)\b/.test(t) && t.length < 40)
          ) {
            detectedRole = "year";
          } else if (
            /\bmonth\b|\bmm\b|bday-month/.test(t) ||
            MONTH_NAMES.some((mn) => t.includes(mn) || new RegExp(`\\b${mn.slice(0, 3)}\\b`).test(t))
          ) {
            detectedRole = "month";
          } else if (
            /\bday\b|\bdd\b|bday-day/.test(t) ||
            (/\b([12]?\d|3[01])\b/.test(t) &&
              (isDedicatedPickerControl(c) || c.getAttribute("role") === "button"))
          ) {
            detectedRole = "day";
          }

          parsedControls.push({
            el: c,
            role: detectedRole,
            text: t,
            rect: r,
            priority: isDedicatedPickerControl(c) ? 2 : 1,
          });
        }

        const roleMatches = parsedControls
          .filter((item) => item.role === role)
          .sort((a, b) => b.priority - a.priority);
        let targetEntry = roleMatches[0] || null;
        if (!targetEntry) {
          const dobSelects = parsedControls.filter((item) => isDedicatedPickerControl(item.el));
          if (dobSelects.length >= 3) {
            const idxMap = { month: 0, day: 1, year: 2 };
            if (role === "year") {
              const sortedByWidth = dobSelects.slice().sort((a, b) => b.rect.width - a.rect.width);
              const sortedByBottom = dobSelects.slice().sort((a, b) => b.rect.top - a.rect.top);
              targetEntry =
                sortedByWidth[0].rect.width > sortedByWidth[1].rect.width + 40
                  ? sortedByWidth[0]
                  : sortedByBottom[0].rect.top > sortedByBottom[1].rect.top + 12
                    ? sortedByBottom[0]
                    : dobSelects[2];
            } else {
              targetEntry = dobSelects[idxMap[role]] || null;
            }
          }
        }

        if (!targetEntry) {
          return { ok: false, missing: true };
        }

        const targetEl = targetEntry.el;
        const currentText = String(targetEl.value || targetEl.innerText || targetEl.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        const lowerText = currentText.toLowerCase();

        if (role === "year") {
          const ym = currentText.match(/\b(19\d\d|20\d\d)\b/);
          const parsedYear = ym ? Number(ym[1]) : NaN;
          if (
            Number.isFinite(parsedYear) &&
            parsedYear >= 1940 &&
            parsedYear <= 2006 &&
            (!yearRegexSource || new RegExp(yearRegexSource).test(currentText))
          ) {
            return { ok: true, done: true, valueText: currentText, extractedYear: parsedYear };
          }
        } else if (role === "month") {
          const hasValidMonth =
            lowerText &&
            !lowerText.includes("month") &&
            (MONTH_NAMES.some(
              (mn) => lowerText.includes(mn) || new RegExp(`\\b${mn.slice(0, 3)}\\b`).test(lowerText)
            ) ||
              /^(1[0-2]|0?[1-9])$/.test(lowerText));
          if (hasValidMonth) {
            return { ok: true, done: true, valueText: currentText };
          }
        } else if (role === "day") {
          const hasValidDay =
            lowerText &&
            !lowerText.includes("day") &&
            /\b([12]?\d|3[01])\b/.test(lowerText) &&
            !/\b(19\d\d|20\d\d)\b/.test(lowerText);
          if (hasValidDay) {
            return { ok: true, done: true, valueText: currentText };
          }
        }

        if (targetEl.tagName === "SELECT") {
          if (!setSelectVal(targetEl, candidates)) {
            return { ok: false, error: `Could not select ${role} option from <select>` };
          }
          const updatedVal = String(targetEl.value || "");
          const ym = updatedVal.match(/\b(19\d\d|20\d\d)\b/);
          return {
            ok: true,
            done: true,
            valueText: updatedVal,
            extractedYear: ym ? Number(ym[1]) : undefined,
          };
        }

        if (targetEl.tagName === "INPUT" && targetEl.getAttribute("role") !== "combobox") {
          setInputVal(targetEl, candidates[0]);
          const updatedVal = String(targetEl.value || "");
          const ym = updatedVal.match(/\b(19\d\d|20\d\d)\b/);
          return {
            ok: true,
            done: true,
            valueText: updatedVal,
            extractedYear: ym ? Number(ym[1]) : undefined,
          };
        }

        dispatchFullClick(targetEl);
        return { ok: true, done: false };
      },
      [{ role: roleType, candidates: targetCandidates, yearRegexSource: yearMatchRegex }]
    );

    if (!prep) {
      throw new Error(`Failed inspecting ${roleType} field`);
    }
    if (prep.missing) {
      return { missing: true };
    }
    if (!prep.ok) {
      throw new Error(prep.error || `Failed preparing ${roleType} field`);
    }
    if (prep.done) {
      return prep;
    }

    const pollDeadline = Date.now() + 5500;
    await interruptibleDelay(45);
    let scrollDirection = 1;

    while (Date.now() < pollDeadline) {
      if (isRunAborted()) throw new Error("Aborted");
      const pickOutcome = await runInFrame(
        ({ role, candidates, dir }) => {
          const lowerCands = candidates.map((c) => String(c).trim().toLowerCase());
          const queryDeep = (sel) => {
            const out = [];
            const visit = (root) => {
              if (!root || typeof root.querySelectorAll !== "function") return;
              try {
                out.push(...Array.from(root.querySelectorAll(sel)));
              } catch {
                return;
              }
              const all = root.querySelectorAll("*");
              for (let i = 0; i < all.length; i++) {
                if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
              }
            };
            visit(document);
            return out;
          };

          const getEffectiveRect = (node) => {
            const rect = node.getBoundingClientRect();
            if (rect && rect.width >= 2 && rect.height >= 2) return rect;
            const style = window.getComputedStyle(node);
            if (style.display === "contents" && node.children) {
              for (const child of Array.from(node.children)) {
                const cRect = getEffectiveRect(child);
                if (cRect && cRect.width >= 2 && cRect.height >= 2) return cRect;
              }
            }
            return rect;
          };

          const isVisible = (node) => {
            if (!node) return false;
            if (node.id === "meta-ai-auto-task-overlay-host") return false;
            if (node.closest && node.closest('[aria-hidden="true"]')) return false;
            let cur = node;
            while (cur && cur.nodeType === 1) {
              const style = window.getComputedStyle(cur);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse" ||
                style.opacity === "0"
              ) {
                return false;
              }
              cur = cur.parentElement;
            }
            const rect = getEffectiveRect(node);
            return rect && rect.width >= 2 && rect.height >= 2;
          };

          const dispatchFullClick = (clickable) => {
            if (typeof clickable.scrollIntoView === "function") {
              clickable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            }
            if (typeof clickable.focus === "function") {
              clickable.focus();
            }
            const rect = getEffectiveRect(clickable);
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const baseInit = {
              bubbles: true,
              cancelable: true,
              composed: true,
              view: window,
              clientX: cx,
              clientY: cy,
              button: 0,
            };
            try {
              clickable.dispatchEvent(
                new PointerEvent("pointerdown", { ...baseInit, buttons: 1, pointerId: 1, isPrimary: true })
              );
            } catch {}
            clickable.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));
            try {
              clickable.dispatchEvent(
                new PointerEvent("pointerup", { ...baseInit, buttons: 0, pointerId: 1, isPrimary: true })
              );
            } catch {}
            clickable.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));
            clickable.click();
          };

          const optionQuery =
            '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="button"], li, button, a, span, div';
          const candidatesEls = queryDeep(optionQuery).filter((el) => {
            if (el.id === "meta-ai-auto-task-overlay-host") return false;
            const elRole = (el.getAttribute("role") || "").toLowerCase();
            if (el.hasAttribute("aria-haspopup") || elRole === "combobox") {
              return false;
            }
            if (
              el.closest &&
              el.closest('[aria-haspopup]') &&
              !el.closest('[role="listbox"], [role="menu"]')
            ) {
              return false;
            }
            let cur = el;
            while (cur && cur.nodeType === 1) {
              const st = window.getComputedStyle(cur);
              if (st.display === "none" || st.visibility === "hidden") return false;
              cur = cur.parentElement;
            }
            return true;
          });

          const matches = candidatesEls.filter((node) => {
            const txt = (node.innerText || node.textContent || "")
              .replace(/\s+/g, " ")
              .trim()
              .toLowerCase();
            const dataVal = (node.getAttribute("data-value") || "").trim().toLowerCase();
            const ariaLabel = (node.getAttribute("aria-label") || "").trim().toLowerCase();
            return lowerCands.some((c) => txt === c || dataVal === c || ariaLabel === c);
          });

          const exactMatch =
            matches.find(
              (n) =>
                ["OPTION", "LI", "BUTTON", "A"].includes((n.tagName || "").toUpperCase()) ||
                ["option", "menuitem", "menuitemradio", "radio", "button"].includes(
                  n.getAttribute("role") || ""
                )
            ) || matches[matches.length - 1];

          if (exactMatch) {
            const clickable =
              exactMatch.closest(
                '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="button"], li, button, a, [tabindex]'
              ) || exactMatch;
            if (
              !clickable.hasAttribute("aria-haspopup") &&
              clickable.getAttribute("role") !== "combobox"
            ) {
              dispatchFullClick(clickable);
              return { status: "clicked" };
            }
          }

          const sampleNode = candidatesEls.find((n) => {
            if (!isVisible(n)) return false;
            const t = (n.innerText || n.textContent || "").trim();
            if (role === "year") return /^(19\d\d|20[0-2]\d)$/.test(t);
            if (role === "day") return /^([12]?\d|3[01])$/.test(t);
            return /^(january|february|march|april|may|june|july|august|september|october|november|december)/i.test(
              t
            );
          });

          if (sampleNode) {
            let scroller = sampleNode.parentElement;
            while (scroller && scroller !== document.body && scroller !== document.documentElement) {
              const st = window.getComputedStyle(scroller);
              const overflowY = st.overflowY || st.overflow || "";
              if (
                scroller.scrollHeight > scroller.clientHeight + 8 &&
                /auto|scroll|overlay/i.test(overflowY)
              ) {
                const prevTop = scroller.scrollTop;
                const delta =
                  Math.max(200, Math.round(scroller.clientHeight * 0.65)) * (dir >= 0 ? 1 : -1);
                scroller.scrollTop = Math.max(0, prevTop + delta);
                scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
                return { status: "scrolled", moved: scroller.scrollTop !== prevTop };
              }
              if (scroller.scrollHeight > scroller.clientHeight + 24) {
                const prevTop = scroller.scrollTop;
                const delta =
                  Math.max(200, Math.round(scroller.clientHeight * 0.65)) * (dir >= 0 ? 1 : -1);
                scroller.scrollTop = Math.max(0, prevTop + delta);
                if (scroller.scrollTop !== prevTop) {
                  scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
                  return { status: "scrolled", moved: true };
                }
              }
              scroller = scroller.parentElement;
            }
            window.scrollBy(0, 220 * (dir >= 0 ? 1 : -1));
            return { status: "scrolled-window", moved: true };
          }

          return { status: "waiting" };
        },
        [{ role: roleType, candidates: targetCandidates, dir: scrollDirection }]
      );

      if (pickOutcome && pickOutcome.status === "scrolled" && pickOutcome.moved === false) {
        scrollDirection = scrollDirection * -1;
      }

      if (pickOutcome && pickOutcome.status === "clicked") {
        await interruptibleDelay(70);
        if (roleType === "year") {
          const check = await runInFrame((targetYearStr) => {
            const elems = Array.from(
              document.querySelectorAll(
                '[role="combobox"], [role="button"], [aria-haspopup="listbox"], [aria-haspopup="menu"], select, button, [tabindex="0"]'
              )
            );
            for (const el of elems) {
              if (
                el.getAttribute("role") !== "combobox" &&
                el.querySelector('[role="combobox"], [aria-haspopup="listbox"], select')
              ) {
                continue;
              }
              const elRole = (el.getAttribute("role") || "").toLowerCase();
              if (["option", "menuitem", "menuitemradio", "radio"].includes(elRole)) continue;
              if (el.closest && el.closest('[role="listbox"], [role="menu"]')) continue;
              const txt = (el.value || el.innerText || el.textContent || "").trim();
              if (txt.includes(targetYearStr)) {
                return { verified: true, extractedYear: Number(targetYearStr), valueText: txt };
              }
            }
            const openYears = Array.from(
              document.querySelectorAll('[role="option"], [role="menuitem"], li, span, div')
            ).filter((n) => {
              if (
                n.closest &&
                n.closest('[aria-haspopup]') &&
                !n.closest('[role="listbox"], [role="menu"]')
              ) {
                return false;
              }
              const t = (n.innerText || n.textContent || "").trim();
              return t === "2026" || t === "2025" || t === "2024" || t === "2023";
            }).length;
            return { verified: openYears < 3, extractedYear: Number(targetYearStr) };
          }, [String(targetCandidates[0])]);
          if (check && check.verified) {
            return { ok: true, done: true, extractedYear: check.extractedYear };
          }
        } else {
          return { ok: true, done: true };
        }
      }

      await interruptibleDelay(40);
    }

    throw new Error(`Could not select ${roleType} (${targetCandidates[0]}) from DOB picker`);
  };

  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];
  const targetYear = Math.min(2006, Math.max(1940, Number(dob && dob.year) || 1999));
  const targetMonth = Math.min(12, Math.max(1, Number(dob && dob.month) || 6));
  const targetDay = Math.min(28, Math.max(1, Number(dob && dob.day) || 15));

  const yearRes = await selectComboOrField("year", [String(targetYear)], `\\b${targetYear}\\b`);
  if (yearRes.missing) {
    throw new Error("Year field not found on DOB screen");
  }
  const finalYear =
    Number.isFinite(yearRes.extractedYear) && yearRes.extractedYear <= 2006
      ? yearRes.extractedYear
      : targetYear;

  await interruptibleDelay(30);

  let finalMonth = targetMonth;
  if (!(options && options.skipMonthDay)) {
    const mName = MONTH_NAMES[targetMonth - 1];
    const mShort = mName.slice(0, 3);
    const monthRes = await selectComboOrField("month", [
      mName,
      mShort,
      String(targetMonth),
      String(targetMonth).padStart(2, "0"),
    ]).catch(() => ({ missing: true }));
    if (monthRes && monthRes.valueText) {
      const mLower = monthRes.valueText.toLowerCase();
      const idx = MONTH_NAMES.findIndex(
        (mn) => mLower.includes(mn.toLowerCase()) || mLower.includes(mn.slice(0, 3).toLowerCase())
      );
      if (idx >= 0) finalMonth = idx + 1;
      else {
        const mNum = mLower.match(/\b(1[0-2]|0?[1-9])\b/);
        if (mNum) finalMonth = Number(mNum[1]);
      }
    }

    await interruptibleDelay(30);

    const dayRes = await selectComboOrField("day", [
      String(targetDay),
      String(targetDay).padStart(2, "0"),
    ]).catch(() => ({ missing: true }));
    let finalDay = targetDay;
    if (dayRes && dayRes.valueText) {
      const dNum = dayRes.valueText.match(/\b([12]?\d|3[01])\b/);
      if (dNum) finalDay = Number(dNum[1]);
    }
    return { month: finalMonth, day: finalDay, year: finalYear };
  }

  return { month: finalMonth, day: targetDay, year: finalYear };
}

async function findAndFillPasswordReactSafe(tabId, password, waitMs = 2600) {
  const cleanPwd = String(password || "");
  if (cleanPwd.length < 6) {
    throw new Error("Account password must be at least 6 characters.");
  }

  const pollDeadline = Date.now() + Math.max(0, Number(waitMs) || 0);

  const runAttempt = async (pwdVal) => {
    const probeResults = await executeInAllFrames(tabId, () => {
      const inputs = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        inputs.push(...Array.from(root.querySelectorAll("input")));
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
        }
      };
      visit(document);

      const getInputMeta = (i) => {
        const parts = [
          i.placeholder,
          i.getAttribute("aria-label"),
          i.name,
          i.id,
          i.getAttribute("autocomplete"),
        ];
        if (i.labels && i.labels.length > 0) {
          for (const lbl of Array.from(i.labels)) {
            parts.push(lbl.innerText || lbl.textContent || "");
          }
        }
        let box = i.parentElement;
        for (let d = 0; d < 2 && box; d++) {
          const txt = (box.innerText || box.textContent || "").trim();
          if (txt && txt.length < 60) parts.push(txt);
          box = box.parentElement;
        }
        return parts.filter(Boolean).join(" ").toLowerCase();
      };

      return inputs.some((i) => {
        const r = i.getBoundingClientRect();
        if (r.width <= 16 || r.height <= 8) return false;
        const type = (i.type || "").toLowerCase();
        const meta = getInputMeta(i);
        return type === "password" || meta.includes("password");
      });
    });

    let targetFrameId = -1;
    if (Array.isArray(probeResults)) {
      const hit = probeResults.find((r) => r && r.result === true);
      if (hit) targetFrameId = typeof hit.frameId === "number" ? hit.frameId : 0;
    }
    if (targetFrameId === -1) {
      return { found: false, filled: false, length: 0 };
    }

    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    const filler = (val) => {
      const inputs = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        inputs.push(...Array.from(root.querySelectorAll("input")));
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
        }
      };
      visit(document);

      const getInputMeta = (i) => {
        const parts = [
          i.placeholder,
          i.getAttribute("aria-label"),
          i.name,
          i.id,
          i.getAttribute("autocomplete"),
        ];
        if (i.labels && i.labels.length > 0) {
          for (const lbl of Array.from(i.labels)) {
            parts.push(lbl.innerText || lbl.textContent || "");
          }
        }
        let box = i.parentElement;
        for (let d = 0; d < 2 && box; d++) {
          const txt = (box.innerText || box.textContent || "").trim();
          if (txt && txt.length < 60) parts.push(txt);
          box = box.parentElement;
        }
        return parts.filter(Boolean).join(" ").toLowerCase();
      };

      const pwdEl = inputs.find((i) => {
        if (i.disabled || i.readOnly) return false;
        let cur = i;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
            return false;
          }
          cur = cur.parentElement;
        }
        const r = i.getBoundingClientRect();
        if (r.width <= 16 || r.height <= 8) return false;
        const type = (i.type || "").toLowerCase();
        const meta = getInputMeta(i);
        return type === "password" || meta.includes("password");
      });

      if (!pwdEl) {
        return { found: false, filled: false, length: 0 };
      }

      if (typeof pwdEl.scrollIntoView === "function") {
        pwdEl.scrollIntoView({ block: "center", behavior: "instant" });
      }
      pwdEl.focus();
      if (typeof pwdEl.click === "function") {
        try {
          pwdEl.click();
        } catch {}
      }

      try {
        if (pwdEl._valueTracker && typeof pwdEl._valueTracker.setValue === "function") {
          pwdEl._valueTracker.setValue("__reset__");
        }
      } catch {}

      const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      if (proto && proto.set) {
        proto.set.call(pwdEl, val);
      } else {
        pwdEl.value = val;
      }

      try {
        if (typeof InputEvent === "function") {
          pwdEl.dispatchEvent(
            new InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: "insertText",
              data: val,
            })
          );
          pwdEl.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: "insertText",
              data: val,
            })
          );
        } else {
          pwdEl.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch {
        pwdEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
      pwdEl.dispatchEvent(new Event("change", { bubbles: true }));
      try {
        pwdEl.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "a" }));
      } catch {}

      return {
        found: true,
        filled: String(pwdEl.value || "") === val && val.length >= 6,
        length: String(pwdEl.value || "").length,
      };
    };

    let res = null;
    try {
      res = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func: filler,
          args: [pwdVal],
        }),
        2500,
        null
      );
    } catch {
      res = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func: filler,
          args: [pwdVal],
        }),
        2500,
        null
      );
    }
    return (res && res[0] && res[0].result) || { found: false, filled: false, length: 0 };
  };

  while (true) {
    if (isRunAborted()) {
      return { found: false, filled: false, length: 0 };
    }
    try {
      const outcome = await runAttempt(cleanPwd);
      if (outcome.found && outcome.filled) {
        await interruptibleDelay(45);
        return outcome;
      }
    } catch {}
    if (Date.now() >= pollDeadline) break;
    if (!(await interruptibleDelay(35))) {
      return { found: false, filled: false, length: 0 };
    }
  }

  return { found: false, filled: false, length: 0 };
}

async function checkDobContinueConditions(tabId) {
  try {
    const res = await executeInAllFrames(tabId, () => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const maxAllowedWidth = Math.max(640, (window.innerWidth || 1280) * 0.96);
      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
            return false;
          }
          cur = cur.parentElement;
        }
        const r = node.getBoundingClientRect();
        return r && r.width > 0 && r.height > 0;
      };

      let detectedYear = null;
      const yearCandidates = queryDeep(
        'select, input:not([type="hidden"]):not([type="password"]), [role="combobox"], [role="button"], [aria-haspopup="listbox"], [aria-haspopup="menu"], button, [tabindex="0"]'
      )
        .filter((c) => {
          if (!isVisible(c)) return false;
          if (
            c.getAttribute("role") !== "combobox" &&
            c.querySelector('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"], select')
          ) {
            return false;
          }
          const cRole = (c.getAttribute("role") || "").toLowerCase();
          if (["option", "menuitem", "menuitemradio", "radio"].includes(cRole)) return false;
          if (c.closest && c.closest('[role="listbox"], [role="menu"]')) return false;
          const r = c.getBoundingClientRect();
          if (
            c.tagName !== "SELECT" &&
            (r.height > 96 || r.height < 20 || r.width < 45 || r.width > maxAllowedWidth)
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const prio = (n) =>
            n.tagName === "SELECT" ||
            n.tagName === "INPUT" ||
            n.getAttribute("role") === "combobox" ||
            n.hasAttribute("aria-haspopup")
              ? 2
              : 1;
          return prio(b) - prio(a);
        });

      for (const c of yearCandidates) {
        const txt = (
          (c.value || "") +
          " " +
          (c.innerText || c.textContent || "") +
          " " +
          (c.getAttribute("aria-label") || "")
        )
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (
          txt.includes("continue") ||
          txt.includes("already have") ||
          txt.includes("save login") ||
          txt.includes("terms") ||
          txt.includes("privacy") ||
          txt.includes("cookie") ||
          txt.includes("meta platforms") ||
          txt.includes("©")
        ) {
          continue;
        }
        const m = txt.match(/\b(19\d\d|20\d\d)\b/);
        if (m) {
          detectedYear = Number(m[1]);
          break;
        }
      }
      const yearOk = Number.isFinite(detectedYear) && detectedYear >= 1940 && detectedYear <= 2006;

      const pwdEl = queryDeep("input").find((i) => {
        if (!isVisible(i)) return false;
        const r = i.getBoundingClientRect();
        if (r.width <= 20 || r.height <= 12) return false;
        const type = (i.type || "").toLowerCase();
        const meta = (
          (i.placeholder || "") +
          " " +
          (i.getAttribute("aria-label") || "") +
          " " +
          (i.name || "") +
          " " +
          (i.getAttribute("autocomplete") || "")
        ).toLowerCase();
        return type === "password" || meta.includes("password");
      });
      const hasPwdInput = Boolean(pwdEl);
      const pwdLength = pwdEl ? String(pwdEl.value || "").length : 0;
      const pwdOk = hasPwdInput && pwdLength >= 6;

      const btns = queryDeep('button, [role="button"], input[type="submit"]').filter(isVisible);
      const contBtn = btns.find((b) => {
        const lbl = (b.innerText || b.textContent || b.value || b.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl === "continue" || lbl === "next" || (b.getAttribute("type") || "").toLowerCase() === "submit";
      });
      let continueEnabled = false;
      if (contBtn) {
        const pe = window.getComputedStyle(contBtn).pointerEvents;
        continueEnabled =
          !contBtn.disabled &&
          contBtn.getAttribute("aria-disabled") !== "true" &&
          pe !== "none";
      }

      return {
        yearOk,
        detectedYear,
        hasPwdInput,
        pwdLength,
        pwdOk,
        hasContinueBtn: Boolean(contBtn),
        continueEnabled,
        allReady: yearOk && pwdOk && continueEnabled,
      };
    });

    const combined = {
      yearOk: false,
      detectedYear: null,
      hasPwdInput: false,
      pwdLength: 0,
      pwdOk: false,
      hasContinueBtn: false,
      continueEnabled: false,
      allReady: false,
    };
    if (Array.isArray(res)) {
      for (const r of res) {
        if (!r || !r.result) continue;
        const s = r.result;
        if (s.detectedYear !== null) combined.detectedYear = s.detectedYear;
        if (s.yearOk) combined.yearOk = true;
        if (s.hasPwdInput) {
          combined.hasPwdInput = true;
          combined.pwdLength = Math.max(combined.pwdLength, s.pwdLength || 0);
        }
        if (s.pwdOk) combined.pwdOk = true;
        if (s.hasContinueBtn) combined.hasContinueBtn = true;
        if (s.continueEnabled) combined.continueEnabled = true;
      }
      combined.allReady = combined.yearOk && combined.pwdOk && combined.continueEnabled;
    }
    return combined;
  } catch {
    return {
      yearOk: false,
      detectedYear: null,
      hasPwdInput: false,
      pwdLength: 0,
      pwdOk: false,
      hasContinueBtn: false,
      continueEnabled: false,
      allReady: false,
    };
  }
}

/**
 * Step 9: Zero Click Miss dispatcher.
 * Checks visibility, scrolls target into center view, verifies hit-test occlusion,
 * and dispatches full pointer + mouse + native click events.
 */
async function clickElement(tabId, selectorOrText, waitForEnabledMs = 3000) {
  const targets = Array.isArray(selectorOrText) ? selectorOrText : [selectorOrText];
  const enabledDeadline = Date.now() + waitForEnabledMs;
  let lastOutcome = null;
  let attemptIdx = 0;

  const clickRunner = (targetList) => {
    function findByText(root, tag, text) {
      return [...root.querySelectorAll(tag)].find((el) =>
        el.textContent.trim().includes(text)
      );
    }

    const queryDeep = (sel) => {
      const out = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        try {
          out.push(...Array.from(root.querySelectorAll(sel)));
        } catch {
          return;
        }
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) {
            visit(all[i].shadowRoot);
          }
        }
      };
      visit(document);
      return out;
    };

    const getEffectiveRect = (node) => {
      const rect = node.getBoundingClientRect();
      if (rect && rect.width >= 2 && rect.height >= 2) return rect;
      const style = window.getComputedStyle(node);
      if (style.display === "contents" && node.children) {
        for (const child of Array.from(node.children)) {
          const cRect = getEffectiveRect(child);
          if (cRect && cRect.width >= 2 && cRect.height >= 2) return cRect;
        }
      }
      return rect;
    };

    const isVisible = (node) => {
      if (!node) return false;
      if (node.id === "meta-ai-auto-task-overlay-host") return false;
      if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
      if (node.closest && node.closest('[aria-hidden="true"], [inert]')) return false;
      const selfStyle = window.getComputedStyle(node);
      if (selfStyle.display !== "contents" && typeof node.checkVisibility === "function") {
        try {
          if (!node.checkVisibility({ checkVisibilityCSS: true })) {
            return false;
          }
        } catch {}
      }
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const style = window.getComputedStyle(cur);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.opacity === "0"
        ) {
          return false;
        }
        if (
          cur !== node &&
          (style.overflow === "hidden" ||
            style.overflow === "clip" ||
            style.overflowX === "hidden" ||
            style.overflowY === "hidden")
        ) {
          const pr = cur.getBoundingClientRect();
          if (pr && (pr.width < 2 || pr.height < 2)) {
            return false;
          }
        }
        cur = cur.parentElement;
      }
      const rect = getEffectiveRect(node);
      if (!rect || rect.width < 2 || rect.height < 2) return false;
      const vw = window.innerWidth || 1280;
      if (rect.right <= 2 || rect.left >= vw - 2) return false;
      return true;
    };

    const isEnabled = (node) =>
      !node.disabled &&
      node.getAttribute("aria-disabled") !== "true" &&
      window.getComputedStyle(node).pointerEvents !== "none";

    const isInViewport = (node) => {
      const rect = getEffectiveRect(node);
      return (
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < (window.innerHeight || 9999) &&
        rect.left < (window.innerWidth || 9999)
      );
    };

    const isUnoccluded = (node) => {
      if (typeof document.elementFromPoint !== "function") return true;
      const rect = getEffectiveRect(node);
      const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), (window.innerWidth || 1280) - 1);
      const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), (window.innerHeight || 800) - 1);
      const overlayHost = document.getElementById("meta-ai-auto-task-overlay-host");
      const prevDisplay = overlayHost ? overlayHost.style.display : "";
      try {
        if (overlayHost) overlayHost.style.display = "none";
        const hit = document.elementFromPoint(cx, cy);
        if (!hit) return true;
        return hit === node || node.contains(hit) || hit.contains(node);
      } finally {
        if (overlayHost) overlayHost.style.display = prevDisplay;
      }
    };

    const getLabel = (node) =>
      (
        node.innerText ||
        node.textContent ||
        node.value ||
        node.getAttribute("aria-label") ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

    const pickBest = (candidates, exactTextNeedle = null) => {
      if (!candidates || candidates.length === 0) return null;
      const scored = candidates.map((node) => {
        let score = 0;
        if (exactTextNeedle && getLabel(node) === exactTextNeedle) score += 100;
        if (isInViewport(node)) score += 50;
        if (isUnoccluded(node)) score += 40;
        const tag = (node.tagName || "").toUpperCase();
        if (
          tag === "BUTTON" ||
          tag === "A" ||
          node.getAttribute("role") === "button" ||
          node.getAttribute("role") === "link"
        ) {
          score += 20;
        }
        return { node, score };
      });
      scored.sort((a, b) => b.score - a.score);
      return scored[0].node;
    };

    const interactiveTagQuery =
      'a, button, [role="button"], [role="link"], [role="radio"], [role="option"], [role="menuitem"], [aria-haspopup], input[type="button"], input[type="submit"], [tabindex="0"]';

    const closestClickable = (node) => {
      if (!node) return node;
      const direct = node.closest && node.closest(interactiveTagQuery);
      if (direct) return direct;
      let cur = node;
      for (let depth = 0; depth < 4 && cur && cur.nodeType === 1; depth++) {
        try {
          if (window.getComputedStyle(cur).cursor === "pointer") {
            return cur;
          }
        } catch {}
        cur = cur.parentElement;
      }
      return node;
    };

    let el = null;

    for (const target of targetList) {
      if (!target) continue;

      try {
        const matchedBySelector = queryDeep(target).filter(
          (node) => isVisible(node) && isEnabled(node)
        );
        const bestSel = pickBest(matchedBySelector, null);
        if (bestSel) {
          el = bestSel;
          break;
        }
      } catch {}

      const rawText = String(target).trim();
      const needle = rawText.replace(/\s+/g, " ").toLowerCase();
      if (!needle) continue;

      const interactiveCandidates = queryDeep(interactiveTagQuery).filter(
        (node) => isVisible(node) && isEnabled(node)
      );

      const exactInteractive = interactiveCandidates.filter(
        (node) => getLabel(node) === needle
      );
      if (exactInteractive.length > 0) {
        el = pickBest(exactInteractive, needle);
        break;
      }

      const partialInteractive = interactiveCandidates.filter((node) =>
        getLabel(node).includes(needle)
      );
      if (partialInteractive.length > 0) {
        el = pickBest(partialInteractive, needle);
        break;
      }

      const helperHit = findByText(document, interactiveTagQuery, rawText);
      if (helperHit && isVisible(helperHit) && isEnabled(helperHit)) {
        el = helperHit;
        break;
      }

      const fallbackTagQuery = "span, div, label, p";
      const fallbackCandidates = queryDeep(fallbackTagQuery).filter((node) => {
        if (!isVisible(node)) return false;
        const parentBtn = node.closest && node.closest(interactiveTagQuery);
        return !parentBtn || isEnabled(parentBtn);
      });

      const exactFallback = fallbackCandidates.filter((node) => getLabel(node) === needle);
      const partialFallback = fallbackCandidates.filter((node) =>
        getLabel(node).includes(needle)
      );
      const pool = exactFallback.length > 0 ? exactFallback : partialFallback;
      const bestMatch = pool.length > 0 ? pool[pool.length - 1] : null;

      if (bestMatch) {
        el = closestClickable(bestMatch);
        break;
      }
    }

    if (!el) {
      return {
        ok: false,
        error: `Visible clickable element not found: ${targetList.join(" | ")}`,
      };
    }

    const clickable = closestClickable(el);
    const anchorEl =
      clickable.tagName === "A" ? clickable : clickable.closest && clickable.closest("a");
    if (anchorEl && anchorEl.getAttribute("target") === "_blank") {
      try {
        anchorEl.setAttribute("target", "_self");
      } catch {}
    }

    if (typeof clickable.scrollIntoView === "function") {
      clickable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (!isVisible(clickable) || !isEnabled(clickable)) {
      return {
        ok: false,
        error: `Element not visible/enabled after scrollIntoView: ${targetList.join(" | ")}`,
      };
    }
    if (typeof clickable.focus === "function") {
      clickable.focus();
    }

    const rect = getEffectiveRect(clickable);
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    const overlayHost = document.getElementById("meta-ai-auto-task-overlay-host");
    const prevOverlayDisplay = overlayHost ? overlayHost.style.display : "";

    try {
      if (overlayHost) overlayHost.style.display = "none";

      let dispatchTarget = clickable;
      if (typeof document.elementFromPoint === "function") {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && (clickable.contains(hit) || hit === clickable)) {
          dispatchTarget = hit;
        }
      }

      const baseInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: cx,
        clientY: cy,
        button: 0,
        detail: 1,
        which: 1,
      };

      try {
        dispatchTarget.dispatchEvent(
          new PointerEvent("pointerover", {
            ...baseInit,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
      } catch {}
      dispatchTarget.dispatchEvent(new MouseEvent("mouseover", baseInit));

      try {
        dispatchTarget.dispatchEvent(
          new PointerEvent("pointerdown", {
            ...baseInit,
            buttons: 1,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
      } catch {}
      dispatchTarget.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));

      try {
        dispatchTarget.dispatchEvent(
          new PointerEvent("pointerup", {
            ...baseInit,
            buttons: 0,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
      } catch {}
      dispatchTarget.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));

      clickable.click();
    } finally {
      if (overlayHost) overlayHost.style.display = prevOverlayDisplay;
    }

    return {
      ok: true,
      tag: clickable.tagName,
      text: (clickable.innerText || clickable.textContent || "").trim().slice(0, 60),
      href:
        (anchorEl && (anchorEl.href || anchorEl.getAttribute("href"))) ||
        clickable.href ||
        clickable.getAttribute("href") ||
        "",
    };
  };

  const runClickInFrame = async (frameId) => {
    const frameTarget = buildFrameTarget(tabId, frameId);
    let results = null;
    try {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func: clickRunner,
          args: [targets],
        }),
        2000,
        null
      );
    } catch {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func: clickRunner,
          args: [targets],
        }),
        2000,
        null
      );
    }
    return (results && results[0] && results[0].result) || null;
  };

  const probeSubframes = async () => {
    try {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: clickRunner,
          args: [targets],
        }),
        900,
        []
      );
      if (Array.isArray(res)) {
        const hit = res.find((r) => r && r.result && r.result.ok);
        if (hit) return hit.result;
      }
    } catch {}
    return null;
  };

  while (true) {
    if (isRunAborted()) throw new Error("Aborted");
    try {
      const topOutcome = await runClickInFrame(0);
      if (topOutcome && topOutcome.ok) {
        return topOutcome;
      }
      lastOutcome = topOutcome;

      const subOutcome = await probeSubframes();
      if (subOutcome && subOutcome.ok) {
        return subOutcome;
      }
    } catch (err) {
      lastOutcome = { ok: false, error: err && err.message ? err.message : String(err) };
    }

    attemptIdx += 1;
    if (attemptIdx % 2 === 1) {
      await scrollSearchContainers(tabId, attemptIdx);
    }

    if (Date.now() >= enabledDeadline) {
      break;
    }
    if (!(await interruptibleDelay(25))) {
      throw new Error("Aborted");
    }
  }

  throw new Error(
    (lastOutcome && lastOutcome.error) || `Failed to click element: ${targets.join(" | ")}`
  );
}

async function fillInputNearLabel(tabId, labelText, fallbackSelector, value, options = {}) {
  const targetVal = String(value ?? "");
  const verifyDelayMs = Number.isFinite(options.verifyDelayMs) ? options.verifyDelayMs : 60;
  const maxFillAttempts = Number.isFinite(options.maxFillAttempts) ? options.maxFillAttempts : 4;
  const matchDigitsOnly = Boolean(options && options.matchDigitsOnly);
  const targetDigits = matchDigitsOnly ? targetVal.replace(/\D/g, "") : "";

  const attemptNearFill = async () => {
    const probeResults = await executeInAllFrames(
      tabId,
      (fallbackSel) => {
        const inputs = document.querySelectorAll(
          `${fallbackSel || "input"}, input:not([type="hidden"]):not([type="password"])`
        );
        return inputs.length > 0;
      },
      [fallbackSelector]
    );

    let targetFrameId = 0;
    if (Array.isArray(probeResults)) {
      const found = probeResults.find((r) => r && r.result === true);
      if (found && typeof found.frameId === "number") {
        targetFrameId = found.frameId;
      }
    }

    const nearRunner = (labelNeedle, fallbackSel, val) => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            style.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const needle = String(labelNeedle || "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

      let targetInput = null;

      if (fallbackSel) {
        const explicitMatches = queryDeep(fallbackSel).filter(
          (inp) => isVisible(inp) && !inp.disabled && !inp.readOnly
        );
        if (explicitMatches.length > 0) {
          targetInput = explicitMatches[0];
        }
      }

      if (!targetInput && needle) {
        const textNodes = queryDeep("label, span, p, div, h1, h2, h3, h4").filter(
          (node) => {
            if (!isVisible(node)) return false;
            const text = (node.innerText || node.textContent || "")
              .replace(/\s+/g, " ")
              .trim()
              .toLowerCase();
            return text.includes(needle);
          }
        );

        for (const labelEl of textNodes) {
          if (labelEl.tagName === "LABEL" && labelEl.htmlFor) {
            const byFor = document.getElementById(labelEl.htmlFor);
            if (byFor && isVisible(byFor) && !byFor.disabled) {
              targetInput = byFor;
              break;
            }
          }

          const innerInput = labelEl.querySelector(
            'input:not([type="hidden"]):not([type="password"])'
          );
          if (innerInput && isVisible(innerInput) && !innerInput.disabled) {
            targetInput = innerInput;
            break;
          }

          const parentInput = labelEl.parentElement?.querySelector(
            'input:not([type="hidden"]):not([type="password"])'
          );
          if (parentInput && isVisible(parentInput) && !parentInput.disabled) {
            targetInput = parentInput;
            break;
          }

          const allInputs = queryDeep(
            'input:not([type="hidden"]):not([type="password"])'
          ).filter((inp) => isVisible(inp) && !inp.disabled);
          const labelRect = labelEl.getBoundingClientRect();
          const belowInput = allInputs.find(
            (inp) => inp.getBoundingClientRect().top >= labelRect.top - 4
          );
          if (belowInput) {
            targetInput = belowInput;
            break;
          }
        }
      }

      if (!targetInput && fallbackSel) {
        const fallbackMatches = queryDeep(fallbackSel);
        targetInput =
          fallbackMatches.find((inp) => isVisible(inp) && !inp.disabled) ||
          fallbackMatches[0] ||
          null;
      }

      if (!targetInput) {
        return { ok: false, error: `Input near "${labelNeedle}" not found` };
      }

      if (typeof targetInput.scrollIntoView === "function") {
        targetInput.scrollIntoView({ block: "center", behavior: "instant" });
      }
      targetInput.focus();
      if (typeof targetInput.click === "function") {
        try {
          targetInput.click();
        } catch {}
      }
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      )?.set;

      const resetTracker = (node) => {
        try {
          if (node._valueTracker && typeof node._valueTracker.setValue === "function") {
            node._valueTracker.setValue("__reset__");
          }
        } catch {}
      };

      if (targetInput.value) {
        resetTracker(targetInput);
        if (setter) {
          setter.call(targetInput, "");
        } else {
          targetInput.value = "";
        }
        targetInput.dispatchEvent(new Event("input", { bubbles: true }));
      }

      resetTracker(targetInput);
      if (setter) {
        setter.call(targetInput, val);
      } else {
        targetInput.value = val;
      }

      try {
        if (typeof InputEvent === "function") {
          targetInput.dispatchEvent(
            new InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: "insertText",
              data: val,
            })
          );
          targetInput.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: "insertText",
              data: val,
            })
          );
        } else {
          targetInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch {
        targetInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      targetInput.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: targetInput.value };
    };

    let results = null;
    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    try {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func: nearRunner,
          args: [labelText, fallbackSelector, targetVal],
        }),
        3000,
        null
      );
    } catch {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func: nearRunner,
          args: [labelText, fallbackSelector, targetVal],
        }),
        3000,
        null
      );
    }

    const outcome = results && results[0] && results[0].result;
    if (!outcome || !outcome.ok) {
      throw new Error(
        (outcome && outcome.error) || `Failed to fill input near "${labelText}"`
      );
    }
    return outcome;
  };

  const checkSelector =
    fallbackSelector || 'input:not([type="hidden"]):not([type="password"])';
  let lastError = null;

  for (let attempt = 0; attempt < maxFillAttempts; attempt++) {
    if (isRunAborted()) throw new Error("Aborted");
    try {
      await attemptNearFill();
      if (verifyDelayMs > 0) {
        await interruptibleDelay(verifyDelayMs);
      }
      const values = await readInputValues(tabId, checkSelector);
      const anyValues =
        values.length > 0
          ? values
          : await readInputValues(tabId, 'input:not([type="hidden"]):not([type="password"])');
      if (
        anyValues.some((v) => v.trim() === targetVal.trim()) ||
        (matchDigitsOnly &&
          targetDigits.length >= 6 &&
          anyValues.some((v) => {
            const digits = String(v).replace(/\D/g, "");
            return digits === targetDigits || digits.endsWith(targetDigits);
          }))
      ) {
        return true;
      }
      lastError = new Error(
        `Input near "${labelText}" was cleared after settle (got: ${JSON.stringify(anyValues)})`
      );
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxFillAttempts - 1) {
      await interruptibleDelay(70);
    }
  }

  throw lastError || new Error(`Failed to verify input near "${labelText}"`);
}

async function focusAndFillContactEmailInput(tabId, email, labelHints = []) {
  const hints = Array.isArray(labelHints) && labelHints.length > 0
    ? labelHints
    : ["Mobile number or email", "Mobile number or email address", "email"];

  const probe = await executeInAllFrames(
    tabId,
    (hintList) => {
      const queryDeep = (s) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(s)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };
      const inputs = queryDeep(
        'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]), textarea, [role="textbox"], [contenteditable="true"]'
      );
      if (inputs.length > 0) return 2;
      const bodyLower = ((document.body && document.body.innerText) || "").toLowerCase();
      if (hintList.some((h) => bodyLower.includes(String(h || "").toLowerCase()))) return 1;
      return 0;
    },
    [hints]
  );

  let targetFrameId = 0;
  if (Array.isArray(probe)) {
    const best =
      probe.find((r) => r && r.result === 2) ||
      probe.find((r) => r && r.result === 1);
    if (best && typeof best.frameId === "number") {
      targetFrameId = best.frameId;
    }
  }

  const runner = (targetEmail, hintList) => {
    const queryDeep = (s) => {
      const out = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        try {
          out.push(...Array.from(root.querySelectorAll(s)));
        } catch {
          return;
        }
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
        }
      };
      visit(document);
      return out;
    };

    const isContainerDisplayed = (node) => {
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const st = window.getComputedStyle(cur);
        if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    };

    const hasBoxArea = (node) => {
      let cur = node;
      for (let i = 0; i < 4 && cur; i++) {
        const r = cur.getBoundingClientRect();
        if (r && r.width >= 20 && r.height >= 16) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const loweredHints = hintList.map((h) => String(h || "").toLowerCase()).filter(Boolean);
    const labelCandidates = queryDeep("label, span, p, div").filter((el) => {
      if (!isContainerDisplayed(el) || !hasBoxArea(el)) return false;
      const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      return t.length > 0 && t.length <= 80 && loweredHints.some((h) => t.includes(h));
    });

    for (const lbl of labelCandidates) {
      const r = lbl.getBoundingClientRect();
      if (r && r.width >= 20 && r.height >= 12) {
        try {
          lbl.scrollIntoView({ block: "center", behavior: "instant" });
          lbl.click();
        } catch {}
        break;
      }
    }

    const candidates = queryDeep(
      'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]), textarea, [role="textbox"], [contenteditable="true"]'
    ).filter((n) => !n.disabled && !n.readOnly && isContainerDisplayed(n) && hasBoxArea(n));

    const scoreCandidate = (n) => {
      let s = 0;
      const attrs = [
        n.getAttribute("placeholder"),
        n.getAttribute("aria-label"),
        n.getAttribute("name"),
        n.getAttribute("id"),
        n.getAttribute("autocomplete"),
        n.getAttribute("inputmode"),
        n.getAttribute("type"),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (attrs.includes("mobile number or email")) s += 100;
      if (attrs.includes("email")) s += 60;
      if (attrs.includes("mobile") || attrs.includes("contact")) s += 40;
      if (attrs.includes("code") || attrs.includes("otp")) s -= 200;
      const st = window.getComputedStyle(n);
      if (st.opacity !== "0") s += 15;
      const r = n.getBoundingClientRect();
      if (r.width >= 100 && r.height >= 24) s += 20;
      if (n.closest && n.closest("form")) s += 25;
      return s;
    };

    candidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));

    let el = candidates[0] || null;
    if (!el && document.activeElement && /^(INPUT|TEXTAREA)$/i.test(document.activeElement.tagName)) {
      el = document.activeElement;
    }
    if (!el) {
      return { ok: false, error: "No contact email input found in DOM" };
    }

    try {
      el.scrollIntoView({ block: "center", behavior: "instant" });
    } catch {}
    try {
      el.click();
    } catch {}
    el.focus();

    if (el.isContentEditable) {
      el.textContent = targetEmail;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: el.textContent || "" };
    }

    const proto =
      el instanceof window.HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

    const resetTracker = (node) => {
      try {
        if (node._valueTracker && typeof node._valueTracker.setValue === "function") {
          node._valueTracker.setValue("__reset__");
        }
      } catch {}
    };

    if (el.value) {
      resetTracker(el);
      if (setter) setter.call(el, "");
      else el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }

    let execDone = false;
    if (typeof document.execCommand === "function") {
      try {
        el.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, targetEmail);
        execDone = String(el.value || "").trim() === String(targetEmail).trim();
      } catch {}
    }

    if (!execDone) {
      resetTracker(el);
      if (setter) setter.call(el, targetEmail);
      else el.value = targetEmail;
      try {
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType: "insertText",
            data: targetEmail,
          })
        );
      } catch {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));

    return { ok: true, value: String(el.value || "") };
  };

  const frameTarget = buildFrameTarget(tabId, targetFrameId);
  let results = null;
  try {
    results = await withTimeout(
      chrome.scripting.executeScript({
        target: frameTarget,
        world: "MAIN",
        func: runner,
        args: [email, hints],
      }),
      3000,
      null
    );
  } catch {
    results = await withTimeout(
      chrome.scripting.executeScript({
        target: frameTarget,
        func: runner,
        args: [email, hints],
      }),
      3000,
      null
    );
  }

  const outcome = results && results[0] && results[0].result;
  if (!outcome || !outcome.ok) {
    throw new Error((outcome && outcome.error) || "Resilient contact email fill failed");
  }
  return outcome.value;
}

async function fillOtpCode(tabId, code, options = {}) {
  const cleanCode = String(code || "").trim();
  const verifyDelayMs = Number.isFinite(options.verifyDelayMs) ? options.verifyDelayMs : 55;
  const maxFillAttempts = Number.isFinite(options.maxFillAttempts) ? options.maxFillAttempts : 3;

  const attemptOtpFill = async () => {
    const probeResults = await executeInAllFrames(tabId, () => {
      const inputs = document.querySelectorAll(
        'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"])'
      );
      return inputs.length > 0;
    });

    let targetFrameId = 0;
    if (Array.isArray(probeResults)) {
      const found = probeResults.find((r) => r && r.result === true);
      if (found && typeof found.frameId === "number") {
        targetFrameId = found.frameId;
      }
    }

    const otpRunner = (otp) => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            style.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const setVal = (el, val) => {
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center", behavior: "instant" });
        }
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value"
        )?.set;
        const resetTracker = (node) => {
          try {
            if (node._valueTracker && typeof node._valueTracker.setValue === "function") {
              node._valueTracker.setValue("__reset__");
            }
          } catch {}
        };
        resetTracker(el);
        if (setter) {
          setter.call(el, "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          resetTracker(el);
          setter.call(el, val);
        } else {
          el.value = val;
        }
        try {
          if (typeof InputEvent === "function") {
            el.dispatchEvent(
              new InputEvent("input", {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: "insertText",
                data: val,
              })
            );
          } else {
            el.dispatchEvent(new Event("input", { bubbles: true }));
          }
        } catch {
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        el.dispatchEvent(new Event("change", { bubbles: true }));
        try {
          el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: val.slice(-1) || "0" }));
        } catch {}
      };

      const allInputs = queryDeep(
        'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"])'
      ).filter((el) => isVisible(el) && !el.disabled && !el.readOnly);

      const singleCharInputs = allInputs.filter(
        (el) => el.maxLength === 1 || el.getAttribute("maxlength") === "1"
      );

      if (singleCharInputs.length >= otp.length) {
        for (let i = 0; i < singleCharInputs.length; i++) {
          setVal(singleCharInputs[i], "");
        }
        for (let i = 0; i < otp.length; i++) {
          setVal(singleCharInputs[i], otp[i]);
        }
        return { ok: true, mode: "multi" };
      }

      if (allInputs.length >= otp.length && allInputs.length <= 8) {
        for (let i = 0; i < otp.length; i++) {
          setVal(allInputs[i], otp[i]);
        }
        return { ok: true, mode: "multi-fallback" };
      }

      const singleInput =
        allInputs.find((el) => {
          const meta = [
            el.name,
            el.id,
            el.placeholder,
            el.getAttribute("aria-label"),
            el.getAttribute("autocomplete"),
            el.getAttribute("inputmode"),
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return (
            meta.includes("code") ||
            meta.includes("otp") ||
            meta.includes("one-time-code") ||
            meta.includes("numeric")
          );
        }) || allInputs[0];

      if (!singleInput) {
        return { ok: false, error: "Verification code input field not found" };
      }

      setVal(singleInput, otp);
      return { ok: true, mode: "single" };
    };

    let results = null;
    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    try {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func: otpRunner,
          args: [cleanCode],
        }),
        3000,
        null
      );
    } catch {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func: otpRunner,
          args: [cleanCode],
        }),
        3000,
        null
      );
    }

    const outcome = results && results[0] && results[0].result;
    if (!outcome || !outcome.ok) {
      throw new Error((outcome && outcome.error) || "Failed to fill OTP code");
    }
    return outcome;
  };

  const inspectOtpAfterFill = async () => {
    try {
      const res = await executeInAllFrames(tabId, () => {
        const queryDeep = (sel) => {
          const out = [];
          const visit = (root) => {
            if (!root || typeof root.querySelectorAll !== "function") return;
            try {
              out.push(...Array.from(root.querySelectorAll(sel)));
            } catch {
              return;
            }
            const all = root.querySelectorAll("*");
            for (let i = 0; i < all.length; i++) {
              if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
            }
          };
          visit(document);
          return out;
        };
        const isVisible = (node) => {
          if (!node) return false;
          if (node.closest && node.closest('[aria-hidden="true"]')) return false;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const style = window.getComputedStyle(cur);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              style.visibility === "collapse" ||
              style.opacity === "0"
            ) {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const inputs = queryDeep(
          'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"])'
        ).filter(isVisible);

        const allValues = inputs.map((n) => String(n.value ?? ""));
        const enabledInputs = inputs.filter((n) => !n.disabled && !n.readOnly);
        const disabledCount = inputs.filter((n) => n.disabled).length;
        const hasLoading =
          disabledCount > 0 ||
          document.readyState !== "complete" ||
          queryDeep('[role="progressbar"], [aria-busy="true"], [data-visualcompletion="loading-state"]').some(
            isVisible
          );
        const bodyText = ((document.body && document.body.innerText) || "").toLowerCase();
        const url = window.location.href || "";
        const transitioned =
          url.includes("/access") ||
          bodyText.includes("join the waiting list") ||
          bodyText.includes("join the waitlist") ||
          bodyText.includes("join waitlist") ||
          bodyText.includes("human verification") ||
          bodyText.includes("upload a selfie") ||
          bodyText.includes("two-factor authentication has been set up") ||
          bodyText.includes("isn't available in your country");

        return {
          allValues,
          enabledCount: enabledInputs.length,
          totalCount: inputs.length,
          hasLoading,
          transitioned,
        };
      });

      const merged = {
        allValues: [],
        enabledCount: 0,
        totalCount: 0,
        hasLoading: false,
        transitioned: false,
      };
      if (Array.isArray(res)) {
        for (const r of res) {
          if (!r || !r.result) continue;
          merged.allValues.push(...(r.result.allValues || []));
          merged.enabledCount += r.result.enabledCount || 0;
          merged.totalCount += r.result.totalCount || 0;
          if (r.result.hasLoading) merged.hasLoading = true;
          if (r.result.transitioned) merged.transitioned = true;
        }
      }
      return merged;
    } catch {
      return {
        allValues: [],
        enabledCount: 0,
        totalCount: 0,
        hasLoading: true,
        transitioned: false,
      };
    }
  };

  let lastError = null;
  for (let attempt = 0; attempt < maxFillAttempts; attempt++) {
    if (isRunAborted()) throw new Error("Aborted");
    try {
      await attemptOtpFill();
      if (verifyDelayMs > 0) {
        await interruptibleDelay(verifyDelayMs);
      }
      const state = await inspectOtpAfterFill();
      const joined = state.allValues.join("");
      if (state.allValues.some((v) => v.trim() === cleanCode) || joined.includes(cleanCode)) {
        return true;
      }
      if (state.transitioned || state.hasLoading || state.enabledCount === 0) {
        return true;
      }
      lastError = new Error(
        `OTP code did not stick after settle (got: ${JSON.stringify(state.allValues)})`
      );
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxFillAttempts - 1) {
      await interruptibleDelay(50);
    }
  }

  throw lastError || new Error("Failed to verify OTP code input");
}

async function fillDetailsNameAndReadUsername(tabId, nameValue, options = {}) {
  const targetName = String(nameValue ?? "").trim();
  const verifyDelayMs = Number.isFinite(options.verifyDelayMs) ? options.verifyDelayMs : 180;
  const maxFillAttempts = Number.isFinite(options.maxFillAttempts) ? options.maxFillAttempts : 3;

  const attemptFillOnce = async () => {
    const probeResults = await executeInAllFrames(tabId, () => {
      const inputs = document.querySelectorAll(
        'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"])'
      );
      return inputs.length > 0;
    });

    let targetFrameId = 0;
    if (Array.isArray(probeResults)) {
      const found =
        probeResults.find((r) => r && r.result === true && r.frameId === 0) ||
        probeResults.find((r) => r && r.result === true);
      if (found && typeof found.frameId === "number") {
        targetFrameId = found.frameId;
      }
    }

    const runner = (val) => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            style.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const getMeta = (inp) => {
        const parts = [
          inp.name,
          inp.id,
          inp.placeholder,
          inp.getAttribute("aria-label"),
          inp.getAttribute("autocomplete"),
        ];
        if (inp.labels && inp.labels.length > 0) {
          for (const lbl of Array.from(inp.labels)) {
            parts.push(lbl.innerText || lbl.textContent || "");
          }
        }
        let box = inp.parentElement;
        for (let depth = 0; depth < 3 && box; depth++) {
          const txt = (box.innerText || box.textContent || "").trim();
          if (txt && txt.length < 80) {
            parts.push(txt);
            break;
          }
          box = box.parentElement;
        }
        return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").toLowerCase();
      };

      const visibleInputs = queryDeep(
        'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"])'
      ).filter(isVisible);

      visibleInputs.sort(
        (a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top
      );

      let usernameInput =
        visibleInputs.find((inp) => getMeta(inp).includes("username")) || null;

      if (!usernameInput && visibleInputs.length >= 2 && (visibleInputs[0].value || "").trim()) {
        usernameInput = visibleInputs[0];
      }

      const detectedUsername = usernameInput ? String(usernameInput.value || "").trim() : "";

      let nameInput =
        visibleInputs.find((inp) => {
          if (inp === usernameInput || inp.disabled || inp.readOnly) return false;
          const m = getMeta(inp);
          return (
            m.includes("name (optional)") ||
            m.includes("full name") ||
            inp.getAttribute("autocomplete") === "name" ||
            (m.includes("name") && !m.includes("username"))
          );
        }) || null;

      if (!nameInput && usernameInput) {
        const uTop = usernameInput.getBoundingClientRect().top;
        nameInput =
          visibleInputs.find(
            (inp) =>
              inp !== usernameInput &&
              !inp.disabled &&
              !inp.readOnly &&
              inp.getBoundingClientRect().top >= uTop - 4
          ) || null;
      }

      if (!nameInput && !usernameInput && visibleInputs.length > 0) {
        nameInput =
          visibleInputs.find(
            (inp) => !inp.disabled && !inp.readOnly && !(inp.value || "").trim()
          ) || null;
      }

      if (!nameInput) {
        return {
          ok: true,
          hasNameField: false,
          username: detectedUsername,
          filledName: "",
        };
      }

      if (typeof nameInput.scrollIntoView === "function") {
        nameInput.scrollIntoView({ block: "center", behavior: "instant" });
      }
      nameInput.focus();
      if (typeof nameInput.click === "function") {
        try {
          nameInput.click();
        } catch {}
      }

      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      )?.set;
      const resetTracker = (node) => {
        try {
          if (node._valueTracker && typeof node._valueTracker.setValue === "function") {
            node._valueTracker.setValue("__reset__");
          }
        } catch {}
      };

      if (nameInput.value) {
        resetTracker(nameInput);
        if (setter) setter.call(nameInput, "");
        else nameInput.value = "";
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      }

      resetTracker(nameInput);
      if (setter) setter.call(nameInput, val);
      else nameInput.value = val;

      try {
        if (typeof InputEvent === "function") {
          nameInput.dispatchEvent(
            new InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: "insertText",
              data: val,
            })
          );
          nameInput.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: "insertText",
              data: val,
            })
          );
        } else {
          nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch {
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      nameInput.dispatchEvent(new Event("change", { bubbles: true }));

      return {
        ok: true,
        hasNameField: true,
        username: detectedUsername,
        filledName: String(nameInput.value || ""),
      };
    };

    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    let results = null;
    try {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func: runner,
          args: [targetName],
        }),
        3000,
        null
      );
    } catch {
      results = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func: runner,
          args: [targetName],
        }),
        3000,
        null
      );
    }

    const outcome = results && results[0] && results[0].result;
    if (!outcome || !outcome.ok) {
      throw new Error((outcome && outcome.error) || "Failed on Meta details screen");
    }
    return outcome;
  };

  let lastOutcome = null;
  for (let attempt = 0; attempt < maxFillAttempts; attempt++) {
    if (isRunAborted()) throw new Error("Aborted");
    lastOutcome = await attemptFillOnce();
    if (!lastOutcome.hasNameField) {
      return {
        username: lastOutcome.username || "",
        name: "",
        hasNameField: false,
      };
    }

    if (verifyDelayMs > 0) {
      await interruptibleDelay(verifyDelayMs);
    }

    const values = await readInputValues(
      tabId,
      'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"])'
    );
    if (values.some((v) => v.trim() === targetName)) {
      return {
        username: lastOutcome.username || "",
        name: targetName,
        hasNameField: true,
      };
    }

    if (attempt < maxFillAttempts - 1) {
      await interruptibleDelay(70);
    }
  }

  throw new Error(`Name field did not retain "${targetName}" after settle`);
}

function isMetaQuestUrl(url) {
  const urlLower = String(url || "").toLowerCase();
  if (!urlLower) return false;
  if (
    urlLower.includes("auth.meta.com/language") ||
    urlLower.includes("auth.meta.com/settings") ||
    urlLower.includes("auth.meta.com/profile") ||
    urlLower.includes("meta.com/quest") ||
    urlLower.includes("horizon.meta.com") ||
    urlLower.includes("store.meta.com")
  ) {
    return true;
  }
  if (
    /^https?:\/\/(www\.)?meta\.com(\/|$)/i.test(urlLower) &&
    !urlLower.includes("accountscenter.meta.com") &&
    !urlLower.includes("auth.meta.com")
  ) {
    return true;
  }
  return false;
}

async function getMuseVerificationState(tabId) {
  const defaultState = {
    url: "",
    onWelcomeMuse: false,
    onEnterPasswordInstead: false,
    onPasswordLogin: false,
    onMetaQuest: false,
    onWaitlist: false,
    onHumanVerification: false,
    onHumanCheckpoint: false,
    onSelfieUpload: false,
    hasCaptchaActive: false,
    hasBrokenOrEmptyEmbed: false,
    hasError: false,
    onLoginFailure: false,
    errorText: "",
    hasResendBtn: false,
    isLoading: true,
    hasEnabledOtpInputs: false,
    otpValues: [],
    hasEnabledSubmitBtn: false,
    hasConfirmBtn: false,
    hasEnabledContinueBtn: false,
    hasDisabledContinueBtn: false,
    hasLogoutOption: false,
  };

  try {
    const tabUrl = await getTabUrl(tabId);
    const res = await executeInAllFrames(tabId, () => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            style.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const url = window.location.href || "";
      const urlLower = url.toLowerCase();
      const rawText = (document.body && document.body.innerText) || "";
      const bodyLower = rawText.replace(/\s+/g, " ").toLowerCase();

      const visibleEmailInputs = queryDeep(
        'input[type="email"], input[name="email"], input[aria-label*="mobile number or email" i], input[placeholder*="mobile number or email" i], input[aria-label*="email" i], input[placeholder*="email" i]'
      ).filter((i) => isVisible(i) && !i.disabled && !i.readOnly);

      const visiblePasswordInputs = queryDeep('input[type="password"]').filter(
        (i) => isVisible(i) && !i.disabled && !i.readOnly
      );
      const onPasswordLogin =
        visiblePasswordInputs.length > 0 &&
        (bodyLower.includes("enter your password") ||
          bodyLower.includes("to log in, enter the password") ||
          bodyLower.includes("forgotten password") ||
          (bodyLower.includes("log in") && bodyLower.includes("password")));

      const hasAnotherAccountOption =
        bodyLower.includes("use another account") ||
        bodyLower.includes("use another profile") ||
        bodyLower.includes("use a different account") ||
        bodyLower.includes("use a different profile");
      const hasExplicitSignUpWithMetaPrompt =
        bodyLower.includes("sign up with your meta account") ||
        bodyLower.includes("profile will have access to muse") ||
        bodyLower.includes("profiles will have access to muse");
      const hasAccountChooserHeading =
        bodyLower.includes("welcome to muse") ||
        bodyLower.includes("log in with your meta account") ||
        hasExplicitSignUpWithMetaPrompt ||
        bodyLower.includes("choose an account") ||
        bodyLower.includes("choose a profile");
      const hasMaskedOrSavedEmailCard =
        /[a-z0-9][*•]{2,}[a-z0-9._-]*@[a-z0-9*•.-]+\.[a-z*•]{2,}/i.test(rawText) ||
        (bodyLower.includes("sign up") && hasAnotherAccountOption) ||
        (bodyLower.includes("sign up") && hasExplicitSignUpWithMetaPrompt);
      const onWelcomeMuse =
        !urlLower.includes("accountscenter.meta.com") &&
        visibleEmailInputs.length === 0 &&
        visiblePasswordInputs.length === 0 &&
        (hasAnotherAccountOption ||
          hasExplicitSignUpWithMetaPrompt ||
          (hasAccountChooserHeading && hasMaskedOrSavedEmailCard));

      const waitlistPhrases = [
        "join the waiting list for muse",
        "join waiting list",
        "join the waitlist for muse",
        "join the waitlist",
        "join waitlist",
        "you're on the waiting list",
        "you've joined the waiting list",
        "isn't available in your country",
        "not available in your country or region",
      ];
      const onWaitlist =
        waitlistPhrases.some((p) => bodyLower.includes(p)) ||
        (urlLower.includes("muse.ai/access") &&
          !onWelcomeMuse &&
          !onPasswordLogin &&
          !bodyLower.includes("enter your code") &&
          !bodyLower.includes("confirmation code") &&
          !bodyLower.includes("selfie") &&
          !bodyLower.includes("human"));

      const selfiePhrases = [
        "upload a selfie",
        "take a selfie",
        "selfie upload",
        "video selfie",
        "upload a photo of yourself",
        "upload your photo",
        "upload photo",
        "take a photo",
        "verify your identity",
        "add a photo of yourself",
      ];
      const hasFileInput = queryDeep('input[type="file"]').length > 0;
      const onSelfieUpload =
        selfiePhrases.some((p) => bodyLower.includes(p)) ||
        (hasFileInput &&
          (bodyLower.includes("selfie") ||
            bodyLower.includes("photo") ||
            bodyLower.includes("confirm")));

      const captchaIframeNodes = queryDeep(
        'iframe[src*="captcha" i], iframe[src*="arkose" i], iframe[src*="turnstile" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], [title*="reCAPTCHA" i], [title*="captcha" i]'
      );
      const hasUsableCaptchaIframe = captchaIframeNodes.some((node) => {
        if (!isVisible(node)) return false;
        const r = node.getBoundingClientRect();
        return r.width >= 60 && r.height >= 40;
      });
      const captchaContainerNodes = queryDeep(
        '[id*="captcha" i], [class*="captcha" i], [data-testid*="captcha" i], [aria-label*="reCAPTCHA" i]'
      );
      const hasUsableCaptchaContainer = captchaContainerNodes.some((node) => {
        if (!isVisible(node)) return false;
        const r = node.getBoundingClientRect();
        const txt = (node.innerText || node.textContent || "").trim();
        if (txt.length >= 6) return true;
        if (r.width >= 90 && r.height >= 45) {
          const innerWidgets = node.querySelectorAll("iframe, canvas, img, svg, input[type='checkbox']");
          return Array.from(innerWidgets).some((w) => {
            if (!isVisible(w)) return false;
            const wr = w.getBoundingClientRect();
            return wr.width >= 30 && wr.height >= 30;
          });
        }
        return false;
      });
      const hasTinyBrokenCaptchaNode =
        !hasUsableCaptchaIframe &&
        !hasUsableCaptchaContainer &&
        [...captchaIframeNodes, ...captchaContainerNodes].some((node) => {
          if (!isVisible(node)) return false;
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });

      const hasCaptchaText =
        bodyLower.includes("i'm not a robot") ||
        bodyLower.includes("recaptcha") ||
        bodyLower.includes("solve the puzzle") ||
        bodyLower.includes("complete security check") ||
        bodyLower.includes("select all images");
      const hasCaptchaActive =
        !onSelfieUpload &&
        (hasUsableCaptchaIframe || hasUsableCaptchaContainer || hasCaptchaText);

      const humanPhrases = [
        "human verification",
        "confirm that you're human",
        "confirm that you are human",
        "confirm that you're human to use your account",
        "confirm you're human",
        "confirm you are human",
        "verify you are human",
        "verify you're human",
        "are you human",
        "complete security check",
        "solve the puzzle",
        "captcha",
        "recaptcha",
        "i'm not a robot",
        "we need to make sure you're a real person",
      ];
      const onHumanVerification =
        !onSelfieUpload &&
        (urlLower.includes("/checkpoints/") ||
          humanPhrases.some((p) => bodyLower.includes(p)) ||
          hasCaptchaActive);
      const onHumanCheckpoint = onHumanVerification && !hasCaptchaActive;

      const onLoginFailure =
        bodyLower.includes("login failure") ||
        bodyLower.includes("your email address or password is incorrect") ||
        bodyLower.includes("the email address or password you entered is incorrect") ||
        bodyLower.includes("incorrect email address or password");

      const errorPhrases = [
        "that code is incorrect or has expired",
        "code is incorrect or has expired",
        "is incorrect or has expired",
        "code is incorrect",
        "incorrect code",
        "invalid code",
        "wrong code",
        "code has expired",
        "code expired",
        "that code didn't work",
        "something went wrong",
      ];
      const matchedError =
        (onLoginFailure ? "Login failure: Your email address or password is incorrect." : "") ||
        errorPhrases.find((p) => bodyLower.includes(p)) ||
        "";

      const otpInputs = queryDeep(
        'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="file"])'
      ).filter(isVisible);
      const enabledOtpInputs = otpInputs.filter((n) => !n.disabled && !n.readOnly);
      const disabledOtpCount = otpInputs.filter((n) => n.disabled).length;
      const otpValues = otpInputs.map((n) => String(n.value ?? ""));

      const submitLabels = ["confirm", "verify", "continue", "next", "log in"];
      const interactiveBtns = queryDeep(
        'button, a, [role="button"], [role="link"], input[type="submit"]'
      ).filter(isVisible);
      const submitBtns = interactiveBtns.filter((node) => {
        const lbl = (
          node.innerText ||
          node.textContent ||
          node.value ||
          node.getAttribute("aria-label") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        const isSubmitType = (node.getAttribute("type") || "").toLowerCase() === "submit";
        return isSubmitType || submitLabels.some((s) => lbl === s || lbl.includes(s));
      });
      const isNodeEnabled = (btn) => {
        const st = window.getComputedStyle(btn);
        const op = parseFloat(st.opacity);
        return (
          !btn.disabled &&
          btn.getAttribute("aria-disabled") !== "true" &&
          st.pointerEvents !== "none" &&
          (Number.isNaN(op) || op >= 0.65)
        );
      };

      const passwordChoicePhrases = [
        "enter password instead",
        "use password instead",
        "log in with password",
        "use your password",
        "use password",
      ];
      const onEnterPasswordInstead =
        bodyLower.includes("enter password instead") ||
        bodyLower.includes("use password instead") ||
        bodyLower.includes("log in with password") ||
        interactiveBtns.some((node) => {
          if (!isNodeEnabled(node)) return false;
          const lbl = (node.innerText || node.textContent || node.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          return passwordChoicePhrases.some((p) => lbl === p || lbl.includes(p));
        });

      const isMetaQuestUrlLocal =
        urlLower.includes("auth.meta.com/language") ||
        urlLower.includes("auth.meta.com/settings") ||
        urlLower.includes("auth.meta.com/profile") ||
        urlLower.includes("meta.com/quest") ||
        urlLower.includes("horizon.meta.com") ||
        urlLower.includes("store.meta.com") ||
        (/^https?:\/\/(www\.)?meta\.com(\/|$)/i.test(urlLower) &&
          !urlLower.includes("accountscenter.meta.com") &&
          !urlLower.includes("auth.meta.com"));
      const isMetaQuestBody =
        bodyLower.includes("meta quest") ||
        bodyLower.includes("more meta quest") ||
        bodyLower.includes("meta horizon") ||
        (bodyLower.includes("all products") && bodyLower.includes("log out")) ||
        (urlLower.startsWith("https://auth.meta.com/") &&
          !urlLower.includes("/checkpoints/") &&
          bodyLower.includes("log out") &&
          bodyLower.includes("language"));
      const onMetaQuest =
        !onWaitlist &&
        !onSelfieUpload &&
        !onHumanVerification &&
        !onWelcomeMuse &&
        !onPasswordLogin &&
        !onEnterPasswordInstead &&
        visibleEmailInputs.length === 0 &&
        enabledOtpInputs.length === 0 &&
        (isMetaQuestUrlLocal || isMetaQuestBody);

      const hasEnabledSubmitBtn = submitBtns.some(isNodeEnabled);
      const hasConfirmBtn = interactiveBtns.some((node) => {
        if (!isNodeEnabled(node)) return false;
        const lbl = (node.innerText || node.textContent || node.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl === "confirm" || lbl.includes("confirm");
      });
      const hasEnabledContinueBtn = interactiveBtns.some((node) => {
        if (!isNodeEnabled(node)) return false;
        const lbl = (node.innerText || node.textContent || node.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl === "continue" || lbl.includes("continue");
      });
      const hasDisabledContinueBtn = interactiveBtns.some((node) => {
        if (isNodeEnabled(node)) return false;
        const lbl = (node.innerText || node.textContent || node.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl === "continue" || lbl.includes("continue") || lbl === "confirm";
      });
      const hasResendBtn = interactiveBtns.some((node) => {
        if (!isNodeEnabled(node)) return false;
        const lbl = (node.innerText || node.textContent || node.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl.includes("resend code") || lbl === "resend";
      });
      const hasLogoutOption = interactiveBtns.some((node) => {
        const lbl = (node.innerText || node.textContent || node.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl === "log out" || lbl === "logout" || lbl === "sign out";
      });
      const hasDisabledSubmitBtn = submitBtns.some((btn) => !isNodeEnabled(btn));

      const hasSpinner = queryDeep(
        '[role="progressbar"], [role="status"], [aria-busy="true"], [aria-label*="loading" i], [data-visualcompletion="loading-state"], .spinner, .loading'
      ).some(isVisible);
      const hasButtonSpinner = queryDeep('button, [role="button"]').some((btn) => {
        if (!isVisible(btn)) return false;
        const txt = (btn.innerText || btn.textContent || "").trim();
        const hasSvgOrAnim = Boolean(btn.querySelector("svg, [role='progressbar'], circle"));
        const disabledOrBusy =
          btn.disabled ||
          btn.getAttribute("aria-disabled") === "true" ||
          btn.getAttribute("aria-busy") === "true";
        return hasSvgOrAnim && !txt && disabledOrBusy;
      });

      const isLoading =
        document.readyState !== "complete" ||
        hasSpinner ||
        hasButtonSpinner ||
        disabledOtpCount > 0 ||
        (hasDisabledSubmitBtn && otpInputs.length > 0 && otpValues.every((v) => v.length > 0)) ||
        bodyLower.includes("verifying") ||
        bodyLower.includes("confirming") ||
        bodyLower.includes("uploading") ||
        bodyLower.includes("submitting") ||
        bodyLower.includes("please wait") ||
        (bodyLower.includes("loading") &&
          !onWaitlist &&
          !onSelfieUpload &&
          !onHumanVerification &&
          !onMetaQuest);

      const hasSmallEmptyEmbedBox =
        onHumanVerification &&
        !hasCaptchaActive &&
        (hasTinyBrokenCaptchaNode ||
          queryDeep("iframe, [role='presentation']").some((el) => {
            if (!isVisible(el)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (r.width <= 36 || r.height <= 36);
          }));

      const hasBrokenOrEmptyEmbed =
        onHumanVerification &&
        !hasCaptchaActive &&
        !hasConfirmBtn &&
        !hasEnabledContinueBtn &&
        (hasSmallEmptyEmbedBox || hasDisabledContinueBtn);

      return {
        url,
        onWelcomeMuse,
        onEnterPasswordInstead,
        onPasswordLogin,
        onMetaQuest,
        onWaitlist,
        onHumanVerification,
        onHumanCheckpoint,
        onSelfieUpload,
        hasCaptchaActive,
        hasBrokenOrEmptyEmbed,
        hasError: Boolean(matchedError),
        onLoginFailure,
        errorText: matchedError,
        hasResendBtn,
        isLoading,
        hasEnabledOtpInputs: enabledOtpInputs.length > 0,
        otpValues,
        hasEnabledSubmitBtn,
        hasConfirmBtn,
        hasEnabledContinueBtn,
        hasDisabledContinueBtn,
        hasLogoutOption,
      };
    });

    const out = { ...defaultState, url: tabUrl, isLoading: false };
    if (Array.isArray(res)) {
      for (const r of res) {
        if (!r || !r.result) continue;
        const s = r.result;
        if (s.url && !out.url) out.url = s.url;
        if (s.onWelcomeMuse) out.onWelcomeMuse = true;
        if (s.onEnterPasswordInstead) out.onEnterPasswordInstead = true;
        if (s.onPasswordLogin) out.onPasswordLogin = true;
        if (s.onMetaQuest) out.onMetaQuest = true;
        if (s.onWaitlist) out.onWaitlist = true;
        if (s.onHumanVerification) out.onHumanVerification = true;
        if (s.onHumanCheckpoint) out.onHumanCheckpoint = true;
        if (s.onSelfieUpload) out.onSelfieUpload = true;
        if (s.hasCaptchaActive) out.hasCaptchaActive = true;
        if (s.hasBrokenOrEmptyEmbed) out.hasBrokenOrEmptyEmbed = true;
        if (s.onLoginFailure) out.onLoginFailure = true;
        if (s.hasError) {
          out.hasError = true;
          out.errorText = s.errorText || out.errorText;
        }
        if (s.hasResendBtn) out.hasResendBtn = true;
        if (s.isLoading) out.isLoading = true;
        if (s.hasEnabledOtpInputs) out.hasEnabledOtpInputs = true;
        if (Array.isArray(s.otpValues) && s.otpValues.length > 0) {
          out.otpValues.push(...s.otpValues);
        }
        if (s.hasEnabledSubmitBtn) out.hasEnabledSubmitBtn = true;
        if (s.hasConfirmBtn) out.hasConfirmBtn = true;
        if (s.hasEnabledContinueBtn) out.hasEnabledContinueBtn = true;
        if (s.hasDisabledContinueBtn) out.hasDisabledContinueBtn = true;
        if (s.hasLogoutOption) out.hasLogoutOption = true;
      }
    }
    if (out.onLoginFailure) {
      out.hasError = true;
      out.onWaitlist = false;
      out.isLoading = false;
      if (!out.errorText) {
        out.errorText = "Login failure: Your email address or password is incorrect.";
      }
    }
    const tabLower = tabUrl.toLowerCase();
    if (
      tabLower.includes("muse.ai/access") &&
      !out.onLoginFailure &&
      !out.hasEnabledOtpInputs &&
      !out.onSelfieUpload &&
      !out.onHumanVerification &&
      !out.onWelcomeMuse &&
      !out.onPasswordLogin
    ) {
      out.onWaitlist = true;
    }
    if (
      isMetaQuestUrl(tabLower) &&
      !out.onWaitlist &&
      !out.onSelfieUpload &&
      !out.onHumanVerification &&
      !out.onWelcomeMuse &&
      !out.onPasswordLogin &&
      !out.onEnterPasswordInstead
    ) {
      out.onMetaQuest = true;
    }
    const hasHumanCheckpointAction =
      out.hasCaptchaActive || out.hasConfirmBtn || out.hasEnabledContinueBtn || out.hasDisabledContinueBtn;
    if (
      tabLower.includes("/checkpoints/") &&
      !out.onSelfieUpload &&
      !out.onWelcomeMuse &&
      !out.onPasswordLogin &&
      (!out.isLoading || hasHumanCheckpointAction)
    ) {
      out.onHumanVerification = true;
      if (!out.hasCaptchaActive) {
        out.onHumanCheckpoint = true;
      }
    }
    if (out.hasCaptchaActive) {
      out.onHumanCheckpoint = false;
      out.hasBrokenOrEmptyEmbed = false;
    }
    return out;
  } catch {
    return defaultState;
  }
}

async function getMuseEmailScreenState(tabId) {
  const defaultState = {
    url: "",
    isAymhComplete: false,
    hasVisibleEmailInput: false,
    emailValue: "",
    hasVisibleContinueBtn: false,
    hasEnabledContinueBtn: false,
    hasDisabledContinueBtn: false,
    isLoading: false,
  };
  if (!tabId) return defaultState;
  try {
    const tabUrl = await getTabUrl(tabId);
    const res = await executeInAllFrames(tabId, () => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (
            st.display === "none" ||
            st.visibility === "hidden" ||
            st.visibility === "collapse" ||
            st.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width >= 2 && rect.height >= 2;
      };

      const emailInputs = queryDeep(
        'input[aria-label*="mobile number or email" i], input[placeholder*="mobile number or email" i], input[type="email"], input[name="email"], input[autocomplete="email"], input[autocomplete="username"], input[aria-label*="email" i], input[placeholder*="email" i], input[type="text"]'
      ).filter((inp) => isVisible(inp) && !inp.disabled && !inp.readOnly);

      const continueBtns = queryDeep('button, [role="button"], input[type="submit"]').filter(
        (btn) => {
          if (!isVisible(btn)) return false;
          const lbl = (
            btn.innerText ||
            btn.textContent ||
            btn.value ||
            btn.getAttribute("aria-label") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          return (
            lbl === "continue" ||
            lbl === "next" ||
            (btn.getAttribute("type") || "").toLowerCase() === "submit"
          );
        }
      );

      const isEnabledBtn = (btn) => {
        const st = window.getComputedStyle(btn);
        const op = parseFloat(st.opacity);
        return (
          !btn.disabled &&
          btn.getAttribute("aria-disabled") !== "true" &&
          st.pointerEvents !== "none" &&
          (Number.isNaN(op) || op >= 0.65)
        );
      };

      return {
        url: window.location.href || "",
        hasVisibleEmailInput: emailInputs.length > 0,
        emailValue: emailInputs[0] ? String(emailInputs[0].value || "") : "",
        hasVisibleContinueBtn: continueBtns.length > 0,
        hasEnabledContinueBtn: continueBtns.some(isEnabledBtn),
        hasDisabledContinueBtn:
          continueBtns.length > 0 && !continueBtns.some(isEnabledBtn),
        isLoading: document.readyState !== "complete",
      };
    });

    const out = { ...defaultState, url: tabUrl, isAymhComplete: /aymh_complete=/i.test(tabUrl) };
    if (Array.isArray(res)) {
      for (const r of res) {
        if (!r || !r.result) continue;
        const s = r.result;
        if (s.url && !out.url) out.url = s.url;
        if (s.hasVisibleEmailInput) out.hasVisibleEmailInput = true;
        if (s.emailValue && !out.emailValue) out.emailValue = s.emailValue;
        if (s.hasVisibleContinueBtn) out.hasVisibleContinueBtn = true;
        if (s.hasEnabledContinueBtn) out.hasEnabledContinueBtn = true;
        if (s.hasDisabledContinueBtn) out.hasDisabledContinueBtn = true;
        if (s.isLoading) out.isLoading = true;
      }
    }
    if (out.hasEnabledContinueBtn) {
      out.hasDisabledContinueBtn = false;
    }
    out.isAymhComplete = /aymh_complete=/i.test(out.url || tabUrl);
    return out;
  } catch {
    return defaultState;
  }
}

/**
 * Clicks the top-right 3-line / 3-dot menu button on Meta checkpoint screens
 * and clicks "Log out" when the dropdown menu opens.
 */
async function clickCheckpointMenuAndLogout(tabId) {
  const logoutTargets = ["Log out", "Log Out", "Sign out", "Sign Out"];

  const openMenuAndClickLogout = async () => {
    const alreadyLogout = await waitForElement(tabId, logoutTargets, 250, { autoScroll: false });
    if (alreadyLogout) {
      await clickElement(tabId, [alreadyLogout, ...logoutTargets], 2000);
      return { ok: true, clickedLogout: true };
    }

    const menuClicked = await executeInAllFrames(tabId, () => {
      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
            return false;
          }
          cur = cur.parentElement;
        }
        const r = node.getBoundingClientRect();
        return r && r.width >= 16 && r.height >= 16;
      };

      const dispatchFullClick = (el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const init = {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: cx,
          clientY: cy,
          button: 0,
        };
        try {
          el.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1, pointerId: 1, isPrimary: true }));
        } catch {}
        el.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
        try {
          el.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, pointerId: 1, isPrimary: true }));
        } catch {}
        el.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
        el.click();
      };

      const vw = window.innerWidth || 390;
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"], a, [tabindex="0"], [aria-haspopup]')
      ).filter((el) => {
        if (!isVisible(el) || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        if (["continue", "confirm", "verify", "next", "back", "log out", "logout"].includes(txt)) {
          return false;
        }
        return true;
      });

      const scored = candidates
        .map((el) => {
          const r = el.getBoundingClientRect();
          const meta = [
            el.getAttribute("aria-label") || "",
            el.getAttribute("title") || "",
            el.getAttribute("data-testid") || "",
            el.innerText || el.textContent || "",
          ]
            .join(" ")
            .toLowerCase();

          let score = 0;
          if (/menu|more|options|settings|navigation|drawer/.test(meta)) score += 120;
          if (el.hasAttribute("aria-haspopup") || el.hasAttribute("aria-expanded")) score += 60;
          if (el.querySelector("svg")) score += 45;
          if (r.top >= 0 && r.top <= 170 && r.right >= vw * 0.6 && r.width <= 96 && r.height <= 96) {
            score += 90;
          }
          if (r.width <= 64 && r.height <= 64 && !(el.innerText || "").trim()) {
            score += 35;
          }
          return { el, score, right: r.right, top: r.top };
        })
        .filter((item) => item.score >= 80)
        .sort((a, b) => b.score - a.score || b.right - a.right || a.top - b.top);

      if (scored.length === 0) return false;
      dispatchFullClick(scored[0].el);
      return true;
    });

    const opened = Array.isArray(menuClicked) && menuClicked.some((r) => r && r.result === true);
    if (!opened) {
      return { ok: false, error: "Checkpoint menu icon not found" };
    }

    await interruptibleDelay(280);
    const logoutHit = await waitForElement(tabId, logoutTargets, 3500, { autoScroll: false });
    if (!logoutHit) {
      return { ok: false, error: '"Log out" menu option did not appear after clicking menu' };
    }

    await clickElement(tabId, [logoutHit, ...logoutTargets], 2500);
    return { ok: true, clickedLogout: true };
  };

  let lastOutcome = { ok: false, error: "Menu logout failed" };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (isRunAborted()) throw new Error("Aborted");
    lastOutcome = await openMenuAndClickLogout();
    if (lastOutcome.ok) return lastOutcome;
    await interruptibleDelay(250);
  }
  return lastOutcome;
}

/**
 * Clicks the Meta account card inside Accounts Center Two-factor authentication page
 * without clicking the page heading or left-sidebar navigation links.
 */
async function clickAccountsCenterAccountCard(tabId, hints = {}) {
  try {
    const res = await executeInAllFrames(
      tabId,
      (hintObj) => {
        const displayNeedle = String((hintObj && hintObj.displayName) || "").trim().toLowerCase();
        const userNeedle = String((hintObj && hintObj.username) || "").trim().toLowerCase();

        const isVisible = (node) => {
          if (!node) return false;
          if (node.id === "meta-ai-auto-task-overlay-host") return false;
          if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
          if (node.closest && node.closest('[aria-hidden="true"]')) return false;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const st = window.getComputedStyle(cur);
            if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
              return false;
            }
            cur = cur.parentElement;
          }
          const r = node.getBoundingClientRect();
          return r && r.width >= 100 && r.height >= 36;
        };

        const navLabels = new Set([
          "accounts",
          "personal details",
          "password and security",
          "your information and permissions",
          "ad preferences",
          "payments",
          "meta pay",
          "connected experiences",
          "logging in with accounts",
          "accounts center",
          "back",
          "close",
          "learn more",
          "cancel",
          "get started",
          "privacy policy",
          "terms",
        ]);

        const mainRoot =
          document.querySelector('[role="dialog"]') ||
          document.querySelector('[role="main"]') ||
          document.querySelector("main") ||
          document.body;

        const candidates = Array.from(
          mainRoot.querySelectorAll('a, button, [role="button"], [role="link"], [tabindex="0"]')
        ).filter((el) => {
          if (!isVisible(el) || el.disabled || el.getAttribute("aria-disabled") === "true") {
            return false;
          }
          if (el.closest && el.closest('nav, [role="navigation"]')) return false;
          if (/^H[1-6]$/.test(el.tagName)) return false;

          const r = el.getBoundingClientRect();
          if (r.height > 200 || r.height < 28 || r.width < 80) return false;

          const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          const lower = txt.toLowerCase();
          if (!lower || lower.length > 140) return false;
          if (navLabels.has(lower)) return false;
          if (lower === "two-factor authentication" || lower === "two factor authentication") {
            return false;
          }
          return true;
        });

        const scored = candidates.map((el) => {
          const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          const lower = txt.toLowerCase();
          let score = 0;
          if (displayNeedle && lower.includes(displayNeedle)) score += 120;
          if (userNeedle && userNeedle !== "prefilled_user" && lower.includes(userNeedle)) score += 110;
          if (/\bmeta\b/.test(lower) && lower.length > 5) score += 70;
          if (/instagram|facebook/.test(lower)) score += 45;
          if (el.querySelector("svg, img")) score += 35;
          if (el.getAttribute("href") && el.getAttribute("href").includes("two_factor")) score += 65;
          if (mainRoot !== document.body && candidates.length <= 4) score += 25;
          return { el, score, txt };
        });

        scored.sort((a, b) => b.score - a.score);
        const best = scored[0];
        if (!best || best.score < 40) {
          return { ok: false };
        }

        const target = best.el;
        if (typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "center", behavior: "instant" });
        }
        const rect = target.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const init = {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: cx,
          clientY: cy,
          button: 0,
        };
        try {
          target.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1, pointerId: 1, isPrimary: true }));
        } catch {}
        target.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
        try {
          target.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, pointerId: 1, isPrimary: true }));
        } catch {}
        target.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
        target.click();
        return { ok: true, label: best.txt };
      },
      [hints]
    );

    if (Array.isArray(res)) {
      const hit = res.find((r) => r && r.result && r.result.ok);
      if (hit) return hit.result;
    }
  } catch {}
  return { ok: false };
}

/**
 * Inspects Meta Accounts Center 2FA page to determine whether SMS options,
 * Get started button, account selection card, password prompt, or loading is active.
 */
async function get2faLandingState(tabId) {
  const fallback = {
    url: "",
    hasSmsOption: false,
    hasAuthAppOption: false,
    hasGetStartedBtn: false,
    hasContinueBtn: false,
    hasAddMethodBtn: false,
    onAccountPicker: false,
    onPasswordPrompt: false,
    isLoading: true,
  };
  try {
    const tabUrl = await getTabUrl(tabId);
    const res = await executeInAllFrames(tabId, () => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
            return false;
          }
          cur = cur.parentElement;
        }
        const r = node.getBoundingClientRect();
        return r && r.width > 0 && r.height > 0;
      };

      const bodyLower = ((document.body && document.body.innerText) || "")
        .replace(/\s+/g, " ")
        .toLowerCase();

      const hasSmsOption =
        bodyLower.includes("text message (sms) or whatsapp") ||
        bodyLower.includes("sms or whatsapp") ||
        bodyLower.includes("text message (sms)") ||
        bodyLower.includes("text message or whatsapp") ||
        bodyLower.includes("use sms");
      const hasAuthAppOption =
        bodyLower.includes("authentication app") || bodyLower.includes("authenticator app");

      const btns = queryDeep(
        'button, [role="button"], a, input[type="submit"], [tabindex="0"]'
      ).filter((el) => isVisible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true");

      const hasLabel = (needles) =>
        btns.some((el) => {
          const lbl = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          return needles.some((n) => lbl === n || lbl.includes(n));
        });

      const hasGetStartedBtn = hasLabel(["get started", "set up two-factor authentication"]);
      const hasContinueBtn = hasLabel(["continue", "next"]);
      const hasAddMethodBtn = hasLabel(["add another method", "add method"]);
      const onPasswordPrompt = queryDeep('input[type="password"]').some(isVisible);

      const onAccountPicker =
        !hasSmsOption &&
        !hasGetStartedBtn &&
        !onPasswordPrompt &&
        (bodyLower.includes("choose an account") ||
          bodyLower.includes("select an account") ||
          bodyLower.includes("two-factor authentication") ||
          bodyLower.includes("two factor authentication"));

      const hasSpinner = queryDeep(
        '[role="progressbar"], [role="status"], [aria-busy="true"], .spinner, .loading'
      ).some(isVisible);

      return {
        hasSmsOption,
        hasAuthAppOption,
        hasGetStartedBtn,
        hasContinueBtn,
        hasAddMethodBtn,
        onAccountPicker,
        onPasswordPrompt,
        isLoading: document.readyState !== "complete" || hasSpinner,
      };
    });

    const out = { ...fallback, url: tabUrl, isLoading: false };
    if (Array.isArray(res)) {
      for (const r of res) {
        if (!r || !r.result) continue;
        const s = r.result;
        if (s.hasSmsOption) out.hasSmsOption = true;
        if (s.hasAuthAppOption) out.hasAuthAppOption = true;
        if (s.hasGetStartedBtn) out.hasGetStartedBtn = true;
        if (s.hasContinueBtn) out.hasContinueBtn = true;
        if (s.hasAddMethodBtn) out.hasAddMethodBtn = true;
        if (s.onAccountPicker) out.onAccountPicker = true;
        if (s.onPasswordPrompt) out.onPasswordPrompt = true;
        if (s.isLoading) out.isLoading = true;
      }
    }
    return out;
  } catch {
    return fallback;
  }
}

/**
 * Step 2: Upload the bundled specific selfie photo (`assets/selfie.jpg`)
 * into `<input type="file">` via DataTransfer in the page's MAIN world.
 */
async function uploadSelfiePhoto(tabId, assetRelativePath = "assets/selfie.jpg") {
  const assetUrl =
    typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getURL === "function"
      ? chrome.runtime.getURL(assetRelativePath)
      : assetRelativePath;

  const response = await fetch(assetUrl);
  if (!response.ok) {
    throw new Error(`Failed to load bundled selfie photo (${assetUrl}): ${response.status}`);
  }
  const blob = await response.blob();
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  const base64Data = btoa(binary);
  const mimeType = blob.type || "image/jpeg";

  const probe = await executeInAllFrames(tabId, () => {
    return document.querySelectorAll('input[type="file"]').length > 0;
  });

  let targetFrameId = 0;
  if (Array.isArray(probe)) {
    const hit = probe.find((r) => r && r.result === true);
    if (hit && typeof hit.frameId === "number") {
      targetFrameId = hit.frameId;
    }
  }

  // If no file input exists yet, click any "Upload photo" / "Choose file" / "Take a selfie" trigger
  if (
    !Array.isArray(probe) ||
    !probe.some((r) => r && r.result === true)
  ) {
    try {
      await clickElement(
        tabId,
        [
          "Upload photo",
          "Upload a photo",
          "Upload selfie",
          "Choose file",
          "Select photo",
          "Add photo",
          "Upload",
        ],
        1500
      );
      await interruptibleDelay(250);
    } catch {}
  }

  const uploader = (b64, mime, fileName) => {
    const queryDeep = (sel) => {
      const out = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        try {
          out.push(...Array.from(root.querySelectorAll(sel)));
        } catch {
          return;
        }
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
        }
      };
      visit(document);
      return out;
    };

    const raw = atob(b64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    const file = new File([arr], fileName, { type: mime, lastModified: Date.now() });
    const dt = new DataTransfer();
    dt.items.add(file);

    const fileInputs = queryDeep('input[type="file"]');
    if (fileInputs.length > 0) {
      const targetInput =
        fileInputs.find((inp) => !inp.disabled) || fileInputs[0];
      targetInput.files = dt.files;
      targetInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      targetInput.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return {
        ok: true,
        mode: "file-input",
        count: targetInput.files ? targetInput.files.length : 0,
      };
    }

    const dropZone = queryDeep('[role="button"], form, main, div').find((el) => {
      const txt = (el.innerText || "").toLowerCase();
      return txt.includes("drag") || txt.includes("drop") || txt.includes("upload");
    });
    if (dropZone) {
      dropZone.dispatchEvent(new DragEvent("dragenter", { bubbles: true, dataTransfer: dt }));
      dropZone.dispatchEvent(new DragEvent("dragover", { bubbles: true, dataTransfer: dt }));
      dropZone.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt }));
      return { ok: true, mode: "dropzone", count: 1 };
    }

    return { ok: false, error: "No file upload input or dropzone found for selfie upload" };
  };

  const frameTarget = buildFrameTarget(tabId, targetFrameId);
  let results = null;
  try {
    results = await withTimeout(
      chrome.scripting.executeScript({
        target: frameTarget,
        world: "MAIN",
        func: uploader,
        args: [base64Data, mimeType, "selfie.jpg"],
      }),
      3500,
      null
    );
  } catch {
    results = await withTimeout(
      chrome.scripting.executeScript({
        target: frameTarget,
        func: uploader,
        args: [base64Data, mimeType, "selfie.jpg"],
      }),
      3500,
      null
    );
  }

  const outcome = results && results[0] && results[0].result;
  if (!outcome || !outcome.ok) {
    throw new Error((outcome && outcome.error) || "Selfie upload failed");
  }
  return outcome;
}

/**
 * Step 6: Extract / Copy 2FA Base32 Secret Key from Meta Accounts Center Authenticator setup page.
 * Hooks clipboard writes, clicks "Copy key" if present, and scans DOM text / code blocks / otpauth URIs.
 */
async function extract2faSecretKey(tabId) {
  const extractor = async () => {
    const BASE32_NORM = (s) =>
      String(s || "")
        .toUpperCase()
        .replace(/[\s\-_]/g, "")
        .replace(/=+$/, "")
        .replace(/[^A-Z2-7]/g, "");

    const extractFromRaw = (raw) => {
      const text = String(raw || "").replace(/\u00a0/g, " ");
      if (!text) return "";

      const otpMatch = text.match(/otpauth:\/\/[^?\s]+\?[^\s"'<>]*secret=([A-Z2-7]{12,64})/i);
      if (otpMatch && otpMatch[1]) return BASE32_NORM(otpMatch[1]);

      const spaced = text.match(/(?:^|[^A-Z2-7])((?:[A-Z2-7]{4}[\s\-]+){3,15}[A-Z2-7]{2,4})(?=$|[^A-Z2-7])/g);
      if (spaced) {
        const candidates = spaced
          .map((m) => BASE32_NORM(m))
          .filter((cleaned) => cleaned.length >= 16 && cleaned.length <= 64);
        const withDigits = candidates.find((c) => /[2-7]/.test(c));
        if (withDigits) return withDigits;
        if (candidates[0]) return candidates[0];
      }

      const cont = text.match(/\b[A-Z2-7]{16,64}\b/g);
      if (cont) {
        const candidates = cont
          .map((m) => BASE32_NORM(m))
          .filter((cleaned) => cleaned.length >= 16 && cleaned.length <= 64);
        const withDigits = candidates.find((c) => /[2-7]/.test(c));
        if (withDigits) return withDigits;
        if (candidates[0]) return candidates[0];
      }
      return "";
    };

    let clipboardBefore = "";
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        clipboardBefore = await navigator.clipboard.readText();
      }
    } catch {}

    // Hook clipboard.writeText temporarily to capture Copy button payload
    let capturedClipboard = "";
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = async (txt) => {
          capturedClipboard = String(txt || "");
          try {
            return await origWrite(txt);
          } catch {
            return undefined;
          }
        };
      }
    } catch {}

    // Click "Copy key" / "Copy code" button if visible
    const btns = Array.from(document.querySelectorAll('button, [role="button"], a, [tabindex="0"], span, div'));
    const copyBtn = btns.find((b) => {
      if (b.id === "meta-ai-auto-task-overlay-host") return false;
      const lbl = (b.innerText || b.textContent || b.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      return (
        lbl === "copy key" ||
        lbl === "copy code" ||
        lbl === "copy" ||
        (lbl.length <= 28 && lbl.includes("copy key"))
      );
    });
    if (copyBtn && typeof copyBtn.click === "function") {
      try {
        copyBtn.click();
      } catch {}
    }

    if (capturedClipboard) {
      const key = extractFromRaw(capturedClipboard);
      if (key) return { ok: true, key, source: "clipboard-hook" };
    }

    // Only accept clipboard readText if Copy button was actually clicked and updated the clipboard
    if (copyBtn) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
          const clipAfter = await navigator.clipboard.readText();
          if (clipAfter && clipAfter !== clipboardBefore) {
            const key = extractFromRaw(clipAfter);
            if (key) return { ok: true, key, source: "clipboard-read" };
          }
        }
      } catch {}

      // Check right around the Copy key button (handles React Native Web text blocks directly above Copy key)
      const nearNodes = [
        copyBtn.previousElementSibling,
        copyBtn.parentElement,
        copyBtn.parentElement && copyBtn.parentElement.previousElementSibling,
        copyBtn.parentElement && copyBtn.parentElement.parentElement,
      ].filter(Boolean);
      for (const container of nearNodes) {
        const raw = container.innerText || container.textContent || "";
        if (!raw || raw.length > 500) continue;
        const key = extractFromRaw(raw);
        if (key) return { ok: true, key, source: "copy-container" };
      }
    }

    // Inspect code / monospace / input / aria elements first
    const priorityNodes = Array.from(
      document.querySelectorAll('code, pre, input, textarea, [data-testid*="key" i], [aria-label*="key" i], strong, b, span, div')
    );
    for (const node of priorityNodes) {
      if (node.id === "meta-ai-auto-task-overlay-host") continue;
      const val = node.value || node.getAttribute("data-key") || node.innerText || node.textContent || "";
      if (!val || val.length > 220) continue;
      const key = extractFromRaw(val);
      if (key) return { ok: true, key, source: "dom-node" };
    }

    // Fallback: inspect full body text and QR img src / data-uri
    const bodyText = (document.body && document.body.innerText) || "";
    const fromBody = extractFromRaw(bodyText);
    if (fromBody) return { ok: true, key: fromBody, source: "body-text" };

    const imgs = Array.from(document.querySelectorAll("img, svg, a"));
    for (const el of imgs) {
      const attrVal = el.getAttribute("src") || el.getAttribute("href") || "";
      const key = extractFromRaw(decodeURIComponent(attrVal));
      if (key) return { ok: true, key, source: "uri-attr" };
    }

    return { ok: false, key: "" };
  };

  try {
    const res = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: extractor,
      }),
      3000,
      null
    );
    const out = res && res[0] && res[0].result;
    if (out && out.ok && out.key) {
      return out;
    }
  } catch {}

  try {
    const res = await executeInAllFrames(tabId, () => {
      const text = ((document.body && document.body.innerText) || "").replace(/\u00a0/g, " ");
      const m =
        text.match(/otpauth:\/\/[^?\s]+\?[^\s"'<>]*secret=([A-Z2-7]{12,64})/i) ||
        text.match(/(?:^|[^A-Z2-7])((?:[A-Z2-7]{4}[\s\-]+){3,15}[A-Z2-7]{2,4})(?=$|[^A-Z2-7])/) ||
        text.match(/\b[A-Z2-7]{16,64}\b/);
      if (!m) return { ok: false, key: "" };
      const raw = m[1] || m[0];
      const cleaned = raw.toUpperCase().replace(/[\s\-_=]/g, "").replace(/[^A-Z2-7]/g, "");
      return cleaned.length >= 16 ? { ok: true, key: cleaned, source: "frame-scan" } : { ok: false, key: "" };
    });
    if (Array.isArray(res)) {
      const hit = res.find((r) => r && r.result && r.result.ok);
      if (hit) return hit.result;
    }
  } catch {}

  return { ok: false, key: "" };
}

/**
 * Clicks the saved email/profile/Sign-up row on Meta/Muse account chooser screens
 * ("Welcome to Muse" / "Log in with your Meta Account" / "Sign up")
 * without clicking "Use another profile" / "Use another account".
 */
async function clickWelcomeMuseProfile(tabId) {
  try {
    const res = await executeInAllFrames(tabId, () => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
            return false;
          }
          cur = cur.parentElement;
        }
        const r = node.getBoundingClientRect();
        return r && r.width >= 50 && r.height >= 26;
      };

      const getNodeText = (node) =>
        (
          node.innerText ||
          node.textContent ||
          node.value ||
          node.getAttribute("aria-label") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim();

      const isAnotherAccountText = (txt) => {
        const l = String(txt || "").replace(/\s+/g, " ").trim().toLowerCase();
        return (
          l.includes("use another profile") ||
          l.includes("use another account") ||
          l.includes("use a different account") ||
          l.includes("use a different profile")
        );
      };

      const isIgnoredText = (txt) => {
        const lower = String(txt || "").replace(/\s+/g, " ").trim().toLowerCase();
        return (
          !lower ||
          lower.length > 110 ||
          isAnotherAccountText(lower) ||
          lower.includes("welcome to muse") ||
          lower.includes("log in with your meta account") ||
          lower.includes("sign up with your meta account") ||
          lower.includes("choose an account") ||
          lower.includes("choose a profile") ||
          lower.includes("learn more") ||
          lower.includes("settings") ||
          lower.includes("privacy") ||
          lower.includes("terms") ||
          lower.includes("help") ||
          lower.includes("log out") ||
          lower.includes("language") ||
          lower === "back" ||
          lower === "close" ||
          lower === "remove" ||
          lower === "dismiss" ||
          lower === "x" ||
          lower === "×"
        );
      };

      const buttons = queryDeep(
        'button, a, [role="button"], [role="link"], input[type="submit"], [tabindex="0"]'
      ).filter(isVisible);

      const anotherBtn = buttons.find((b) => isAnotherAccountText(getNodeText(b)));
      const anotherTop = anotherBtn ? anotherBtn.getBoundingClientRect().top : 99999;

      const interactiveCandidates = buttons.filter((b) => {
        if (b === anotherBtn || b.disabled || b.getAttribute("aria-disabled") === "true") {
          return false;
        }
        const txt = getNodeText(b);
        if (isIgnoredText(txt)) return false;
        const rect = b.getBoundingClientRect();
        return rect.top < anotherTop && rect.width >= 90 && rect.height <= 190;
      });

      // Priority 1: Explicit "Sign up" / "Sign up as ..." button on "Sign up with your Meta Account" screen
      let profileBtn =
        interactiveCandidates.find((b) => {
          const lower = getNodeText(b).toLowerCase();
          return lower === "sign up" || /^sign up\b/.test(lower);
        }) || null;

      // Priority 2: Fallback text node styled with "Sign up" if Meta used a non-ARIA clickable div/span
      if (!profileBtn) {
        const signUpNodes = queryDeep("button, [role=\"button\"], div, span, a").filter((el) => {
          if (!isVisible(el)) return false;
          const lower = getNodeText(el).toLowerCase();
          if (lower !== "sign up") return false;
          const rect = el.getBoundingClientRect();
          return rect.top < anotherTop && rect.width >= 80 && rect.height >= 28 && rect.height <= 80;
        });
        if (signUpNodes.length > 0) {
          const raw = signUpNodes[signUpNodes.length - 1];
          profileBtn =
            (raw.closest && raw.closest('button, a, [role="button"], [tabindex="0"]')) || raw;
        }
      }

      // Priority 3: Masked email / saved Meta account card (e.g. m****@f****.com)
      if (!profileBtn) {
        profileBtn =
          interactiveCandidates.find((b) => {
            const txt = getNodeText(b);
            return /@|\*.*@|continue as/i.test(txt);
          }) || interactiveCandidates[0];
      }

      if (!profileBtn) {
        const fallbackCards = queryDeep("div, span, li").filter((el) => {
          if (!isVisible(el)) return false;
          const txt = getNodeText(el);
          if (isIgnoredText(txt)) return false;
          const rect = el.getBoundingClientRect();
          if (rect.top >= anotherTop || rect.width < 110 || rect.height < 32 || rect.height > 170) {
            return false;
          }
          return /@|\*.*@|sign up|_/i.test(txt);
        });
        profileBtn = fallbackCards[fallbackCards.length - 1] || null;
      }

      if (!profileBtn) return { ok: false };
      if (typeof profileBtn.scrollIntoView === "function") {
        profileBtn.scrollIntoView({ block: "center", behavior: "instant" });
      }
      if (typeof profileBtn.focus === "function") {
        profileBtn.focus();
      }
      const rect = profileBtn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0 };
      try { profileBtn.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1, pointerId: 1, isPrimary: true })); } catch {}
      profileBtn.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
      try { profileBtn.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, pointerId: 1, isPrimary: true })); } catch {}
      profileBtn.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
      profileBtn.click();
      return { ok: true, label: getNodeText(profileBtn) };
    });

    if (Array.isArray(res)) {
      const hit = res.find((r) => r && r.result && r.result.ok);
      if (hit) return hit.result;
    }
  } catch {}
  return { ok: false };
}

/**
 * Inspects Meta Accounts Center "Instructions for setup" screen so Step 6 waits while
 * the QR / secret key container is still displaying "Loading...".
 */
async function get2faSetupScreenState(tabId) {
  const defaultState = {
    onInstructionsScreen: false,
    onAuthMethodList: false,
    isKeyLoading: false,
    hasCopyKeyBtn: false,
    hasError: false,
  };
  try {
    const res = await executeInAllFrames(tabId, () => {
      const isVisible = (node) => {
        if (!node) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          cur = cur.parentElement;
        }
        const r = node.getBoundingClientRect();
        return r && r.width > 0 && r.height > 0;
      };
      const rawBodyText = ((document.body && document.body.innerText) || "").replace(/\u00a0/g, " ");
      const bodyLower = rawBodyText.replace(/\s+/g, " ").toLowerCase();

      const onInstructionsScreen =
        bodyLower.includes("instructions for setup") ||
        bodyLower.includes("scan this barcode") ||
        bodyLower.includes("copy the key") ||
        bodyLower.includes("copy and enter 6-digit code");

      const onAuthMethodList =
        !onInstructionsScreen &&
        (bodyLower.includes("choose how you want to receive") ||
          bodyLower.includes("help protect your account"));

      const hasSpinner = Array.from(
        document.querySelectorAll('[role="progressbar"], [aria-busy="true"], [data-visualcompletion="loading-state"], .spinner, .loading')
      ).some(isVisible);

      const hasLoadingText = /\bloading\.{0,3}\b/i.test(bodyLower);

      const hasCopyKeyBtn = Array.from(
        document.querySelectorAll('button, [role="button"], a, [tabindex="0"], span, div')
      ).some((b) => {
        if (!isVisible(b) || b.disabled) return false;
        const lbl = (b.innerText || b.textContent || b.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        return lbl === "copy key" || lbl === "copy code" || (lbl.length <= 28 && lbl.includes("copy key"));
      });

      const hasSecretKeyText =
        /(?:^|[^A-Z2-7])(?:[A-Z2-7]{4}[\s\-]+){3,15}[A-Z2-7]{2,4}(?=$|[^A-Z2-7])/.test(rawBodyText) ||
        /\b[A-Z2-7]{16,64}\b/.test(rawBodyText);

      const hasError =
        bodyLower.includes("unable to render key") ||
        bodyLower.includes("something went wrong") ||
        bodyLower.includes("couldn't load");

      return {
        onInstructionsScreen,
        onAuthMethodList,
        isKeyLoading: (hasSpinner || hasLoadingText) && !hasCopyKeyBtn && !hasSecretKeyText,
        hasCopyKeyBtn: hasCopyKeyBtn || hasSecretKeyText,
        hasError,
      };
    });

    if (Array.isArray(res)) {
      const out = { ...defaultState };
      for (const r of res) {
        if (!r || !r.result) continue;
        const s = r.result;
        if (s.onInstructionsScreen) out.onInstructionsScreen = true;
        if (s.onAuthMethodList) out.onAuthMethodList = true;
        if (s.isKeyLoading) out.isKeyLoading = true;
        if (s.hasCopyKeyBtn) out.hasCopyKeyBtn = true;
        if (s.hasError) out.hasError = true;
      }
      return out;
    }
  } catch {}
  return defaultState;
}

async function getContactPhoneSubmitState(tabId, previousUrl = "") {
  const defaultState = {
    url: previousUrl,
    urlChanged: false,
    movedOff: false,
    onConfirmScreen: false,
    returnedToContactInfo: false,
    hasAddMobileScreen: false,
    hasTelInput: false,
    hasEnabledNextBtn: false,
    hasError: false,
    errorText: "",
    isLoading: true,
  };

  try {
    const tabUrl = await getTabUrl(tabId);
    const urlChanged =
      Boolean(previousUrl) &&
      Boolean(tabUrl) &&
      tabUrl !== previousUrl &&
      !tabUrl.startsWith("about:blank");

    const res = await executeInAllFrames(tabId, () => {
      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            style.opacity === "0"
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const bodyLower = ((document.body && document.body.innerText) || "")
        .replace(/\s+/g, " ")
        .toLowerCase();

      const telInputs = queryDeep(
        'input[type="tel"], input[name*="phone" i], input[name*="mobile" i], input[autocomplete="tel"], input[inputmode="tel"], input[inputmode="numeric"], input[aria-label*="phone" i], input[aria-label*="mobile" i], input[placeholder*="phone" i], input[placeholder*="mobile" i]'
      ).filter(isVisible);

      const hasAddMobileHeading =
        bodyLower.includes("add mobile number") ||
        bodyLower.includes("add a mobile number");
      const hasEnterMobileLabel = bodyLower.includes("enter mobile number");

      const visibleInputs = queryDeep(
        'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="password"])'
      ).filter(isVisible);

      const effectiveTelInputs =
        telInputs.length > 0
          ? telInputs
          : hasAddMobileHeading && hasEnterMobileLabel
            ? visibleInputs
            : [];

      const hasTelInput = effectiveTelInputs.length > 0;
      const hasAddMobileScreen =
        hasTelInput || (hasAddMobileHeading && hasEnterMobileLabel);
      const hasDisabledTel = effectiveTelInputs.some((n) => n.disabled);

      const confirmPhrases = [
        "enter confirmation code",
        "confirmation code",
        "confirm your mobile",
        "confirm your number",
        "confirm your phone",
        "we sent a code",
        "enter the 6-digit code",
        "enter the code",
        "check your sms",
        "phone number added",
        "mobile number added",
      ];
      const otpInputs = queryDeep(
        'input[autocomplete="one-time-code"], input[name*="code" i], input[aria-label*="code" i], input[placeholder*="code" i]'
      ).filter(isVisible);
      const onConfirmScreen =
        !hasTelInput &&
        (confirmPhrases.some((p) => bodyLower.includes(p)) || otpInputs.length > 0);

      const returnedToContactInfo =
        !hasTelInput &&
        !hasEnterMobileLabel &&
        (bodyLower.includes("contact info") ||
          bodyLower.includes("add new contact info") ||
          bodyLower.includes("meta account"));

      const errorPhrases = [
        "enter a valid",
        "invalid phone",
        "invalid mobile",
        "invalid number",
        "already in use",
        "try again",
        "unable to",
        "something went wrong",
      ];
      const matchedError = hasAddMobileScreen
        ? errorPhrases.find((p) => bodyLower.includes(p)) || ""
        : "";

      const nextLabels = ["next", "continue", "save"];
      const interactiveBtns = queryDeep(
        'button, [role="button"], input[type="submit"]'
      ).filter(isVisible);
      const nextBtns = interactiveBtns.filter((node) => {
        const lbl = (
          node.innerText ||
          node.textContent ||
          node.value ||
          node.getAttribute("aria-label") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        const isSubmitType = (node.getAttribute("type") || "").toLowerCase() === "submit";
        return isSubmitType || nextLabels.some((s) => lbl === s || lbl.includes(s));
      });

      const hasEnabledNextBtn = nextBtns.some(
        (b) => !b.disabled && b.getAttribute("aria-disabled") !== "true"
      );

      const hasSpinner = queryDeep(
        '[role="progressbar"], [aria-busy="true"], [data-visualcompletion="loading-state"], .spinner, .loading'
      ).some(isVisible);

      const isLoading =
        document.readyState !== "complete" || hasSpinner || hasDisabledTel;

      return {
        hasTelInput,
        hasAddMobileScreen,
        onConfirmScreen,
        returnedToContactInfo,
        hasEnabledNextBtn,
        hasError: Boolean(matchedError),
        errorText: matchedError,
        isLoading,
      };
    });

    const out = {
      url: tabUrl,
      urlChanged,
      movedOff: false,
      onConfirmScreen: false,
      returnedToContactInfo: false,
      hasAddMobileScreen: false,
      hasTelInput: false,
      hasEnabledNextBtn: false,
      hasError: false,
      errorText: "",
      isLoading: false,
    };

    if (Array.isArray(res)) {
      for (const r of res) {
        if (!r || !r.result) continue;
        const s = r.result;
        if (s.hasTelInput) out.hasTelInput = true;
        if (s.hasAddMobileScreen) out.hasAddMobileScreen = true;
        if (s.onConfirmScreen) out.onConfirmScreen = true;
        if (s.returnedToContactInfo) out.returnedToContactInfo = true;
        if (s.hasEnabledNextBtn) out.hasEnabledNextBtn = true;
        if (s.hasError) {
          out.hasError = true;
          out.errorText = s.errorText || out.errorText;
        }
        if (s.isLoading) out.isLoading = true;
      }
    }

    if (out.onConfirmScreen) {
      out.movedOff = true;
    } else if (
      !out.hasTelInput &&
      !out.hasAddMobileScreen &&
      !out.isLoading &&
      (urlChanged || out.returnedToContactInfo)
    ) {
      out.movedOff = true;
    }

    return out;
  } catch {
    return defaultState;
  }
}

async function detectRateLimitOrBlock(tabId) {
  if (!tabId) {
    return { limited: false, accessDenied: false, reason: "" };
  }
  try {
    const res = await executeInAllFrames(tabId, () => {
      const url = (window.location.href || "").toLowerCase();
      const bodyLower = ((document.body && document.body.innerText) || "")
        .replace(/\s+/g, " ")
        .toLowerCase();

      if (
        bodyLower.includes("join the waiting list for muse") ||
        bodyLower.includes("join waitlist") ||
        bodyLower.includes("isn't available in your country")
      ) {
        return { limited: false, accessDenied: false, reason: "" };
      }

      const accessDeniedPhrases = [
        "you are not allowed to access this page at this time",
        "not allowed to access this page",
        "access denied",
      ];

      const matchedDenied = accessDeniedPhrases.find((p) => bodyLower.includes(p));
      if (matchedDenied) {
        return { limited: true, accessDenied: true, reason: matchedDenied };
      }

      const limitPhrases = [
        "too many requests",
        "you're temporarily blocked",
        "temporarily blocked",
        "temporarily restricted",
        "we limit how often",
        "rate limit",
        "http 429",
        "error 429",
        "please wait a few minutes before you try again",
        "wait a few minutes before trying again",
        "unusual activity detected",
        "suspicious activity",
        "action blocked",
        "try again later",
      ];

      const matched = limitPhrases.find((p) => bodyLower.includes(p));
      if (matched) {
        return { limited: true, accessDenied: false, reason: matched };
      }

      if (url.includes("/checkpoint/") || url.includes("rate_limit")) {
        return { limited: true, accessDenied: false, reason: `url:${url}` };
      }

      return { limited: false, accessDenied: false, reason: "" };
    });

    if (Array.isArray(res)) {
      const deniedHit = res.find((r) => r && r.result && r.result.accessDenied);
      if (deniedHit && deniedHit.result) {
        return deniedHit.result;
      }
      const hit = res.find((r) => r && r.result && r.result.limited);
      if (hit && hit.result) {
        return hit.result;
      }
    }
  } catch {}
  return { limited: false, accessDenied: false, reason: "" };
}

const SESSION_COOKIE_DOMAINS = [
  "meta.ai",
  "meta.com",
  "auth.meta.com",
  "accountscenter.meta.com",
  "facebook.com",
  "muse.ai",
  "instagram.com",
  "threads.net",
  "messenger.com",
  "whatsapp.com",
  "fbsbx.com",
  "oculus.com",
];
const SESSION_DNR_RULE_ID = 9401;
const MEDIA_BLOCK_RULE_IDS = [9402, 9403, 9404];

function matchesCookieDomain(cookieDomain, targetDomains) {
  const clean = String(cookieDomain || "")
    .toLowerCase()
    .replace(/^\.+/, "");
  if (!clean) return false;
  return targetDomains.some((d) => {
    const base = String(d || "")
      .toLowerCase()
      .replace(/^\.+/, "");
    return clean === base || clean.endsWith("." + base);
  });
}

async function clearCookiesForTargetDomains(domains = SESSION_COOKIE_DOMAINS) {
  if (!chrome.cookies || typeof chrome.cookies.getAll !== "function") {
    return { removed: 0 };
  }

  let removed = 0;

  for (let pass = 0; pass < 2; pass++) {
    const candidates = new Map();

    try {
      const [allCookies, ...domainCookieLists] = await Promise.all([
        withTimeout(chrome.cookies.getAll({}), 1800, []),
        ...domains.map((domain) =>
          withTimeout(chrome.cookies.getAll({ domain }), 900, [])
        ),
      ]);

      if (Array.isArray(allCookies)) {
        for (const c of allCookies) {
          if (c && c.name && matchesCookieDomain(c.domain, domains)) {
            const pk = c.partitionKey ? JSON.stringify(c.partitionKey) : "";
            const key = `${c.name}|${c.domain}|${c.path}|${c.storeId || ""}|${pk}`;
            candidates.set(key, c);
          }
        }
      }

      for (const domainCookies of domainCookieLists) {
        if (Array.isArray(domainCookies)) {
          for (const c of domainCookies) {
            if (!c || !c.name) continue;
            const pk = c.partitionKey ? JSON.stringify(c.partitionKey) : "";
            const key = `${c.name}|${c.domain}|${c.path}|${c.storeId || ""}|${pk}`;
            candidates.set(key, c);
          }
        }
      }
    } catch {}

    if (candidates.size === 0) break;

    const removeTasks = [];
    for (const c of candidates.values()) {
      const host = String(c.domain || "").replace(/^\.+/, "");
      if (!host) continue;
      const protocols = c.secure ? ["https://"] : ["https://", "http://"];
      for (const proto of protocols) {
        const url = `${proto}${host}${c.path || "/"}`;
        const details = {
          url,
          name: c.name,
        };
        if (c.storeId) details.storeId = c.storeId;
        if (c.partitionKey) details.partitionKey = c.partitionKey;

        removeTasks.push(
          Promise.resolve(chrome.cookies.remove(details))
            .then((res) => {
              if (res) removed += 1;
            })
            .catch(() => {})
        );
      }
    }

    if (removeTasks.length > 0) {
      await withTimeout(Promise.allSettled(removeTasks), 2500, []);
    }
  }

  return { removed };
}

async function clearPageStorage(tabId) {
  if (!tabId) return false;
  try {
    await executeInAllFrames(
      tabId,
      async () => {
        try {
          localStorage.clear();
          sessionStorage.clear();
          document.cookie.split(";").forEach((c) => {
            const name = c.split("=")[0].trim();
            if (!name) return;
            document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`;
            const hostParts = (window.location.hostname || "").split(".");
            if (hostParts.length >= 2) {
              const rootDomain = "." + hostParts.slice(-2).join(".");
              document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/;domain=${rootDomain}`;
            }
          });
          if (typeof caches !== "undefined" && typeof caches.keys === "function") {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k)));
          }
          if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
            const dbs = await indexedDB.databases();
            for (const db of dbs) {
              if (db && db.name) indexedDB.deleteDatabase(db.name);
            }
          }
          if (
            typeof navigator !== "undefined" &&
            navigator.serviceWorker &&
            typeof navigator.serviceWorker.getRegistrations === "function"
          ) {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map((r) => r.unregister()));
          }
        } catch {}
        return true;
      },
      [],
      { forceAllFrames: true }
    );
    return true;
  } catch {
    return false;
  }
}

async function applySessionNetworkProfile(blockMediaOnly = false) {
  if (
    !chrome.declarativeNetRequest ||
    typeof chrome.declarativeNetRequest.updateSessionRules !== "function"
  ) {
    return false;
  }

  const removeRuleIds = [SESSION_DNR_RULE_ID, ...MEDIA_BLOCK_RULE_IDS];
  try {
    if (!blockMediaOnly) {
      await withTimeout(
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds }),
        1500,
        null
      );
      return true;
    }

    const mediaFilters = ["*.mp4", "*.webm", "*.mp3"];
    const addRules = mediaFilters.map((filter, idx) => ({
      id: MEDIA_BLOCK_RULE_IDS[idx],
      priority: 1,
      action: { type: "block" },
      condition: {
        urlFilter: filter,
        resourceTypes: ["media"],
      },
    }));

    await withTimeout(
      chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds,
        addRules,
      }),
      1500,
      null
    );
    return true;
  } catch {
    return false;
  }
}

async function warmUpAndVerifySessionCookies(tabId, maxWaitMs = 500) {
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  let lastNames = [];

  do {
    if (isRunAborted()) break;
    if (chrome.cookies && typeof chrome.cookies.getAll === "function") {
      try {
        const [metaAiCookies, metaComCookies] = await Promise.all([
          withTimeout(chrome.cookies.getAll({ domain: "meta.ai" }), 800, []),
          withTimeout(chrome.cookies.getAll({ domain: "meta.com" }), 800, []),
        ]);
        const combined = [
          ...(Array.isArray(metaAiCookies) ? metaAiCookies : []),
          ...(Array.isArray(metaComCookies) ? metaComCookies : []),
        ];
        const names = Array.from(new Set(combined.map((c) => c && c.name).filter(Boolean)));
        lastNames = names;
        if (names.length > 0) {
          return {
            totalCookies: names.length,
            cookieNames: names,
            hasSiteCookie: true,
          };
        }
      } catch {}
    } else {
      break;
    }

    if (Date.now() < deadline) {
      if (!(await interruptibleDelay(100))) break;
    }
  } while (Date.now() < deadline);

  return {
    totalCookies: lastNames.length,
    cookieNames: lastNames,
    hasSiteCookie: lastNames.length > 0,
  };
}

async function selectPhoneCountryOnPage(tabId, countryConfig) {
  if (!tabId || !countryConfig || !countryConfig.code) {
    return { hasPicker: false, selected: false };
  }

  const probeResults = await executeInAllFrames(tabId, () => {
    const inputs = document.querySelectorAll(
      'input[type="tel"], input[name*="phone" i], input[name*="mobile" i], input[autocomplete="tel"], input[inputmode="tel"], input[inputmode="numeric"]'
    );
    return inputs.length > 0;
  });

  let targetFrameId = 0;
  if (Array.isArray(probeResults)) {
    const found =
      probeResults.find((r) => r && r.result === true && r.frameId === 0) ||
      probeResults.find((r) => r && r.result === true);
    if (found && typeof found.frameId === "number") {
      targetFrameId = found.frameId;
    }
  }

  const runInFrame = async (func, args) => {
    const frameTarget = buildFrameTarget(tabId, targetFrameId);
    try {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          world: "MAIN",
          func,
          args,
        }),
        3000,
        null
      );
      return res && res[0] ? res[0].result : null;
    } catch {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target: frameTarget,
          func,
          args,
        }),
        3000,
        null
      );
      return res && res[0] ? res[0].result : null;
    }
  };

  const prep = await runInFrame(
    (cfg) => {
      const targetCode = String(cfg.code || "").toUpperCase();
      const targetName = String(cfg.name || "").toLowerCase();
      const targetDial = String(cfg.dialCode || "");

      const queryDeep = (sel) => {
        const out = [];
        const visit = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          try {
            out.push(...Array.from(root.querySelectorAll(sel)));
          } catch {
            return;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
          }
        };
        visit(document);
        return out;
      };

      const isVisible = (node) => {
        if (!node) return false;
        if (node.id === "meta-ai-auto-task-overlay-host") return false;
        if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
        if (node.closest && node.closest('[aria-hidden="true"]')) return false;
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const matchesCountryLabel = (rawText) => {
        const t = String(rawText || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (!t) return false;
        if (targetCode === "CA") {
          return t.includes("canada") || (/\bca\b/.test(t) && t.includes("+1"));
        }
        if (targetCode === "US") {
          if (t.includes("minor outlying") || t.includes("virgin islands")) return false;
          return (
            t.includes("united states") ||
            (/\b(us|usa)\b/.test(t) && t.includes("+1"))
          );
        }
        if (targetCode === "JP") {
          return t.includes("japan") || t.includes("+81") || (/\bjp\b/.test(t) && t.includes("81"));
        }
        if (targetCode === "BD") {
          return t.includes("bangladesh") || t.includes("+880") || (/\bbd\b/.test(t) && t.includes("880"));
        }
        return t.includes(targetName);
      };

      const selects = queryDeep("select").filter((s) => isVisible(s) && !s.disabled);
      for (const sel of selects) {
        const opts = Array.from(sel.options || []);
        const looksLikeCountrySelect = opts.some((o) =>
          /\+\d{1,4}|bangladesh|united states|canada|japan/i.test(
            `${o.textContent || ""} ${o.value || ""}`
          )
        );
        if (!looksLikeCountrySelect) continue;

        const matchOpt = opts.find((o) =>
          matchesCountryLabel(`${o.textContent || ""} ${o.value || ""}`)
        );
        if (matchOpt) {
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLSelectElement.prototype,
            "value"
          )?.set;
          if (setter) setter.call(sel, matchOpt.value);
          else sel.value = matchOpt.value;
          sel.dispatchEvent(new Event("input", { bubbles: true }));
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          return { hasPicker: true, selected: true };
        }
      }

      const telInput = queryDeep(
        'input[type="tel"], input[name*="phone" i], input[name*="mobile" i], input[autocomplete="tel"], input[inputmode="tel"], input[inputmode="numeric"]'
      ).find(isVisible);
      const telRect = telInput ? telInput.getBoundingClientRect() : null;

      const triggerCandidates = queryDeep(
        '[role="combobox"], [role="button"], button, [aria-haspopup="listbox"], [aria-haspopup="menu"], [aria-haspopup="dialog"]'
      ).filter((el) => {
        if (!isVisible(el) || el.disabled || el.getAttribute("aria-disabled") === "true") {
          return false;
        }
        const r = el.getBoundingClientRect();
        if (r.height > 90 || r.width < 24) return false;
        const meta = [
          el.innerText || el.textContent || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("title") || "",
        ]
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        const lower = meta.toLowerCase();
        if (!telRect) {
          return false;
        }
        if (
          lower === "next" ||
          lower === "continue" ||
          lower === "cancel" ||
          lower === "close" ||
          lower === "back" ||
          lower.includes("contact us") ||
          lower.includes("help us")
        ) {
          return false;
        }
        const looksLikeCountryBtn =
          /^\s*\+\d{1,4}\b|\(\+\d{1,4}\)|\s\+\d{1,4}\b/.test(meta) ||
          /\b(BD|US|USA|CA|JP)\b/.test(meta) ||
          /country|calling code|dial code|phone code|bangladesh|united states|canada|japan/i.test(
            lower
          );
        if (!looksLikeCountryBtn) return false;
        const vDist = Math.abs(r.top + r.height / 2 - (telRect.top + telRect.height / 2));
        if (vDist > 160) return false;
        return true;
      });

      if (triggerCandidates.length === 0) {
        return { hasPicker: false, selected: false };
      }

      const trigger = triggerCandidates[0];
      const currentMeta = [
        trigger.innerText || trigger.textContent || "",
        trigger.getAttribute("aria-label") || "",
      ]
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      if (matchesCountryLabel(currentMeta)) {
        return { hasPicker: true, selected: true, alreadySelected: true };
      }

      if (typeof trigger.scrollIntoView === "function") {
        trigger.scrollIntoView({ block: "center", behavior: "instant" });
      }
      if (typeof trigger.focus === "function") {
        trigger.focus();
      }
      const rect = trigger.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const baseInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: cx,
        clientY: cy,
        button: 0,
      };
      try {
        trigger.dispatchEvent(
          new PointerEvent("pointerdown", { ...baseInit, buttons: 1, pointerId: 1, isPrimary: true })
        );
      } catch {}
      trigger.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));
      try {
        trigger.dispatchEvent(
          new PointerEvent("pointerup", { ...baseInit, buttons: 0, pointerId: 1, isPrimary: true })
        );
      } catch {}
      trigger.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));
      trigger.click();

      return { hasPicker: true, selected: false, targetDial };
    },
    [countryConfig]
  );

  if (!prep || !prep.hasPicker) {
    return { hasPicker: false, selected: false };
  }
  if (prep.selected) {
    return prep;
  }

  await interruptibleDelay(80);

  let searched = false;
  const deadline = Date.now() + 3800;
  while (Date.now() < deadline) {
    if (isRunAborted()) throw new Error("Aborted");

    const stepRes = await runInFrame(
      ({ cfg, didSearch }) => {
        const targetCode = String(cfg.code || "").toUpperCase();
        const targetName = String(cfg.name || "").toLowerCase();
        const searchTerm = String(cfg.searchTerm || cfg.name || "");

        const queryDeep = (sel) => {
          const out = [];
          const visit = (root) => {
            if (!root || typeof root.querySelectorAll !== "function") return;
            try {
              out.push(...Array.from(root.querySelectorAll(sel)));
            } catch {
              return;
            }
            const all = root.querySelectorAll("*");
            for (let i = 0; i < all.length; i++) {
              if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
            }
          };
          visit(document);
          return out;
        };

        const isVisible = (node) => {
          if (!node) return false;
          if (node.id === "meta-ai-auto-task-overlay-host") return false;
          if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
          if (node.closest && node.closest('[aria-hidden="true"]')) return false;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const st = window.getComputedStyle(cur);
            if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        if (!didSearch) {
          const searchInputs = queryDeep(
            'input[type="search"], input[placeholder*="search" i], input[aria-label*="search" i], input[placeholder*="country" i], input[aria-label*="country" i], [role="dialog"] input:not([type="tel"]):not([type="hidden"]), [role="listbox"] input:not([type="tel"]):not([type="hidden"])'
          ).filter((inp) => isVisible(inp) && !inp.disabled && !inp.readOnly);

          if (searchInputs.length > 0) {
            const sInput = searchInputs[0];
            sInput.focus();
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLInputElement.prototype,
              "value"
            )?.set;
            if (setter) setter.call(sInput, searchTerm);
            else sInput.value = searchTerm;
            sInput.dispatchEvent(new Event("input", { bubbles: true }));
            sInput.dispatchEvent(new Event("change", { bubbles: true }));
            return { status: "searched" };
          }
        }

        const isOptionMatch = (rawText) => {
          const t = String(rawText || "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          if (!t || t.length > 80) return false;
          if (targetCode === "CA") {
            return t.includes("canada");
          }
          if (targetCode === "US") {
            if (t.includes("minor outlying") || t.includes("virgin islands")) return false;
            return (
              t.includes("united states") ||
              t === "usa (+1)" ||
              t === "us (+1)" ||
              (/\b(us|usa)\b/.test(t) && t.includes("+1"))
            );
          }
          if (targetCode === "JP") {
            return t.includes("japan");
          }
          if (targetCode === "BD") {
            return t.includes("bangladesh");
          }
          return t.includes(targetName);
        };

        const optionEls = queryDeep(
          '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="button"], li, button, div, span'
        ).filter((el) => {
          if (!isVisible(el)) return false;
          if (el.hasAttribute("aria-haspopup") || el.getAttribute("role") === "combobox") {
            return false;
          }
          const txt = (el.innerText || el.textContent || "").trim();
          return isOptionMatch(txt);
        });

        const preferred =
          optionEls.find((el) =>
            ["option", "menuitem", "menuitemradio", "radio", "button"].includes(
              (el.getAttribute("role") || "").toLowerCase()
            ) || ["LI", "BUTTON"].includes(el.tagName)
          ) || optionEls[optionEls.length - 1];

        if (preferred) {
          const clickable =
            preferred.closest(
              '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="button"], li, button, [tabindex]'
            ) || preferred;
          if (typeof clickable.scrollIntoView === "function") {
            clickable.scrollIntoView({ block: "center", behavior: "instant" });
          }
          const rect = clickable.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const baseInit = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            clientX: cx,
            clientY: cy,
            button: 0,
          };
          try {
            clickable.dispatchEvent(
              new PointerEvent("pointerdown", { ...baseInit, buttons: 1, pointerId: 1, isPrimary: true })
            );
          } catch {}
          clickable.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));
          try {
            clickable.dispatchEvent(
              new PointerEvent("pointerup", { ...baseInit, buttons: 0, pointerId: 1, isPrimary: true })
            );
          } catch {}
          clickable.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));
          clickable.click();
          return { status: "clicked" };
        }

        const listContainers = queryDeep('[role="listbox"], [role="menu"], [role="dialog"]').filter(
          isVisible
        );
        for (const container of listContainers) {
          const scrollables = [container, ...Array.from(container.querySelectorAll("div, ul"))];
          for (const sc of scrollables) {
            if (sc.scrollHeight > sc.clientHeight + 20) {
              const prev = sc.scrollTop;
              sc.scrollTop = prev + Math.max(180, Math.round(sc.clientHeight * 0.7));
              if (sc.scrollTop !== prev) {
                sc.dispatchEvent(new Event("scroll", { bubbles: true }));
                return { status: "scrolled" };
              }
            }
          }
        }

        return { status: "waiting" };
      },
      [{ cfg: countryConfig, didSearch: searched }]
    );

    if (stepRes && stepRes.status === "searched") {
      searched = true;
      await interruptibleDelay(90);
      continue;
    }
    if (stepRes && stepRes.status === "clicked") {
      await interruptibleDelay(70);
      return { hasPicker: true, selected: true };
    }

    await interruptibleDelay(50);
  }

  return { hasPicker: true, selected: false };
}

async function clickDeleteEmailConfirmButton(tabId, options = {}) {
  const allowPreConfirm = Boolean(options && options.allowPreConfirm);
  const runner = (allowPre) => {
    const queryDeep = (sel) => {
      const out = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        try {
          out.push(...Array.from(root.querySelectorAll(sel)));
        } catch {
          return;
        }
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) visit(all[i].shadowRoot);
        }
      };
      visit(document);
      return out;
    };

    const getEffectiveRect = (node) => {
      const rect = node.getBoundingClientRect();
      if (rect && rect.width >= 2 && rect.height >= 2) return rect;
      const style = window.getComputedStyle(node);
      if (style.display === "contents" && node.children) {
        for (const child of Array.from(node.children)) {
          const cRect = getEffectiveRect(child);
          if (cRect && cRect.width >= 2 && cRect.height >= 2) return cRect;
        }
      }
      return rect;
    };

    const isVisible = (node) => {
      if (!node) return false;
      if (node.id === "meta-ai-auto-task-overlay-host") return false;
      if (node.closest && node.closest("#meta-ai-auto-task-overlay-host")) return false;
      if (node.closest && node.closest('[aria-hidden="true"], [inert]')) return false;
      const selfStyle = window.getComputedStyle(node);
      if (selfStyle.display !== "contents" && typeof node.checkVisibility === "function") {
        try {
          if (!node.checkVisibility({ checkVisibilityCSS: true })) return false;
        } catch {}
      }
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const st = window.getComputedStyle(cur);
        if (
          st.display === "none" ||
          st.visibility === "hidden" ||
          st.visibility === "collapse" ||
          st.opacity === "0"
        ) {
          return false;
        }
        cur = cur.parentElement;
      }
      const rect = getEffectiveRect(node);
      if (!rect || rect.width < 2 || rect.height < 2) return false;
      const vw = window.innerWidth || 1280;
      if (rect.right <= 2 || rect.left >= vw - 2) return false;
      return true;
    };

    const isEnabled = (node) =>
      !node.disabled &&
      node.getAttribute("aria-disabled") !== "true" &&
      window.getComputedStyle(node).pointerEvents !== "none";

    const getLabel = (node) =>
      (
        node.innerText ||
        node.textContent ||
        node.value ||
        node.getAttribute("aria-label") ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

    const bodyLower = ((document.body && document.body.innerText) || "")
      .replace(/\s+/g, " ")
      .toLowerCase();
    const hasDeleteDialogText =
      bodyLower.includes("delete email address?") ||
      bodyLower.includes("delete email?") ||
      bodyLower.includes("no longer be able to use this email") ||
      bodyLower.includes("only contact info in this meta account");

    const interactiveQuery =
      'button, a, [role="button"], [role="link"], input[type="button"], input[type="submit"], [tabindex="0"]';
    const interactiveNodes = queryDeep(interactiveQuery).filter(
      (n) => isVisible(n) && isEnabled(n)
    );

    const hasCancelButton = interactiveNodes.some((n) => getLabel(n) === "cancel");
    const inDeleteConfirmModal = hasDeleteDialogText || hasCancelButton;

    const confirmLabels = new Set(["delete", "confirm", "remove", "continue", "yes, delete"]);
    const preConfirmLabels = new Set([
      "delete email address",
      "delete email",
      "remove email",
      "remove",
      "delete",
    ]);

    const extraTextBtns = queryDeep("div, span").filter((n) => {
      if (!isVisible(n) || !isEnabled(n)) return false;
      if (/^H[1-6]$/.test(n.tagName)) return false;
      const lbl = getLabel(n);
      if (!lbl || lbl.length > 26 || lbl.includes("?")) return false;
      if (confirmLabels.has(lbl)) return true;
      if (!inDeleteConfirmModal && allowPre && preConfirmLabels.has(lbl)) return true;
      return false;
    });

    const seen = new Set();
    const allCandidates = [];
    for (const n of [...interactiveNodes, ...extraTextBtns]) {
      if (!seen.has(n)) {
        seen.add(n);
        allCandidates.push(n);
      }
    }

    const overlayHost = document.getElementById("meta-ai-auto-task-overlay-host");
    const prevDisplay = overlayHost ? overlayHost.style.display : "";

    const isUnoccluded = (node) => {
      if (typeof document.elementFromPoint !== "function") return true;
      const rect = getEffectiveRect(node);
      const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), (window.innerWidth || 1280) - 1);
      const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), (window.innerHeight || 800) - 1);
      try {
        if (overlayHost) overlayHost.style.display = "none";
        const hit = document.elementFromPoint(cx, cy);
        if (!hit) return true;
        return hit === node || node.contains(hit) || hit.contains(node);
      } finally {
        if (overlayHost) overlayHost.style.display = prevDisplay;
      }
    };

    const scored = [];
    for (const node of allCandidates) {
      if (/^H[1-6]$/.test(node.tagName)) continue;
      const lbl = getLabel(node);
      if (!lbl || lbl.length > 35 || lbl.includes("?")) continue;
      if (lbl === "cancel" || lbl === "back" || lbl === "close") continue;

      let baseScore = 0;
      if (lbl === "delete") baseScore = 500;
      else if (lbl === "confirm" || lbl === "yes, delete") baseScore = 420;
      else if (lbl === "remove") baseScore = 380;
      else if (lbl === "continue") baseScore = 340;
      else if (!inDeleteConfirmModal && allowPre && preConfirmLabels.has(lbl)) baseScore = 260;
      else continue;

      let score = baseScore;
      const inDialog = Boolean(node.closest && node.closest('[role="dialog"], [aria-modal="true"]'));
      if (inDialog) score += 200;

      const tag = (node.tagName || "").toUpperCase();
      const role = (node.getAttribute("role") || "").toLowerCase();
      if (
        tag === "BUTTON" ||
        tag === "A" ||
        role === "button" ||
        role === "link" ||
        node.getAttribute("tabindex") === "0"
      ) {
        score += 120;
      }

      if (isUnoccluded(node)) score += 90;
      const rect = getEffectiveRect(node);
      if (rect.width >= 80 && rect.height >= 28 && rect.height <= 120) score += 40;

      const wrapper = node.closest && node.closest(interactiveQuery);
      if (wrapper === node) score += 25;

      scored.push({ node, score, lbl, inDialog });
    }

    if (scored.length === 0) {
      return { clicked: false, inDeleteConfirmModal };
    }

    scored.sort((a, b) => b.score - a.score);
    const chosen = scored[0];
    const wrapper = chosen.node.closest && chosen.node.closest(interactiveQuery);
    let clickable = chosen.node;
    if (wrapper && wrapper !== chosen.node) {
      const wRect = getEffectiveRect(wrapper);
      if (wRect && wRect.height <= 120 && getLabel(wrapper).length <= 35) {
        clickable = wrapper;
      }
    }

    if (typeof clickable.scrollIntoView === "function") {
      clickable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (typeof clickable.focus === "function") {
      clickable.focus();
    }

    const rect = getEffectiveRect(clickable);
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    try {
      if (overlayHost) overlayHost.style.display = "none";
      let dispatchTarget = clickable;
      if (typeof document.elementFromPoint === "function") {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && (clickable.contains(hit) || hit === clickable)) {
          dispatchTarget = hit;
        }
      }

      const baseInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: cx,
        clientY: cy,
        button: 0,
        detail: 1,
        which: 1,
      };
      try {
        dispatchTarget.dispatchEvent(
          new PointerEvent("pointerover", { ...baseInit, pointerId: 1, pointerType: "mouse", isPrimary: true })
        );
      } catch {}
      dispatchTarget.dispatchEvent(new MouseEvent("mouseover", baseInit));
      try {
        dispatchTarget.dispatchEvent(
          new PointerEvent("pointerdown", { ...baseInit, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true })
        );
      } catch {}
      dispatchTarget.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));
      try {
        dispatchTarget.dispatchEvent(
          new PointerEvent("pointerup", { ...baseInit, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true })
        );
      } catch {}
      dispatchTarget.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));

      clickable.click();
    } finally {
      if (overlayHost) overlayHost.style.display = prevDisplay;
    }

    return {
      clicked: true,
      label: chosen.lbl,
      inDialog: chosen.inDialog || inDeleteConfirmModal,
      inDeleteConfirmModal,
    };
  };

  try {
    const res = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: runner,
        args: [allowPreConfirm],
      }),
      2500,
      null
    );
    const out = res && res[0] && res[0].result;
    if (out && out.clicked) {
      return out;
    }
    if (out && out.inDeleteConfirmModal) {
      return out;
    }
  } catch {}

  try {
    const allRes = await executeInAllFrames(tabId, runner, [allowPreConfirm], {
      acceptResult: (r) => Boolean(r && r.clicked),
    });
    if (Array.isArray(allRes)) {
      const hit = allRes.find((r) => r && r.result && r.result.clicked);
      if (hit && hit.result) return hit.result;
      const modalState = allRes.find((r) => r && r.result && r.result.inDeleteConfirmModal);
      if (modalState && modalState.result) return modalState.result;
    }
  } catch {}

  return { clicked: false, inDeleteConfirmModal: false };
}

if (typeof globalThis !== "undefined") {
  globalThis.isSupportedOverlayUrl = isSupportedOverlayUrl;
  globalThis.isMetaQuestUrl = isMetaQuestUrl;
  globalThis.ExtensionHelpers = {
    delay,
    interruptibleDelay,
    withTimeout,
    findByText,
    isSupportedOverlayUrl,
    isMetaQuestUrl,
    waitForTabComplete,
    findTargetWebTab,
    syncActiveTabId,
    getTabUrl,
    navigateAndWait,
    scrollSearchContainers,
    waitForElement,
    readInputValues,
    fillInput,
    fillInputNearLabel,
    focusAndFillContactEmailInput,
    fillDobFields,
    findAndFillPasswordReactSafe,
    checkDobContinueConditions,
    fillOtpCode,
    fillDetailsNameAndReadUsername,
    getMuseVerificationState,
    getMuseEmailScreenState,
    inspectTabHealth,
    recoverFromNetworkOrLoading,
    clickWelcomeMuseProfile,
    clickCheckpointMenuAndLogout,
    clickAccountsCenterAccountCard,
    get2faLandingState,
    get2faSetupScreenState,
    uploadSelfiePhoto,
    extract2faSecretKey,
    getContactPhoneSubmitState,
    detectRateLimitOrBlock,
    clearCookiesForTargetDomains,
    clearPageStorage,
    applySessionNetworkProfile,
    warmUpAndVerifySessionCookies,
    selectPhoneCountryOnPage,
    clickDeleteEmailConfirmButton,
    clickElement,
    sendLog,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = globalThis.ExtensionHelpers;
}
