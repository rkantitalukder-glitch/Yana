importScripts("mail.js", "totp.js", "xlsx.js", "helpers.js");

const WAITS = {
  short: 25,
  medium: 60,
  long: 220,
  pageLoad: 120,
  inputSettle: 45,
  stepPause: 5,
  pollElement: 11000,
  longPoll: 16000,
  mailPoll: 22000,
  codeTimeout: 120000,
  captchaTimeout: 120000,
  cooldownMinMs: 40,
  cooldownMaxMs: 85,
  rateLimitBaseCooldownMs: 25000,
  rateLimitMaxCooldownMs: 90000,
  navStaggerMinMs: 0,
  navStaggerMaxMs: 0,
  passwordHideWaitMs: 2600,
  sessionWarmupMs: 50,
};

const META_FAST = {
  short: 12,
  medium: 25,
  pageLoad: 15,
  inputSettle: 15,
  verifyDelayMs: 45,
  transitionWait: 550,
};

const MAX_STEP_RETRIES = 2;
const MAX_PASSWORD_HIDE_RESETS = 3;
const MUSE_ACCESS_URL = "https://muse.ai/access";
const TWO_FACTOR_URL = "https://accountscenter.meta.com/password_and_security/two_factor";
const CONTACT_POINTS_URL = "https://accountscenter.meta.com/youraccount/contact_points/";

const globalState = {
  isRunning: false,
  taskCount: 0,
  currentStep: "idle",
};

let currentTabId = null;
let currentInitialGmail = "";
let currentEmail = "";
let currentEmailToken = "";
let currentAccountPassword = "";
let currentUsername = "";
let currentDob = { month: 6, day: 15, year: 1999 };
let currentPhone2fa = "";
let currentTwoFaKey = "";
let currentCountryCode = "US";

const COUNTRY_2FA_CONFIGS = {
  US: {
    code: "US",
    name: "United States",
    dialCode: "+1",
    searchTerm: "United States",
  },
  CA: {
    code: "CA",
    name: "Canada",
    dialCode: "+1",
    searchTerm: "Canada",
  },
  BD: {
    code: "BD",
    name: "Bangladesh",
    dialCode: "+880",
    searchTerm: "Bangladesh",
  },
  JP: {
    code: "JP",
    name: "Japan",
    dialCode: "+81",
    searchTerm: "Japan",
  },
};

function normalizeCountryCode(code) {
  const upper = String(code || "").trim().toUpperCase();
  return COUNTRY_2FA_CONFIGS[upper] ? upper : "US";
}

async function resolveConfiguredCountry(ctx) {
  try {
    const stored = await chrome.storage.local.get(["selectedCountry"]);
    if (stored && typeof stored.selectedCountry === "string" && stored.selectedCountry.trim()) {
      currentCountryCode = normalizeCountryCode(stored.selectedCountry);
    }
  } catch {}
  const resolved = normalizeCountryCode((ctx && ctx.countryCode) || currentCountryCode);
  currentCountryCode = resolved;
  if (ctx) ctx.countryCode = resolved;
  return resolved;
}

function generatePhoneNumberForCountry(countryCode) {
  const code = normalizeCountryCode(countryCode);
  if (code === "US") {
    const usAreaCodes = [
      "201", "202", "206", "212", "213", "214", "305", "310", "312", "347",
      "404", "415", "469", "512", "617", "646", "702", "713", "718", "818",
      "917", "929",
    ];
    const area = usAreaCodes[randomInt(0, usAreaCodes.length - 1)];
    let exchange = `${randomInt(2, 9)}${randomInt(0, 9)}${randomInt(0, 9)}`;
    if (exchange === "555" || exchange.endsWith("11")) {
      exchange = `${randomInt(2, 9)}${randomInt(2, 8)}${randomInt(2, 9)}`;
    }
    const subscriber = String(randomInt(1000, 9999));
    return `${area}${exchange}${subscriber}`;
  }
  if (code === "CA") {
    const caAreaCodes = [
      "416", "437", "647", "514", "438", "604", "778", "403", "587", "613",
      "905", "289", "519", "204", "306", "902",
    ];
    const area = caAreaCodes[randomInt(0, caAreaCodes.length - 1)];
    let exchange = `${randomInt(2, 9)}${randomInt(0, 9)}${randomInt(0, 9)}`;
    if (exchange === "555" || exchange.endsWith("11")) {
      exchange = `${randomInt(2, 9)}${randomInt(2, 8)}${randomInt(2, 9)}`;
    }
    const subscriber = String(randomInt(1000, 9999));
    return `${area}${exchange}${subscriber}`;
  }
  if (code === "JP") {
    const jpPrefixes = ["90", "80", "70"];
    const prefix = jpPrefixes[randomInt(0, jpPrefixes.length - 1)];
    return `${prefix}${randomInt(10000000, 99999999)}`;
  }
  return `019${randomInt(10000000, 99999999)}`;
}

const STEPS = [
  "open_meta",
  "click_login",
  "click_mobile_option",
  "fill_random_gmail",
  "click_continue_meta",
  "fill_dob_password",
  "click_continue_meta2",
  "fill_username",
  "click_continue_meta3",
  "meta_otp_switch_tempmail",
  "open_muse",
  "fill_muse_email",
  "click_continue_muse",
  "fill_muse_code",
  "handle_verification_and_selfie",
  "waitlist_check",
  "open_2fa_url",
  "click_get_started",
  "click_sms_whatsapp",
  "click_continue_2fa",
  "fill_phone_2fa",
  "click_next_2fa",
  "open_contact_points",
  "click_add_contact",
  "click_add_mobile",
  "fill_phone_contact",
  "open_2fa_auth_url",
  "setup_2fa_authenticator",
  "open_contact_points_delete",
  "delete_contact_email",
  "save_credentials",
  "clear_and_next",
];

const logHistory = [];
const MAX_LOGS = 100;
let logSeq = 0;
let activeRunToken = 0;

globalThis.__isAutomationAborted = () => !globalState.isRunning;

function formatTime() {
  return new Date().toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function recordAndSendLog(message) {
  const text = String(message);
  console.log(`[Meta AI Auto Task] [${globalState.currentStep}] ${text}`);

  const entry = {
    id: ++logSeq,
    timestamp: formatTime(),
    msg: text,
    message: text,
  };

  logHistory.push(entry);
  if (logHistory.length > MAX_LOGS) {
    logHistory.shift();
  }

  chrome.storage.local
    .set({ recentLogs: logHistory.slice(-12) })
    .catch(() => {});

  const payload = {
    type: "log",
    id: entry.id,
    timestamp: entry.timestamp,
    msg: entry.msg,
    message: entry.message,
    state: { ...globalState },
  };

  chrome.runtime.sendMessage(payload).catch(() => {});

  if (currentTabId && chrome.tabs && typeof chrome.tabs.sendMessage === "function") {
    chrome.tabs.sendMessage(currentTabId, payload).catch(() => {});
  }
}

globalThis.__recordAndSendLog = recordAndSendLog;

let lastSessionSaveAt = 0;

function broadcastState(forceSessionPersist = false) {
  const snapshot = { ...globalState };
  chrome.storage.local.set({ state: snapshot }).catch(() => {});

  const now = Date.now();
  if (forceSessionPersist || (globalState.isRunning && now - lastSessionSaveAt >= 1200)) {
    lastSessionSaveAt = now;
    persistWorkerSession(globalState.isRunning, !globalState.isRunning).catch(() => {});
  }

  chrome.runtime
    .sendMessage({
      type: "step",
      name: snapshot.currentStep,
    })
    .catch(() => {});

  chrome.runtime
    .sendMessage({
      type: "count",
      val: snapshot.taskCount,
    })
    .catch(() => {});

  const statePayload = {
    type: "stateUpdate",
    state: snapshot,
  };

  chrome.runtime.sendMessage(statePayload).catch(() => {});

  if (currentTabId && chrome.tabs && typeof chrome.tabs.sendMessage === "function") {
    chrome.tabs.sendMessage(currentTabId, statePayload).catch(() => {});
  }
}

function waitTick(ms = WAITS.short) {
  if (typeof interruptibleDelay === "function") {
    return interruptibleDelay(ms);
  }
  return new Promise((resolve) => setTimeout(() => resolve(true), ms));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

async function interruptibleSleep(ms, runToken, countdownPrefix = "") {
  const total = Math.max(0, Number(ms) || 0);
  if (total === 0) return true;
  const endAt = Date.now() + total;
  let lastSecShown = -1;

  while (Date.now() < endAt) {
    if (!globalState.isRunning || activeRunToken !== runToken) {
      return false;
    }
    const remMs = endAt - Date.now();
    if (countdownPrefix) {
      const remSec = Math.max(1, Math.ceil(remMs / 1000));
      if (remSec !== lastSecShown) {
        lastSecShown = remSec;
        globalState.currentStep = `${countdownPrefix} (${remSec}s)`;
        broadcastState();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remMs)));
  }
  return globalState.isRunning && activeRunToken === runToken;
}

async function ensureOverlayInjected(tabId) {
  if (!tabId || !chrome.scripting || typeof chrome.scripting.executeScript !== "function") {
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["overlay.js"],
    });
  } catch {}
}

async function checkAndThrowIfAccessDenied(tabId) {
  if (!tabId || typeof detectRateLimitOrBlock !== "function") return;
  const status = await detectRateLimitOrBlock(tabId).catch(() => null);
  if (status && status.accessDenied) {
    throw new Error(`ACCESS_DENIED_RESET:${status.reason || "access denied"}`);
  }
}

async function syncAndWaitForScreen(ctx, targets, timeoutMs, errorMessage, syncOptions = {}) {
  if (ctx.runToken && activeRunToken !== ctx.runToken) throw new Error("Aborted");
  if (!globalState.isRunning && ctx.runToken) throw new Error("Aborted");

  const activeId = await syncActiveTabId(ctx.tabId, {
    stickToPreferred: syncOptions.stickToPreferred !== undefined ? syncOptions.stickToPreferred : true,
    ...syncOptions,
  });
  if (activeId) {
    ctx.tabId = activeId;
    currentTabId = activeId;
  }

  const quickFound = await waitForElement(ctx.tabId, targets, 60, { autoScroll: false });
  if (quickFound) {
    return quickFound;
  }

  await waitForTabComplete(ctx.tabId, Math.min(timeoutMs, 4000));
  await checkAndThrowIfAccessDenied(ctx.tabId);

  let found = await waitForElement(ctx.tabId, targets, timeoutMs);
  if (!found && typeof inspectTabHealth === "function" && typeof recoverFromNetworkOrLoading === "function") {
    const health = await inspectTabHealth(ctx.tabId);
    if (health.isNetworkError || health.isOffline || health.isLoading || health.isBlankShell) {
      await recoverFromNetworkOrLoading(ctx.tabId);
      found = await waitForElement(ctx.tabId, targets, Math.min(timeoutMs, 8000));
    }
  }
  if (!found) {
    await checkAndThrowIfAccessDenied(ctx.tabId);
    throw new Error(errorMessage);
  }
  return found;
}

async function waitForTransitionOrScreen(
  ctx,
  previousUrl,
  nextTargets,
  timeoutMs = 1000,
  syncOptions = {}
) {
  const deadline = Date.now() + Math.max(120, timeoutMs);
  while (Date.now() < deadline) {
    if (ctx.runToken && activeRunToken !== ctx.runToken) throw new Error("Aborted");
    if (!globalState.isRunning && ctx.runToken) throw new Error("Aborted");

    const activeId = await syncActiveTabId(ctx.tabId, {
      stickToPreferred: syncOptions.stickToPreferred !== undefined ? syncOptions.stickToPreferred : true,
      ...syncOptions,
    });
    if (activeId && activeId !== ctx.tabId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
      return { kind: "tab_switched", tabId: activeId, url: await getTabUrl(activeId) };
    }

    const curUrl = await getTabUrl(ctx.tabId);
    if (previousUrl && curUrl && curUrl !== previousUrl && !isPlainMetaLandingUrl(curUrl)) {
      await checkAndThrowIfAccessDenied(ctx.tabId);
      return { kind: "url_changed", tabId: ctx.tabId, url: curUrl };
    }

    const hit = await waitForElement(ctx.tabId, nextTargets, 45);
    if (hit) {
      return { kind: "screen_matched", matched: hit, tabId: ctx.tabId, url: curUrl };
    }

    await checkAndThrowIfAccessDenied(ctx.tabId);
    await waitTick(25);
  }
  return null;
}

function resetCycleContext(ctx, preservePasswordHideCount = false) {
  currentInitialGmail = "";
  currentEmail = "";
  currentEmailToken = "";
  currentUsername = "";
  currentPhone2fa = "";
  currentTwoFaKey = "";
  if (ctx) {
    ctx.initialGmail = "";
    ctx.gmailGeneratedInCycle = false;
    ctx.email = "";
    ctx.token = "";
    ctx.emailGeneratedInCycle = false;
    ctx.username = "";
    ctx.displayName = "";
    ctx.museOtpCode = "";
    ctx.triedMuseCodes = [];
    ctx.museMailExcludeIds = [];
    ctx.phone2fa = "";
    ctx.phone2faNational = "";
    ctx.phone2faCountry = "";
    ctx.twoFaKey = "";
    ctx.dob = null;
    ctx.preMuseMailIds = null;
    ctx.passwordFilledOnDob = false;
    ctx.sessionPrepared = false;
    if (!preservePasswordHideCount) {
      ctx.passwordHideResets = 0;
    }
  }
}

let lastMetaLaunchAt = 0;

async function waitMetaLaunchStagger() {
  if (lastMetaLaunchAt > 0 && WAITS.navStaggerMaxMs > 0) {
    const targetGap = randomInt(WAITS.navStaggerMinMs, WAITS.navStaggerMaxMs);
    const elapsed = Date.now() - lastMetaLaunchAt;
    if (elapsed < targetGap) {
      await waitTick(targetGap - elapsed);
    }
  }
  lastMetaLaunchAt = Date.now();
}

async function resetMetaCookiesAndStorage(ctx, triggerReload = false) {
  await clearBrowserSession(ctx, { silent: true });
  if (ctx) {
    ctx.initialGmail = "";
    ctx.gmailGeneratedInCycle = false;
    ctx.email = "";
    ctx.token = "";
    ctx.emailGeneratedInCycle = false;
    ctx.preMuseMailIds = null;
    ctx.passwordFilledOnDob = false;
    ctx.isStandaloneDobPage = false;
    ctx.sessionPrepared = false;
    ctx.twoFaKey = "";
  }
  currentInitialGmail = "";
  currentEmail = "";
  currentEmailToken = "";
  currentTwoFaKey = "";

  if (triggerReload) {
    await prepareFreshBrowserSession(ctx);
    await waitMetaLaunchStagger();
    const nav = await navigateAndWait(
      "https://www.meta.ai/",
      META_FAST.pageLoad,
      ctx ? ctx.tabId : null
    );
    currentTabId = nav.tabId;
    if (ctx) ctx.tabId = nav.tabId;
    ensureOverlayInjected(nav.tabId);
    await waitForElement(
      nav.tabId,
      ["Log in", "Login", "Sign in", 'a[href*="auth.meta.com"]', "Sign up"],
      WAITS.pollElement
    ).catch(() => null);
    if (typeof warmUpAndVerifySessionCookies === "function") {
      await warmUpAndVerifySessionCookies(nav.tabId, WAITS.sessionWarmupMs).catch(() => null);
    }
  }
}

async function prepareFreshBrowserSession(ctx) {
  if (typeof applySessionNetworkProfile === "function") {
    await applySessionNetworkProfile(true);
  }
  if (ctx) {
    ctx.sessionPrepared = true;
  }
  return true;
}

const META_ORIGIN_LIST = [
  "https://www.meta.ai",
  "https://meta.ai",
  "https://auth.meta.com",
  "https://accountscenter.meta.com",
  "https://meta.com",
  "https://www.meta.com",
  "https://muse.ai",
  "https://www.facebook.com",
  "https://m.facebook.com",
  "https://facebook.com",
  "https://www.instagram.com",
  "https://instagram.com",
];

async function clearBrowserSession(ctx, options = {}) {
  const silent = Boolean(options && options.silent);
  const raceTimeout = (promise, ms) =>
    Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
    ]);

  if (ctx && ctx.tabId && typeof clearPageStorage === "function") {
    await clearPageStorage(ctx.tabId).catch(() => {});
  }

  if (typeof clearCookiesForTargetDomains === "function") {
    try {
      await clearCookiesForTargetDomains();
    } catch {}
  }

  if (chrome.browsingData) {
    if (typeof chrome.browsingData.removeOrigins === "function") {
      try {
        await raceTimeout(
          chrome.browsingData.removeOrigins(
            { origins: META_ORIGIN_LIST },
            {
              cookies: true,
              cacheStorage: true,
              localStorage: true,
              indexedDB: true,
              serviceWorkers: true,
              webSQL: true,
              fileSystems: true,
            }
          ),
          2500
        );
      } catch {}
    }

    if (typeof chrome.browsingData.remove === "function") {
      try {
        await raceTimeout(
          chrome.browsingData.remove(
            { originTypes: { unprotectedWeb: true } },
            {
              cookies: true,
              cache: true,
              cacheStorage: true,
              localStorage: true,
              indexedDB: true,
              serviceWorkers: true,
              webSQL: true,
              fileSystems: true,
              formData: true,
            }
          ),
          2500
        );
        if (!silent) sendLog("Hard-wiped cookies, cache, IndexedDB, and service workers.");
      } catch {
        try {
          await raceTimeout(
            chrome.browsingData.remove(
              { originTypes: { unprotectedWeb: true } },
              { cookies: true, cache: true }
            ),
            2000
          );
          if (!silent) sendLog("Cleared cookies and cache via browsingData.");
        } catch {}
      }
    }
  }

  if (typeof clearCookiesForTargetDomains === "function") {
    try {
      await clearCookiesForTargetDomains();
    } catch {}
  }

  if (ctx && ctx.tabId) {
    try {
      await withTimeout(chrome.tabs.update(ctx.tabId, { url: "about:blank" }), 2000, null);
      await waitTick(20);
    } catch {
      ctx.tabId = null;
      currentTabId = null;
    }
  }

  if (ctx) {
    ctx.sessionPrepared = false;
  }
}

async function snapshotTabIds() {
  try {
    const all = await withTimeout(chrome.tabs.query({}), 1500, []);
    if (Array.isArray(all)) {
      return new Set(all.map((t) => t && t.id).filter((id) => id !== undefined));
    }
  } catch {}
  return new Set();
}

// Step 1: open_meta
async function stepOpenMeta(ctx) {
  const prevTabId = ctx ? ctx.tabId : null;
  const preserveHideCount = Boolean(ctx && ctx.preservingPasswordHideCount);
  if (ctx) ctx.preservingPasswordHideCount = false;
  resetCycleContext(ctx, preserveHideCount);
  if (ctx) ctx.isStandaloneDobPage = false;
  if (prevTabId) ctx.tabId = prevTabId;

  await waitMetaLaunchStagger();
  if (ctx) ctx.hasOpenedMetaOnce = true;

  if (!ctx.sessionPrepared) {
    await clearBrowserSession(ctx, { silent: true });
    await prepareFreshBrowserSession(ctx);
  }

  sendLog("Opening https://www.meta.ai/ (clean session)...");

  for (let loadTry = 0; loadTry < 2; loadTry++) {
    const { tabId, url } = await navigateAndWait(
      "https://www.meta.ai/",
      META_FAST.pageLoad,
      ctx.tabId
    );
    currentTabId = tabId;
    ctx.tabId = tabId;

    ensureOverlayInjected(tabId);

    if (typeof inspectTabHealth === "function" && typeof recoverFromNetworkOrLoading === "function") {
      const health = await inspectTabHealth(ctx.tabId);
      if (health.isNetworkError || health.isOffline || health.isBlankShell) {
        await recoverFromNetworkOrLoading(ctx.tabId, { fallbackUrl: "https://www.meta.ai/" });
      }
    }

    const ready = await waitForElement(
      ctx.tabId,
      [
        "Log in",
        "Login",
        "Sign in",
        'a[href*="auth.meta.com"]',
        'a[href*="login"]',
        "Sign up",
      ],
      loadTry === 0 ? 4500 : WAITS.pollElement
    );

    if (ready) {
      if (typeof warmUpAndVerifySessionCookies === "function") {
        await warmUpAndVerifySessionCookies(ctx.tabId, WAITS.sessionWarmupMs).catch(() => null);
      }
      sendLog(`Loaded meta.ai in tab ${tabId} (${ready}).`);
      return;
    }

    if (loadTry === 0) {
      sendLog("Meta AI rendered without Log in control; resetting session...");
      await clearBrowserSession(ctx, { silent: true });
      await prepareFreshBrowserSession(ctx);
      continue;
    }

    throw new Error(`meta.ai Log in / Sign up controls did not render (url: ${url})`);
  }
}

function isRealAuthHref(href) {
  if (!href || !/^https?:\/\//i.test(href)) return false;
  const lower = href.toLowerCase();
  if (/^https?:\/\/(www\.)?meta\.ai\/?(\?.*)?(#.*)?$/i.test(href)) {
    return false;
  }
  return (
    lower.includes("auth.meta.com") ||
    lower.includes("facebook.com/login") ||
    lower.includes("/login") ||
    lower.includes("oauth")
  );
}

function isPlainMetaLandingUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (host === "meta.ai" || host === "www.meta.ai") && !parsed.pathname.includes("login");
  } catch {
    return /^https?:\/\/(www\.)?meta\.ai\/?(\?.*)?(#.*)?$/i.test(String(url));
  }
}

// Step 2: click_login
async function stepClickLogin(ctx) {
  sendLog("Searching for visible Login button...");
  const loginTargets = [
    'a[href*="auth.meta.com"]',
    'button[data-testid*="login" i]',
    'button[aria-label*="Log in" i]',
    '[role="button"][aria-label*="Log in" i]',
    '[role="link"][aria-label*="Log in" i]',
    "Log in",
    "Login",
    "Sign in",
    'a[href*="login"]',
  ];

  const nextScreenTargets = [
    "Use mobile number or email address",
    "Use mobile number or email",
    "What's your mobile number or email address?",
    "Mobile number or email address",
    "Continue with mobile number or email",
    "Sign up with mobile number or email",
    "Continue with email",
    "Sign up with email",
    "Log in with email",
    "Sign in with email",
    "Use email address",
    "Use email",
    "Enter your email",
    "Email address",
    "Continue with Facebook",
    "Continue with Instagram",
    "Continue with Google",
    "Continue as",
    "Log in or sign up",
    "Log in to Meta AI",
    "Log in or create an account",
    "Create a Meta account",
    "Create an account",
    "Meta account",
    "Get started on Meta AI",
    "We'll create your Meta account",
    'input[type="email"]',
    'input[name="email"]',
    'input[autocomplete="email"]',
    'input[autocomplete="username"]',
    'input[aria-label*="mobile number or email" i]',
    'input[placeholder*="mobile number or email" i]',
    'input[aria-label*="email" i]',
    'input[placeholder*="email" i]',
  ];

  for (let loginAttempt = 0; loginAttempt < 3; loginAttempt++) {
    const preSyncId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (preSyncId) {
      ctx.tabId = preSyncId;
      currentTabId = preSyncId;
    }

    const alreadyOpen = await waitForElement(ctx.tabId, nextScreenTargets, 120);
    if (alreadyOpen) {
      sendLog(`Login screen detected (${alreadyOpen}).`);
      return;
    }

    const matched = await waitForElement(ctx.tabId, loginTargets, WAITS.pollElement);
    if (!matched) {
      throw new Error("Visible Login button not found on meta.ai");
    }

    const knownTabIdsBeforeClick = await snapshotTabIds();
    const preClickUrl = await getTabUrl(ctx.tabId);

    const clickInfo = await clickElement(ctx.tabId, [
      'a[href*="auth.meta.com"]',
      'button[data-testid*="login" i]',
      'button[aria-label*="Log in" i]',
      '[role="button"][aria-label*="Log in" i]',
      '[role="link"][aria-label*="Log in" i]',
      "Log in",
      matched,
      "Login",
      "Sign in",
      'a[href*="login"]',
    ]);
    sendLog(`Clicked Login button (${matched}).`);

    let transition = await waitForTransitionOrScreen(
      ctx,
      preClickUrl,
      nextScreenTargets,
      META_FAST.transitionWait,
      { allowChildAuthSwitch: true, knownTabIds: knownTabIdsBeforeClick }
    );

    if (transition && transition.kind === "screen_matched") {
      sendLog(`Login screen detected (${transition.matched}).`);
      return;
    }

    let afterUrl = await getTabUrl(ctx.tabId);

    if (isPlainMetaLandingUrl(afterUrl)) {
      const retryClick = await clickElement(
        ctx.tabId,
        [
          'a[href*="auth.meta.com"]',
          'button[aria-label*="Log in" i]',
          '[role="button"][aria-label*="Log in" i]',
          '[role="link"][aria-label*="Log in" i]',
          "Log in",
          matched,
        ],
        900
      ).catch(() => null);

      if (retryClick) {
        transition = await waitForTransitionOrScreen(
          ctx,
          preClickUrl,
          nextScreenTargets,
          META_FAST.transitionWait,
          { allowChildAuthSwitch: true, knownTabIds: knownTabIdsBeforeClick }
        );
        if (transition && transition.kind === "screen_matched") {
          sendLog(`Login screen detected (${transition.matched}).`);
          return;
        }
        afterUrl = await getTabUrl(ctx.tabId);
      }

      const fallbackHref = (retryClick && retryClick.href) || clickInfo.href;
      if (isRealAuthHref(fallbackHref) && isPlainMetaLandingUrl(afterUrl)) {
        sendLog(`Following auth login URL directly: ${fallbackHref}`);
        const nav = await navigateAndWait(fallbackHref, 80, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
        afterUrl = await getTabUrl(ctx.tabId);
      }
    }

    await waitForTabComplete(ctx.tabId, WAITS.pollElement);
    const activeId = await syncActiveTabId(ctx.tabId, {
      allowChildAuthSwitch: true,
      knownTabIds: knownTabIdsBeforeClick,
    });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }
    afterUrl = await getTabUrl(ctx.tabId);

    const nextScreen = await waitForElement(ctx.tabId, nextScreenTargets, 2200);
    if (nextScreen) {
      sendLog(`Login screen detected (${nextScreen}).`);
      return;
    }

    if (isPlainMetaLandingUrl(afterUrl)) {
      if (loginAttempt < 2) {
        sendLog(`Login bounced back to meta.ai; resetting session (${loginAttempt + 1}/2)...`);
        await resetMetaCookiesAndStorage(ctx, true);
        continue;
      }
    } else if (/auth\.meta\.com|facebook\.com/i.test(afterUrl)) {
      const lateScreen = await waitForElement(ctx.tabId, nextScreenTargets, WAITS.pollElement);
      if (lateScreen) {
        sendLog(`Login screen detected (${lateScreen}).`);
        return;
      }
    }
  }

  throw new Error("Login click kept returning to meta.ai without opening auth screen");
}

// Step 3: click_mobile_option
async function stepClickMobileOption(ctx) {
  const alreadyOnInput = await waitForElement(
    ctx.tabId,
    [
      "What's your mobile number or email address?",
      'input[aria-label*="mobile number or email" i]',
      'input[placeholder*="mobile number or email" i]',
      'input[type="email"]',
      'input[name="email"]',
      'input[autocomplete="email"]',
    ],
    200
  );
  if (alreadyOnInput) {
    sendLog(`Already on email input screen (${alreadyOnInput}).`);
    return;
  }

  const targets = [
    "Use mobile number or email address",
    "Use mobile number or email",
    "Continue with mobile number or email address",
    "Continue with mobile number or email",
    "Sign up with mobile number or email",
    "Sign up with email address",
    "Sign up with email",
    "Continue with email",
    "Log in with email",
    "Sign in with email",
    "Use email address",
    "Use email",
    "Use phone or email",
    "Continue with phone or email",
    "Email or mobile number",
    'a[href*="mobile" i]',
    'a[href*="email" i]',
  ];
  const matched = await waitForElement(ctx.tabId, targets, WAITS.pollElement);
  if (!matched) {
    throw new Error('Option not found: "Use mobile number or email address"');
  }

  await clickElement(ctx.tabId, matched);
  await waitTick(META_FAST.short);

  await syncAndWaitForScreen(
    ctx,
    [
      "What's your mobile number or email address?",
      'input[aria-label*="mobile number or email" i]',
      'input[placeholder*="mobile number or email" i]',
      'input[type="email"]',
      'input[name="email"]',
      'input[autocomplete="email"]',
      'input[type="text"]',
      'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"])',
    ],
    WAITS.pollElement,
    "Email input screen did not open after clicking mobile/email option"
  );
  sendLog(`Selected "${matched}".`);
}

const EMAIL_INPUT_SELECTORS = [
  'input[aria-label*="mobile number or email" i]',
  'input[placeholder*="mobile number or email" i]',
  'input[aria-label*="mobile number" i]',
  'input[placeholder*="mobile number" i]',
  'input[type="email"]',
  'input[inputmode="email"]',
  'input[name="email"]',
  'input[aria-label*="email" i]',
  'input[placeholder*="email" i]',
  'input[name*="contact" i]',
  'input[autocomplete="email"]',
  'input[autocomplete="username"]',
  'textarea[placeholder*="mobile number or email" i]',
  '[role="textbox"][aria-label*="mobile" i]',
  '[role="textbox"][aria-label*="email" i]',
  'input[type="text"]:not([autocomplete="one-time-code"]):not([maxlength="1"]):not([maxlength="6"]):not([name*="code" i]):not([aria-label*="code" i]):not([placeholder*="code" i]):not([name*="otp" i]):not([aria-label*="otp" i]):not([placeholder*="otp" i]):not([inputmode="numeric"])',
  'input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([autocomplete="one-time-code"]):not([maxlength="1"]):not([maxlength="6"]):not([name*="code" i]):not([aria-label*="code" i]):not([placeholder*="code" i]):not([name*="otp" i]):not([aria-label*="otp" i]):not([placeholder*="otp" i])',
];

const CODE_SCREEN_TARGETS = [
  "Enter your code to sign up",
  "Enter your code",
  "Enter confirmation code",
  "Enter the confirmation code",
  "Enter the 6-digit code",
  "Check your email",
  "We sent a code",
  "Security code",
  "Edit mobile number or email",
  "Edit Mobile Number or Email",
  "Confirm your account",
  "Confirm Your account",
  'input[autocomplete="one-time-code"]',
  'input[maxlength="1"]',
  'input[maxlength="6"]',
  'input[name*="code" i]',
  'input[aria-label*="code" i]',
  'input[placeholder*="code" i]',
  'input[name*="otp" i]',
  'input[aria-label*="otp" i]',
];

async function isOnEmailScreen(tabId) {
  const hasEmailInput = Boolean(await waitForElement(tabId, EMAIL_INPUT_SELECTORS, 300));
  if (!hasEmailInput) {
    return false;
  }

  const hasExplicitEmail = Boolean(
    await waitForElement(tabId, EMAIL_INPUT_SELECTORS.slice(0, -2), 150)
  );
  if (hasExplicitEmail) {
    return true;
  }

  const onCodeScreen = Boolean(await waitForElement(tabId, CODE_SCREEN_TARGETS, 150));
  return !onCodeScreen;
}

async function ensureEmailSeated(
  tabId,
  email,
  labelHint = "Mobile number or email",
  options = {}
) {
  const emailCombinedSelector = EMAIL_INPUT_SELECTORS.slice(0, -2).join(", ");
  const waitTimeoutMs = Math.min(WAITS.pollElement || 10000, 10000);
  const verifyDelayMs = Number.isFinite(options.verifyDelayMs)
    ? options.verifyDelayMs
    : META_FAST.verifyDelayMs;
  const settleDelayMs = Number.isFinite(options.settleDelayMs) ? options.settleDelayMs : 25;

  for (let pass = 0; pass < 3; pass++) {
    const codeCheck = await waitForElement(tabId, CODE_SCREEN_TARGETS, 80);
    if (codeCheck && !(await isOnEmailScreen(tabId))) {
      sendLog(`Transitioned to "${codeCheck}" screen; skipping further email fill.`);
      return true;
    }

    let filledViaResilient = false;
    let resilientValue = "";
    let verifiedDirect = false;
    const matchedSelector = await waitForElement(tabId, EMAIL_INPUT_SELECTORS, waitTimeoutMs);
    if (matchedSelector) {
      try {
        await fillInput(tabId, matchedSelector, email, {
          verifyDelayMs,
          maxFillAttempts: 4,
        });
        verifiedDirect = true;
      } catch (fillErr) {
        if (typeof focusAndFillContactEmailInput === "function") {
          resilientValue = await focusAndFillContactEmailInput(tabId, email, [
            "Mobile number or email",
            "Mobile number or email address",
            labelHint,
          ]);
          filledViaResilient = true;
        } else {
          throw fillErr;
        }
      }
    } else if (await isOnEmailScreen(tabId)) {
      try {
        await fillInputNearLabel(tabId, labelHint, emailCombinedSelector, email, {
          verifyDelayMs,
          maxFillAttempts: 4,
        });
        verifiedDirect = true;
      } catch (labelErr) {
        if (typeof focusAndFillContactEmailInput === "function") {
          resilientValue = await focusAndFillContactEmailInput(tabId, email, [
            "Mobile number or email",
            "Mobile number or email address",
            labelHint,
          ]);
          filledViaResilient = true;
        } else {
          throw labelErr;
        }
      }
    } else if (typeof focusAndFillContactEmailInput === "function") {
      try {
        resilientValue = await focusAndFillContactEmailInput(tabId, email, [
          "Mobile number or email",
          "Mobile number or email address",
          labelHint,
        ]);
        filledViaResilient = true;
      } catch {
        const lateCodeCheck = await waitForElement(tabId, CODE_SCREEN_TARGETS, 180);
        if (lateCodeCheck) {
          return true;
        }
        throw new Error("Email input field disappeared before filling");
      }
    } else {
      throw new Error("Email input field disappeared before filling");
    }

    if (verifiedDirect) {
      return true;
    }

    if (settleDelayMs > 0) {
      await waitTick(settleDelayMs);
    }
    const readValues = await readInputValues(tabId, EMAIL_INPUT_SELECTORS.join(", "));
    if (readValues.some((v) => v.trim() === String(email).trim())) {
      return true;
    }

    if (!filledViaResilient && typeof focusAndFillContactEmailInput === "function") {
      try {
        resilientValue = await focusAndFillContactEmailInput(tabId, email, [
          "Mobile number or email",
          "Mobile number or email address",
          labelHint,
        ]);
        filledViaResilient = true;
        await waitTick(settleDelayMs);
        const retryValues = await readInputValues(tabId, EMAIL_INPUT_SELECTORS.join(", "));
        if (retryValues.some((v) => v.trim() === String(email).trim())) {
          return true;
        }
      } catch {}
    }

    if (filledViaResilient && String(resilientValue || "").trim() === String(email).trim()) {
      return true;
    }

    const postCodeCheck = await waitForElement(tabId, CODE_SCREEN_TARGETS, 100);
    if (postCodeCheck && !(await isOnEmailScreen(tabId))) {
      return true;
    }
    sendLog("Email input cleared; re-filling...");
  }
  throw new Error("Email input kept clearing after multiple fill attempts");
}

// Step 1: fill_random_gmail (Start account creation with Random Gmail)
async function stepFillRandomGmail(ctx) {
  if (!ctx.initialGmail || !ctx.gmailGeneratedInCycle) {
    const gmail = generateRandomGmail();
    currentInitialGmail = gmail;
    ctx.initialGmail = gmail;
    ctx.gmailGeneratedInCycle = true;
    sendLog(`Step 1: Generated random Gmail: ${gmail}`);
  }

  const alreadyPastEmail = await waitForElement(
    ctx.tabId,
    ["Get started on Meta AI", 'input[type="password"]', ...CODE_SCREEN_TARGETS],
    120
  );
  if (alreadyPastEmail && !(await isOnEmailScreen(ctx.tabId))) {
    sendLog(`Already past email screen (${alreadyPastEmail}); skipping Gmail fill.`);
    return;
  }

  const matchedSelector = await waitForElement(
    ctx.tabId,
    EMAIL_INPUT_SELECTORS,
    WAITS.pollElement
  );
  if (!matchedSelector) {
    throw new Error("Email input field not found on Meta screen");
  }

  await ensureEmailSeated(ctx.tabId, ctx.initialGmail, "Mobile number or email address", {
    verifyDelayMs: META_FAST.verifyDelayMs,
    settleDelayMs: 15,
  });
  await waitTick(META_FAST.inputSettle);
  sendLog(`Started Meta signup with Random Gmail: ${ctx.initialGmail}`);
}

const PASSWORD_INPUT_SELECTORS = [
  'input[type="password"]',
  'input[name="password"]',
  'input[name*="pass" i]',
  'input[autocomplete="new-password"]',
  'input[autocomplete="current-password"]',
  'input[aria-label*="Password" i]',
  'input[placeholder*="Password" i]',
  'input[id*="pass" i]',
];

const META_DETAILS_OR_CONFIRM_TARGETS = [
  "Edit your Meta AI details",
  'input[name*="username" i]',
  'input[autocomplete="username"]',
  'input[aria-label*="Username" i]',
  'input[placeholder*="Username" i]',
  "Choose your username",
  "Create a username",
  "Confirm Your account",
  "Confirm your account",
];

async function resolveConfiguredPassword(ctx) {
  try {
    const stored = await chrome.storage.local.get(["accountPassword"]);
    if (stored && typeof stored.accountPassword === "string" && stored.accountPassword) {
      currentAccountPassword = stored.accountPassword;
    }
  } catch {}

  const passwordToUse = (ctx && ctx.password) || currentAccountPassword;
  if (!passwordToUse) {
    throw new Error("No account password provided. Enter a password in the popup.");
  }

  currentAccountPassword = passwordToUse;
  if (ctx) ctx.password = passwordToUse;
  return passwordToUse;
}

async function fillPasswordFieldIfVisible(ctx, waitMs = WAITS.passwordHideWaitMs) {
  const passwordToUse = await resolveConfiguredPassword(ctx);

  if (typeof findAndFillPasswordReactSafe === "function") {
    const res = await findAndFillPasswordReactSafe(ctx.tabId, passwordToUse, waitMs);
    if (res && res.found && res.filled) {
      await waitTick(META_FAST.inputSettle);
      return { filled: true, selector: "react-safe-password" };
    }
    return { filled: false, selector: null };
  }

  const matchedPassSelector = await waitForElement(
    ctx.tabId,
    PASSWORD_INPUT_SELECTORS,
    waitMs
  );
  if (matchedPassSelector) {
    await fillInput(ctx.tabId, matchedPassSelector, passwordToUse, {
      verifyDelayMs: META_FAST.verifyDelayMs,
    });
    await waitTick(META_FAST.inputSettle);
    return { filled: true, selector: matchedPassSelector };
  }
  return { filled: false, selector: null };
}

// Step 5: click_continue_meta
async function stepClickContinueMeta(ctx) {
  const nextScreenTargets = [
    "Get started on Meta AI",
    "We'll create your Meta account",
    "What's your birthday?",
    'select[aria-label*="Year" i]',
    'select[name*="year" i]',
    '[role="combobox"][aria-label*="Year" i]',
    'input[type="password"]',
    'input[autocomplete="new-password"]',
    "Create a password",
    ...CODE_SCREEN_TARGETS,
  ];

  const alreadyNext = await waitForElement(ctx.tabId, nextScreenTargets, 120);
  if (alreadyNext) {
    sendLog(`Already on "${alreadyNext}" screen.`);
    return;
  }

  for (let submitTry = 0; submitTry < 2; submitTry++) {
    if (await isOnEmailScreen(ctx.tabId)) {
      const targetEmail = ctx.initialGmail || ctx.email || "";
      const currentVals = await readInputValues(ctx.tabId, EMAIL_INPUT_SELECTORS.join(", "));
      if (!currentVals.some((v) => v.trim() === targetEmail.trim()) && targetEmail) {
        sendLog("Gmail cleared before Continue; re-filling...");
        await ensureEmailSeated(ctx.tabId, targetEmail, "Mobile number or email address", {
          verifyDelayMs: META_FAST.verifyDelayMs,
          settleDelayMs: 15,
        });
      }
    }

    const continueTargets = ["Continue", "Next", 'button[type="submit"]'];
    const continueBtn = await waitForElement(
      ctx.tabId,
      continueTargets,
      WAITS.pollElement
    );
    if (!continueBtn) {
      throw new Error('"Continue" button not found on email step');
    }
    await clickElement(ctx.tabId, continueTargets);

    const fastTransition = await waitForTransitionOrScreen(
      ctx,
      await getTabUrl(ctx.tabId),
      nextScreenTargets,
      META_FAST.transitionWait
    );
    if (fastTransition && fastTransition.kind === "screen_matched") {
      sendLog(`Reached "${fastTransition.matched}" screen.`);
      return;
    }

    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }
    await waitForTabComplete(ctx.tabId, WAITS.pollElement);

    const ready = await waitForElement(
      ctx.tabId,
      nextScreenTargets,
      submitTry === 0 ? 2800 : WAITS.longPoll
    );
    if (ready) {
      sendLog(`Reached "${ready}" screen.`);
      return;
    }
  }

  throw new Error('Timed out waiting for "Get started on Meta AI" or OTP step');
}

// Step 6: fill_dob_password
async function stepFillDobPassword(ctx) {
  if (!ctx.dob) {
    ctx.dob = {
      day: 15,
      month: 6,
      year: randomInt(1996, 2004),
    };
  }
  currentDob = ctx.dob;

  const alreadyPastDob = await waitForElement(
    ctx.tabId,
    [...META_DETAILS_OR_CONFIRM_TARGETS, ...CODE_SCREEN_TARGETS],
    120
  );
  if (alreadyPastDob) {
    sendLog(`Already past DOB/password screen (${alreadyPastDob}); skipping.`);
    return;
  }

  const dobTargets = [
    "Get started on Meta AI",
    "We'll create your Meta account",
    'select[aria-label*="Year" i]',
    'select[name*="year" i]',
    'input[aria-label*="Year" i]',
    '[role="combobox"][aria-label*="Year" i]',
    "Year",
    '[role="combobox"]',
    "select",
  ];

  const dobReady = await waitForElement(ctx.tabId, dobTargets, 2200);
  if (!dobReady) {
    const standalonePass = await fillPasswordFieldIfVisible(ctx, WAITS.passwordHideWaitMs);
    if (standalonePass.filled) {
      ctx.passwordFilledOnDob = true;
      sendLog("Filled password on standalone password screen.");
      return;
    }
    const lateDob = await waitForElement(ctx.tabId, dobTargets, WAITS.pollElement);
    if (!lateDob) {
      throw new Error("Date of birth / account setup fields not found");
    }
  }

  const resolvedDob = await fillDobFields(ctx.tabId, ctx.dob, { yearOnly: false });
  if (resolvedDob && typeof resolvedDob.year === "number") {
    ctx.dob = resolvedDob;
    currentDob = resolvedDob;
  }
  await waitTick(META_FAST.short);

  const passOutcome = await fillPasswordFieldIfVisible(ctx, WAITS.passwordHideWaitMs);
  if (passOutcome.filled) {
    ctx.passwordFilledOnDob = true;
    ctx.isStandaloneDobPage = false;
    sendLog(`Selected Year ${ctx.dob.year} and filled user password.`);
    return;
  }

  const isCombinedAuthScreen = Boolean(
    await waitForElement(
      ctx.tabId,
      ["Get started on Meta AI", "We'll create your Meta account", "Create a Meta account"],
      250
    )
  );
  const isStandaloneBirthdayScreen =
    !isCombinedAuthScreen &&
    Boolean(await waitForElement(ctx.tabId, ["What's your birthday?"], 250));

  if (isStandaloneBirthdayScreen) {
    ctx.passwordFilledOnDob = false;
    ctx.isStandaloneDobPage = true;
    sendLog("Standalone birthday page detected; continuing...");
    return;
  }

  ctx.passwordFilledOnDob = false;
  ctx.isStandaloneDobPage = false;
  const resetNum = (ctx.passwordHideResets || 0) + 1;
  ctx.passwordHideResets = resetNum;

  sendLog(
    `Password input hidden on DOB page — resetting Meta cookies & restarting (${resetNum}/${MAX_PASSWORD_HIDE_RESETS})...`
  );

  await resetMetaCookiesAndStorage(ctx, false);

  if (resetNum <= MAX_PASSWORD_HIDE_RESETS) {
    ctx.preservingPasswordHideCount = true;
    throw new Error(`PASSWORD_HIDE_RESET:${resetNum}`);
  }

  throw new Error(
    `Password input remained hidden on Meta DOB page after ${MAX_PASSWORD_HIDE_RESETS} session resets`
  );
}

// Step 7: click_continue_meta2
async function stepClickContinueMeta2(ctx) {
  const continueTargets = [
    "Continue",
    "Next",
    'button[type="submit"]',
    '[role="button"][aria-label*="Continue" i]',
  ];

  const alreadyNext = await waitForElement(
    ctx.tabId,
    [...META_DETAILS_OR_CONFIRM_TARGETS, ...CODE_SCREEN_TARGETS],
    120
  );
  if (alreadyNext) {
    sendLog(`Already on "${alreadyNext}" screen.`);
    return;
  }

  const passwordToUse = await resolveConfiguredPassword(ctx);
  if (typeof checkDobContinueConditions === "function") {
    const condDeadline = Date.now() + 4500;
    let lastCond = null;

    while (Date.now() < condDeadline) {
      if (ctx.runToken && activeRunToken !== ctx.runToken) throw new Error("Aborted");
      lastCond = await checkDobContinueConditions(ctx.tabId);
      if (lastCond.allReady) break;
      if (
        ctx.isStandaloneDobPage &&
        !lastCond.hasPwdInput &&
        lastCond.yearOk &&
        lastCond.continueEnabled
      ) {
        break;
      }

      if (!lastCond.yearOk && ctx.dob) {
        await fillDobFields(ctx.tabId, ctx.dob, { yearOnly: false }).catch(() => {});
      }

      if (lastCond.hasPwdInput && !lastCond.pwdOk) {
        ctx.isStandaloneDobPage = false;
        await findAndFillPasswordReactSafe(ctx.tabId, passwordToUse, 1000).catch(() => {});
      }

      await waitTick(70);
    }

    if (lastCond && !lastCond.hasPwdInput) {
      const movedCheck = await waitForElement(ctx.tabId, META_DETAILS_OR_CONFIRM_TARGETS, 120);
      if (movedCheck) {
        sendLog(`Already on "${movedCheck}" screen.`);
        return;
      }
    }

    const standaloneOk =
      ctx.isStandaloneDobPage &&
      lastCond &&
      !lastCond.hasPwdInput &&
      lastCond.yearOk &&
      lastCond.continueEnabled;

    if (lastCond && !standaloneOk && (!lastCond.yearOk || !lastCond.pwdOk || !lastCond.continueEnabled)) {
      if (lastCond.yearOk && lastCond.hasPwdInput && !lastCond.pwdOk) {
        await findAndFillPasswordReactSafe(ctx.tabId, passwordToUse, 1200).catch(() => {});
        lastCond = await checkDobContinueConditions(ctx.tabId);
      }
      const standaloneRecheck =
        ctx.isStandaloneDobPage &&
        !lastCond.hasPwdInput &&
        lastCond.yearOk &&
        lastCond.continueEnabled;
      if (!lastCond.allReady && !standaloneRecheck) {
        throw new Error(
          `Pre-Continue check not satisfied (yearOk=${lastCond.yearOk}, pwdOk=${lastCond.pwdOk}, continueEnabled=${lastCond.continueEnabled})`
        );
      }
    }
  }

  const continueBtn = await waitForElement(ctx.tabId, continueTargets, WAITS.pollElement);
  if (!continueBtn) {
    throw new Error('"Continue" button not found on DOB/password step');
  }
  await clickElement(ctx.tabId, continueTargets);

  const nextOrPasswordTargets = [
    ...META_DETAILS_OR_CONFIRM_TARGETS,
    ...CODE_SCREEN_TARGETS,
    ...PASSWORD_INPUT_SELECTORS,
    "Create a password",
    "Enter a password",
    "Set a password",
  ];

  const fastTransition = await waitForTransitionOrScreen(
    ctx,
    await getTabUrl(ctx.tabId),
    nextOrPasswordTargets,
    META_FAST.transitionWait
  );
  let ready =
    fastTransition && fastTransition.kind === "screen_matched"
      ? fastTransition.matched
      : null;

  if (!ready) {
    let activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    ctx.tabId = activeId;
    currentTabId = activeId;
    await waitForTabComplete(ctx.tabId, WAITS.pollElement);

    ready = await waitForElement(ctx.tabId, nextOrPasswordTargets, 2200);
    if (!ready) {
      await clickElement(ctx.tabId, continueTargets).catch(() => {});
      ready = await syncAndWaitForScreen(
        ctx,
        nextOrPasswordTargets,
        WAITS.longPoll,
        'Timed out waiting for next signup screen ("Edit your Meta AI details" or password)'
      );
    }
  }

  const detailsOrOtpVisible = await waitForElement(
    ctx.tabId,
    [...META_DETAILS_OR_CONFIRM_TARGETS, ...CODE_SCREEN_TARGETS],
    100
  );
  if (!detailsOrOtpVisible) {
    const splitPassOutcome = await fillPasswordFieldIfVisible(ctx, 1800);
    if (splitPassOutcome.filled) {
      ctx.passwordFilledOnDob = true;
      const nextContinue = await waitForElement(ctx.tabId, continueTargets, WAITS.pollElement);
      if (!nextContinue) {
        throw new Error('"Continue" button not found on follow-up password screen');
      }
      await clickElement(ctx.tabId, continueTargets);
      const splitTransition = await waitForTransitionOrScreen(
        ctx,
        await getTabUrl(ctx.tabId),
        [...META_DETAILS_OR_CONFIRM_TARGETS, ...CODE_SCREEN_TARGETS],
        META_FAST.transitionWait
      );
      if (splitTransition && splitTransition.kind === "screen_matched") {
        ready = splitTransition.matched;
      } else {
        const activeId2 = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
        if (activeId2) {
          ctx.tabId = activeId2;
          currentTabId = activeId2;
        }
        await waitForTabComplete(ctx.tabId, WAITS.pollElement);

        ready = await syncAndWaitForScreen(
          ctx,
          [...META_DETAILS_OR_CONFIRM_TARGETS, ...CODE_SCREEN_TARGETS],
          WAITS.longPoll,
          'Timed out waiting for "Edit your Meta AI details" after password step'
        );
      }
    }
  }

  sendLog(`Reached "${ready}" screen.`);
}

const RANDOM_FIRST_NAMES = [
  "Liam", "Noah", "Ethan", "Mason", "Logan", "Lucas", "Oliver", "Elijah",
  "Caleb", "Owen", "Julian", "Daniel", "Nathan", "Henry", "Leo", "Jack",
  "Maya", "Aria", "Nora", "Elena", "Clara", "Hannah", "Grace", "Chloe",
];

const RANDOM_LAST_NAMES = [
  "Carter", "Brooks", "Parker", "Miller", "Turner", "Reed", "Hayes", "Pierce",
  "Bennett", "Foster", "Morgan", "Cooper", "Howard", "Ward", "Gray", "Price",
];

function generateRandomHumanName() {
  const first = RANDOM_FIRST_NAMES[randomInt(0, RANDOM_FIRST_NAMES.length - 1)];
  const last = RANDOM_LAST_NAMES[randomInt(0, RANDOM_LAST_NAMES.length - 1)];
  return `${first} ${last}`;
}

// Step 8: fill_username
async function stepFillUsername(ctx) {
  const alreadyConfirmed = await waitForElement(
    ctx.tabId,
    [
      "Confirm Your account",
      "Confirm your account",
      "Confirmation",
      "Enter the confirmation code",
      "Check your email",
      "Edit mobile number or email",
    ],
    120
  );
  if (alreadyConfirmed) {
    sendLog(`Already past Meta details screen (${alreadyConfirmed}); skipping name fill.`);
    return;
  }

  const fieldReady = await waitForElement(
    ctx.tabId,
    [
      "Edit your Meta AI details",
      'input[aria-label*="Name" i]',
      'input[placeholder*="Name" i]',
      'input[name*="name" i]',
      'input[type="text"]',
    ],
    WAITS.pollElement
  );
  if (!fieldReady) {
    throw new Error("Meta AI details fields not found");
  }

  const randomName = ctx.displayName || generateRandomHumanName();
  ctx.displayName = randomName;

  const result = await fillDetailsNameAndReadUsername(ctx.tabId, randomName, {
    verifyDelayMs: 55,
    maxFillAttempts: 3,
  });

  const resolvedUsername = result.username || ctx.username || "prefilled_user";
  currentUsername = resolvedUsername;
  ctx.username = resolvedUsername;

  await waitTick(META_FAST.inputSettle);
  sendLog(`Username: ${resolvedUsername} | Name: ${randomName}`);
}

// Step 9: click_continue_meta3
async function stepClickContinueMeta3(ctx) {
  const confirmNextTargets = [
    "Confirm Your account",
    "Confirm your account",
    "Confirmation",
    "Enter the confirmation code",
    "Enter your code",
    "Check your email",
    "Edit mobile number or email",
    "Edit Mobile Number or Email",
  ];

  const alreadyNext = await waitForElement(ctx.tabId, confirmNextTargets, 120);
  if (alreadyNext) {
    sendLog(`Already on "${alreadyNext}" screen.`);
    return;
  }

  const confirmTargets = [
    "Confirm",
    "Continue",
    "Next",
    "Finish",
    "Create account",
    '[role="button"][aria-label*="Confirm" i]',
    'button[aria-label*="Confirm" i]',
    '[role="button"][aria-label*="Continue" i]',
    'button[type="submit"]',
  ];
  const actionBtn = await waitForElement(ctx.tabId, confirmTargets, WAITS.pollElement);
  if (!actionBtn) {
    throw new Error('"Confirm" / "Continue" button not found on Meta details step');
  }
  await clickElement(ctx.tabId, confirmTargets);

  const fastTransition = await waitForTransitionOrScreen(
    ctx,
    await getTabUrl(ctx.tabId),
    confirmNextTargets,
    META_FAST.transitionWait
  );
  if (fastTransition && fastTransition.kind === "screen_matched") {
    sendLog(`Reached "${fastTransition.matched}" screen.`);
    return;
  }

  let activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
  if (activeId) {
    ctx.tabId = activeId;
    currentTabId = activeId;
  }
  await waitForTabComplete(ctx.tabId, WAITS.pollElement);
  await checkAndThrowIfAccessDenied(ctx.tabId);

  let ready = await waitForElement(ctx.tabId, confirmNextTargets, 120);
  if (!ready) {
    const postConfirmTransition = await waitForTransitionOrScreen(
      ctx,
      await getTabUrl(ctx.tabId),
      confirmNextTargets,
      1800
    );
    ready =
      (postConfirmTransition && postConfirmTransition.matched) ||
      (await waitForElement(ctx.tabId, confirmNextTargets, 160));
  }
  if (!ready) {
    await checkAndThrowIfAccessDenied(ctx.tabId);
    const stillOnDetails = await waitForElement(
      ctx.tabId,
      ["Edit your Meta AI details", "Confirm", "Continue"],
      250
    );
    if (stillOnDetails) {
      try {
        await clickElement(ctx.tabId, confirmTargets, 1600);
      } catch {}
      await waitTick(80);
      await checkAndThrowIfAccessDenied(ctx.tabId);
    }
    ready = await syncAndWaitForScreen(
      ctx,
      confirmNextTargets,
      WAITS.longPoll,
      'Timed out waiting for Meta OTP / Confirm Your account screen'
    );
  }
  sendLog(`Reached "${ready}" screen.`);
}

/**
 * Step 1 (part 2): meta_otp_switch_tempmail
 * When Meta asks for OTP, click "Edit Mobile Number or Email",
 * generate & insert Temp Mail, and click Continue.
 */
async function stepMetaOtpSwitchTempMail(ctx) {
  sendLog('Meta OTP requested — clicking "Edit Mobile Number or Email" to switch to Temp Mail...');

  const editTargets = [
    "Edit mobile number or email",
    "Edit Mobile Number or Email",
    "Edit mobile number or email address",
    "Edit email address",
    "Edit email",
    "Change email",
    "Update email",
    "Edit contact",
    'a[href*="contact" i]',
    'a[href*="email" i]',
  ];

  const otpOrEditHit = await waitForElement(
    ctx.tabId,
    [...editTargets, ...CODE_SCREEN_TARGETS],
    WAITS.pollElement
  );
  if (!otpOrEditHit) {
    throw new Error('Meta OTP / "Edit Mobile Number or Email" screen not detected');
  }

  const editMatched = await waitForElement(ctx.tabId, editTargets, 6000);
  if (!editMatched) {
    throw new Error('"Edit Mobile Number or Email" button not found on Meta OTP screen');
  }

  await clickElement(ctx.tabId, [editMatched, ...editTargets]);
  await waitTick(META_FAST.short);

  await syncAndWaitForScreen(
    ctx,
    [...EMAIL_INPUT_SELECTORS, "Mobile number or email", "Enter your email", "Email address"],
    WAITS.pollElement,
    "Email edit input field did not open after clicking Edit Mobile Number or Email"
  );

  if (!ctx.email || !ctx.emailGeneratedInCycle) {
    const { email, token } = await generateRandomEmail();
    currentEmail = email;
    currentEmailToken = token;
    ctx.email = email;
    ctx.token = token;
    ctx.emailGeneratedInCycle = true;
    sendLog(`Generated Temp Mail: ${email}`);
  }

  await ensureEmailSeated(ctx.tabId, ctx.email, "Mobile number or email", {
    verifyDelayMs: META_FAST.verifyDelayMs,
    settleDelayMs: 15,
  });
  await waitTick(META_FAST.inputSettle);

  const continueTargets = ["Continue", "Next", "Save", "Send code", 'button[type="submit"]'];
  const continueBtn = await waitForElement(ctx.tabId, continueTargets, WAITS.pollElement);
  if (!continueBtn) {
    throw new Error('"Continue" button not found after entering Temp Mail');
  }
  await clickElement(ctx.tabId, continueTargets);

  // Step 2: Confirm the email-edit form actually submitted and left the email input screen
  // before jumping to Muse AI (prevents jumping before Meta commits the Temp Mail address).
  const switchCommitDeadline = Date.now() + 6500;
  let emailSwitchCommitted = false;
  while (Date.now() < switchCommitDeadline) {
    if (!globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken)) {
      throw new Error("Aborted");
    }
    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }
    const stillOnEmail = await isOnEmailScreen(ctx.tabId).catch(() => false);
    const st = await getMuseVerificationState(ctx.tabId).catch(() => null);
    if (st && st.onLoginFailure) {
      throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
    }
    if (
      !stillOnEmail &&
      st &&
      !st.isLoading &&
      (st.hasEnabledOtpInputs ||
        st.onHumanVerification ||
        st.onWaitlist ||
        st.onWelcomeMuse ||
        (await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 120).catch(() => null)))
    ) {
      emailSwitchCommitted = true;
      break;
    }
    await waitTick(90);
  }
  if (!emailSwitchCommitted) {
    await waitForTransitionOrScreen(
      ctx,
      await getTabUrl(ctx.tabId),
      CODE_SCREEN_TARGETS,
      META_FAST.transitionWait
    );
    await waitForTabComplete(ctx.tabId, 2500);
  }
  sendLog(`Meta switched to Temp Mail (${ctx.email}); jumping to Muse AI...`);
}

// Step 2: open_muse
async function stepOpenMuse(ctx) {
  ctx.museUsedSavedProfile = false;
  ctx.enteredTempMailOnMuse = false;
  ctx.passedMuseOtpStage = false;
  sendLog("Opening https://muse.ai/#weblink ...");
  const { tabId } = await navigateAndWait("https://muse.ai/#weblink", WAITS.pageLoad, ctx.tabId);
  currentTabId = tabId;
  ctx.tabId = tabId;
  ensureOverlayInjected(tabId);
  sendLog(`Loaded muse.ai in tab ${tabId}.`);
}

async function handleMuseProfileAndPasswordFlow(ctx) {
  let state = await getMuseVerificationState(ctx.tabId);
  if (state.onLoginFailure) {
    throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
  }
  const canUsePasswordInstead = Boolean(
    ctx.museUsedSavedProfile || ctx.passedMuseOtpStage || ctx.inLogoutRecovery
  );

  if (
    !state.onMetaQuest &&
    !state.onWelcomeMuse &&
    !(state.onEnterPasswordInstead && canUsePasswordInstead) &&
    !state.onPasswordLogin
  ) {
    return { handled: false, state };
  }

  let didHandle = false;

  if (state.onMetaQuest) {
    didHandle = true;
    sendLog(`Meta Quest page detected — redirecting to ${MUSE_ACCESS_URL} ...`);
    const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
    ctx.tabId = nav.tabId;
    currentTabId = nav.tabId;
    state = await getMuseVerificationState(ctx.tabId);
  }

  if (state.onWelcomeMuse) {
    for (let welcomeTry = 0; welcomeTry < 3; welcomeTry++) {
      let clicked = { ok: false, label: "" };
      if (typeof clickWelcomeMuseProfile === "function") {
        clicked = await clickWelcomeMuseProfile(ctx.tabId);
      }
      if (!clicked || !clicked.ok) {
        try {
          const directHit = await clickElement(ctx.tabId, ["Sign up", "Continue as", "Continue"], 900);
          if (directHit && directHit.ok) {
            clicked = { ok: true, label: directHit.text || "Sign up" };
          }
        } catch {}
      }
      if (clicked && clicked.ok) {
        didHandle = true;
        ctx.museUsedSavedProfile = true;
        sendLog(`Saved account / Sign up screen detected — clicked (${clicked.label}).`);
        await waitForElement(
          ctx.tabId,
          [
            "Enter password instead",
            "Use password instead",
            "Use your password",
            "Log in with password",
            "Use password",
            "Enter your password",
            'input[type="password"]',
            "Confirm that you're human",
            "Confirm that you are human",
            "Human Verification",
            "I'm not a robot",
            "Upload a selfie",
            ...MUSE_WAITLIST_TARGETS,
            ...CODE_SCREEN_TARGETS,
          ],
          2200
        );
        state = await getMuseVerificationState(ctx.tabId);
        if (!state.onWelcomeMuse) {
          break;
        }
        await waitTick(100);
      } else {
        break;
      }
    }
  }

  if (
    state.onEnterPasswordInstead &&
    Boolean(ctx.museUsedSavedProfile || ctx.passedMuseOtpStage || ctx.inLogoutRecovery)
  ) {
    const pwTargets = [
      "Enter password instead",
      "Use password instead",
      "Use your password",
      "Log in with password",
      "Use password",
    ];
    const pwOpt = await waitForElement(ctx.tabId, pwTargets, 3500);
    if (pwOpt) {
      didHandle = true;
      await clickElement(ctx.tabId, [pwOpt, ...pwTargets], 2500);
      sendLog(`Clicked "${pwOpt}" on Meta/Muse login screen.`);
      await waitForElement(
        ctx.tabId,
        ['input[type="password"]', "Enter your password"],
        5500
      );
      state = await getMuseVerificationState(ctx.tabId);
    }
  }

  if (state.onPasswordLogin) {
    didHandle = true;
    const passwordToUse = await resolveConfiguredPassword(ctx);
    await findAndFillPasswordReactSafe(ctx.tabId, passwordToUse, 3500);
    await waitTick(WAITS.inputSettle);
    const loginTargets = ["Log in", "Login", "Continue", "Next", 'button[type="submit"]'];
    const loginBtn = await waitForElement(ctx.tabId, loginTargets, 3000);
    if (loginBtn) {
      await clickElement(ctx.tabId, loginTargets, 2500);
      sendLog('Filled password on "Enter your password" and clicked "Log in".');
      await waitForTransitionOrScreen(
        ctx,
        await getTabUrl(ctx.tabId),
        [
          "Confirm that you're human",
          "Confirm that you are human",
          "Human Verification",
          "I'm not a robot",
          "Upload a selfie",
          ...MUSE_WAITLIST_TARGETS,
        ],
        4500
      );
      state = await getMuseVerificationState(ctx.tabId);
      if (state.onLoginFailure) {
        throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
      }
      if (state.onMetaQuest) {
        sendLog(`Meta Quest appeared after login — redirecting to ${MUSE_ACCESS_URL} ...`);
        const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
        state = await getMuseVerificationState(ctx.tabId);
      }
    }
  }

  return { handled: didHandle, state };
}

async function refreshMuseForVisibleButtonAndFill(ctx, emailToUse) {
  let refreshCount = 0;
  const maxRefreshes = 2;

  for (let refreshTry = 0; refreshTry <= maxRefreshes; refreshTry++) {
    if (ctx.runToken && activeRunToken !== ctx.runToken) throw new Error("Aborted");

    // Check if Muse already redirected to saved account/OTP/checkpoint/waitlist
    const profileCheck = await handleMuseProfileAndPasswordFlow(ctx);
    if (
      profileCheck.state.onHumanVerification ||
      profileCheck.state.onSelfieUpload ||
      profileCheck.state.onWaitlist ||
      (profileCheck.handled && profileCheck.state.hasEnabledOtpInputs)
    ) {
      return { redirected: true };
    }
    const alreadyCode = await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 180);
    if (alreadyCode && !(await isOnEmailScreen(ctx.tabId))) {
      return { redirected: true };
    }

    // Wait briefly for both email input and visible Continue button on current page
    const readyDeadline = Date.now() + 2400;
    let emailScreenState =
      typeof getMuseEmailScreenState === "function"
        ? await getMuseEmailScreenState(ctx.tabId)
        : null;

    while (Date.now() < readyDeadline && emailScreenState) {
      if (emailScreenState.hasVisibleEmailInput && emailScreenState.hasVisibleContinueBtn) {
        break;
      }
      await waitTick(120);
      emailScreenState = await getMuseEmailScreenState(ctx.tabId);
    }

    const needRefreshForButton =
      emailScreenState &&
      (!emailScreenState.hasVisibleContinueBtn ||
        !emailScreenState.hasVisibleEmailInput ||
        (emailScreenState.isAymhComplete && emailScreenState.hasDisabledContinueBtn));

    if (needRefreshForButton && refreshCount < maxRefreshes) {
      refreshCount += 1;
      sendLog(
        `Muse AI Continue button not visible/ready (${refreshCount}/${maxRefreshes}) — refreshing muse.ai/#weblink...`
      );
      if (emailScreenState.isAymhComplete || refreshCount >= 2) {
        const nav = await navigateAndWait("https://muse.ai/#weblink", WAITS.pageLoad, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
      } else {
        await withTimeout(chrome.tabs.reload(ctx.tabId), 3000, null).catch(() => {});
        await waitForTabComplete(ctx.tabId, 20000);
      }
      ensureOverlayInjected(ctx.tabId);

      // Re-check if refresh caused immediate profile/OTP/waitlist redirect
      const afterProfile = await handleMuseProfileAndPasswordFlow(ctx);
      if (
        afterProfile.state.onHumanVerification ||
        afterProfile.state.onSelfieUpload ||
        afterProfile.state.onWaitlist ||
        (afterProfile.handled && afterProfile.state.hasEnabledOtpInputs)
      ) {
        return { redirected: true };
      }
      const postCode = await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 200);
      if (postCode && !(await isOnEmailScreen(ctx.tabId))) {
        return { redirected: true };
      }

      // Wait until both Continue button and email input are visible after refresh
      await waitForElement(
        ctx.tabId,
        ["Continue", "Next", 'button[type="submit"]'],
        WAITS.pollElement
      );
      await waitForElement(ctx.tabId, EMAIL_INPUT_SELECTORS, WAITS.pollElement);
    }

    // Insert Temp Mail into email input now that button is visible
    await ensureEmailSeated(ctx.tabId, emailToUse, "Mobile number or email", {
      verifyDelayMs: 120,
      settleDelayMs: 60,
    });
    ctx.enteredTempMailOnMuse = true;
    ctx.museUsedSavedProfile = false;

    // Verify Continue button became enabled after inserting email (fix for aymh_complete disabled button)
    if (typeof getMuseEmailScreenState === "function") {
      const enableDeadline = Date.now() + 900;
      let postFillState = await getMuseEmailScreenState(ctx.tabId);
      while (
        Date.now() < enableDeadline &&
        !postFillState.hasEnabledContinueBtn &&
        postFillState.hasVisibleEmailInput
      ) {
        await waitTick(100);
        postFillState = await getMuseEmailScreenState(ctx.tabId);
      }

      if (
        (!postFillState.hasVisibleContinueBtn || !postFillState.hasEnabledContinueBtn) &&
        refreshCount < maxRefreshes
      ) {
        refreshCount += 1;
        sendLog(
          `Muse AI Continue button remained disabled after email fill (${refreshCount}/${maxRefreshes}) — refreshing muse.ai/#weblink...`
        );
        const nav = await navigateAndWait("https://muse.ai/#weblink", WAITS.pageLoad, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
        ensureOverlayInjected(ctx.tabId);
        await waitForElement(ctx.tabId, ["Continue", "Next", 'button[type="submit"]'], WAITS.pollElement);
        await waitForElement(ctx.tabId, EMAIL_INPUT_SELECTORS, WAITS.pollElement);
        continue;
      }
    }

    return { redirected: false, filled: true };
  }
  return { redirected: false, filled: true };
}

// Step 2: fill_muse_email
async function stepFillMuseEmail(ctx) {
  const emailToUse = ctx.email || currentEmail;
  if (!emailToUse) {
    throw new Error("No Temp Mail available for Muse AI");
  }

  const syncedTabId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
  if (syncedTabId) {
    ctx.tabId = syncedTabId;
    currentTabId = syncedTabId;
  }
  await waitForTabComplete(ctx.tabId, WAITS.pollElement);

  const profileFlow = await handleMuseProfileAndPasswordFlow(ctx);
  if (
    profileFlow.state.onHumanVerification ||
    profileFlow.state.onSelfieUpload ||
    profileFlow.state.onWaitlist ||
    (profileFlow.handled && profileFlow.state.hasEnabledOtpInputs)
  ) {
    return;
  }

  const alreadyCodeScreen = await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 300);
  if (alreadyCodeScreen && !(await isOnEmailScreen(ctx.tabId))) {
    sendLog(`Already on Muse OTP screen (${alreadyCodeScreen}); skipping email fill.`);
    return;
  }

  const museReadyTargets = [
    "Sign up with your Meta Account",
    "Welcome to Muse",
    "Log in with your Meta Account",
    "Use another account",
    "Use another profile",
    "Sign up",
    "Enter your password",
    "Mobile number or email",
    "Log in or create an account",
    "Mobile number or email address (required)",
    "Mobile number or email address",
    "Continue",
    ...EMAIL_INPUT_SELECTORS,
  ];

  let ready = await waitForElement(ctx.tabId, museReadyTargets, WAITS.pollElement);
  if (
    ready === "Sign up with your Meta Account" ||
    ready === "Welcome to Muse" ||
    ready === "Log in with your Meta Account" ||
    ready === "Use another account" ||
    ready === "Use another profile" ||
    ready === "Sign up" ||
    ready === "Enter your password"
  ) {
    const lateFlow = await handleMuseProfileAndPasswordFlow(ctx);
    if (
      lateFlow.handled &&
      (lateFlow.state.onHumanVerification ||
        lateFlow.state.onSelfieUpload ||
        lateFlow.state.onWaitlist ||
        lateFlow.state.hasEnabledOtpInputs)
    ) {
      return;
    }
    if (lateFlow.handled) {
      await waitForElement(
        ctx.tabId,
        [
          ...EMAIL_INPUT_SELECTORS,
          ...CODE_SCREEN_TARGETS,
          ...MUSE_WAITLIST_TARGETS,
          "Confirm that you're human",
          "Upload a selfie",
        ],
        3500
      );
      const afterSignUp = await getMuseVerificationState(ctx.tabId);
      if (
        afterSignUp.onHumanVerification ||
        afterSignUp.onSelfieUpload ||
        afterSignUp.onWaitlist ||
        afterSignUp.hasEnabledOtpInputs ||
        !(await isOnEmailScreen(ctx.tabId))
      ) {
        return;
      }
    }
  }

  if (!ready) {
    const museGateway = await waitForElement(
      ctx.tabId,
      [
        "Use mobile number or email address",
        "Continue with email",
        "Log in",
        "Sign in",
        "Get started",
      ],
      2500
    );
    if (museGateway) {
      await clickElement(ctx.tabId, museGateway);
      await waitTick(WAITS.short);
    }
    ready = await waitForElement(ctx.tabId, museReadyTargets, WAITS.pollElement);
  }

  if (!ready) {
    throw new Error("Muse email input screen not found");
  }

  if (ready === "Log in or create an account" || ready === "Continue") {
    await waitForElement(ctx.tabId, ["Mobile number or email", ...EMAIL_INPUT_SELECTORS], 3500);
  }

  const lateCodeScreen = await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 200);
  if (lateCodeScreen && !(await isOnEmailScreen(ctx.tabId))) {
    return;
  }

  const res = await refreshMuseForVisibleButtonAndFill(ctx, emailToUse);
  if (res.redirected) {
    return;
  }
  await waitTick(WAITS.inputSettle);
  sendLog(`Entered Temp Mail on Muse AI: ${emailToUse}`);
}

// Step 2: click_continue_muse
async function stepClickContinueMuse(ctx) {
  const emailToUse = ctx.email || currentEmail;

  const earlyProfileFlow = await handleMuseProfileAndPasswordFlow(ctx);
  if (
    earlyProfileFlow.state.onHumanVerification ||
    earlyProfileFlow.state.onSelfieUpload ||
    earlyProfileFlow.state.onWaitlist ||
    (earlyProfileFlow.handled && earlyProfileFlow.state.hasEnabledOtpInputs)
  ) {
    return;
  }

  if (!Array.isArray(ctx.preMuseMailIds) && typeof getInboxMailIds === "function" && emailToUse) {
    ctx.preMuseMailIds = await getInboxMailIds(emailToUse, ctx.token || currentEmailToken);
  }

  const preCodeScreen = await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 300);
  if (preCodeScreen && !(await isOnEmailScreen(ctx.tabId))) {
    sendLog(`Already on "${preCodeScreen}" screen.`);
    return;
  }

  const continueTargets = [
    "Continue",
    "Next",
    'button[type="submit"]',
    '[role="button"][aria-label*="Continue" i]',
  ];

  for (let cycle = 0; cycle < 3; cycle++) {
    if (ctx.runToken && activeRunToken !== ctx.runToken) throw new Error("Aborted");

    const midProfileFlow = await handleMuseProfileAndPasswordFlow(ctx);
    if (
      midProfileFlow.state.onHumanVerification ||
      midProfileFlow.state.onSelfieUpload ||
      midProfileFlow.state.onWaitlist ||
      (midProfileFlow.handled && midProfileFlow.state.hasEnabledOtpInputs)
    ) {
      return;
    }

    const codeAppeared = await waitForElement(ctx.tabId, CODE_SCREEN_TARGETS, 250);
    if (codeAppeared && !(await isOnEmailScreen(ctx.tabId))) {
      sendLog(`Reached "${codeAppeared}" screen.`);
      return;
    }

    if (emailToUse && (await isOnEmailScreen(ctx.tabId))) {
      const currentVals = await readInputValues(ctx.tabId, EMAIL_INPUT_SELECTORS.join(", "));
      const isSeated = currentVals.some((v) => v.trim() === emailToUse.trim());
      if (!isSeated) {
        await ensureEmailSeated(ctx.tabId, emailToUse, "Mobile number or email", {
          verifyDelayMs: 120,
          settleDelayMs: 60,
        });
      }
      if (typeof getMuseEmailScreenState === "function") {
        const btnState = await getMuseEmailScreenState(ctx.tabId);
        if (!btnState.hasVisibleContinueBtn || !btnState.hasEnabledContinueBtn) {
          const refreshedRes = await refreshMuseForVisibleButtonAndFill(ctx, emailToUse);
          if (refreshedRes.redirected) {
            return;
          }
        }
      }
    }

    const continueBtn = await waitForElement(ctx.tabId, continueTargets, WAITS.pollElement);
    if (!continueBtn) {
      throw new Error('"Continue" button not found on Muse');
    }
    await clickElement(ctx.tabId, continueTargets);

    await waitForTransitionOrScreen(
      ctx,
      await getTabUrl(ctx.tabId),
      [
        ...CODE_SCREEN_TARGETS,
        "Welcome to Muse",
        "Log in with your Meta Account",
        "Use another account",
        "Confirm that you're human",
      ],
      900
    );
    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }
    await waitForTabComplete(ctx.tabId, WAITS.pollElement);

    const postProfileFlow = await handleMuseProfileAndPasswordFlow(ctx);
    if (
      postProfileFlow.state.onHumanVerification ||
      postProfileFlow.state.onSelfieUpload ||
      postProfileFlow.state.onWaitlist ||
      (postProfileFlow.handled && postProfileFlow.state.hasEnabledOtpInputs)
    ) {
      return;
    }

    const ready = await waitForElement(
      ctx.tabId,
      CODE_SCREEN_TARGETS,
      cycle < 2 ? 4500 : WAITS.mailPoll
    );
    if (ready && !(await isOnEmailScreen(ctx.tabId))) {
      sendLog(`Reached "${ready}" screen.`);
      return;
    }
    await waitTick(WAITS.short);
  }

  throw new Error('Timed out waiting for Muse OTP screen ("Enter your code")');
}

const MUSE_WAITLIST_TARGETS = [
  "Join Waitlist",
  "Join waitlist",
  "Join the waiting list for Muse",
  "Join waiting list",
  "Join the waitlist for Muse",
  "Join the waitlist",
  "You're on the waiting list",
  "You've joined the waiting list",
  "isn't available in your country",
  "Muse isn't available in your country",
];

// Step 2: fill_muse_code
async function stepFillMuseCode(ctx) {
  const emailToUse = ctx.email || currentEmail;
  const tokenToUse = ctx.token || currentEmailToken;
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  if (!Array.isArray(ctx.triedMuseCodes)) ctx.triedMuseCodes = [];
  if (!Array.isArray(ctx.museMailExcludeIds)) ctx.museMailExcludeIds = [];

  const profileFlow = await handleMuseProfileAndPasswordFlow(ctx);
  if (
    profileFlow.state.onWaitlist ||
    profileFlow.state.onHumanVerification ||
    profileFlow.state.onSelfieUpload
  ) {
    ctx.passedMuseOtpStage = true;
    sendLog("Completed Welcome/Password login — moving directly to Verification/Waitlist.");
    return;
  }

  const preState = await getMuseVerificationState(ctx.tabId);
  if (preState.onLoginFailure) {
    throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
  }
  if (preState.onWaitlist || preState.onHumanVerification || preState.onSelfieUpload) {
    ctx.passedMuseOtpStage = true;
    sendLog("Muse already moved past OTP screen.");
    return;
  }

  const maxOtpAttempts = 3;
  let lastErrorText = "";

  for (let otpAttempt = 1; otpAttempt <= maxOtpAttempts; otpAttempt++) {
    if (shouldAbort()) throw new Error("Aborted");

    const curPreState = await getMuseVerificationState(ctx.tabId);
    if (curPreState.onLoginFailure) {
      throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
    }
    if (curPreState.onWaitlist || curPreState.onHumanVerification || curPreState.onSelfieUpload) {
      ctx.passedMuseOtpStage = true;
      return;
    }

    if (curPreState.hasEnabledOtpInputs || !curPreState.isLoading) {
      let code = otpAttempt === 1 ? ctx.museOtpCode : "";
      if (!code || ctx.triedMuseCodes.includes(code)) {
        sendLog(
          `Polling TempMail Plus for Muse 6-digit OTP (${emailToUse})${
            otpAttempt > 1 ? ` [retry ${otpAttempt}/${maxOtpAttempts}]` : ""
          }...`
        );
        const combinedExcludeIds = [
          ...(Array.isArray(ctx.preMuseMailIds) ? ctx.preMuseMailIds : []),
          ...ctx.museMailExcludeIds,
        ];
        code = await waitForCode(emailToUse, tokenToUse, WAITS.codeTimeout, {
          excludeIds: combinedExcludeIds,
          excludeCodes: ctx.triedMuseCodes,
          preferMuse: true,
          museGraceMs: otpAttempt === 1 ? 5500 : 1200,
          shouldAbort,
        });
        if (shouldAbort()) throw new Error("Aborted");
        if (!code) {
          throw new Error(`Verification code not received within ${WAITS.codeTimeout}ms timeout`);
        }
        ctx.museOtpCode = code;
        sendLog(`Received Muse OTP: ${code}`);
      }

      const beforeFillState = await getMuseVerificationState(ctx.tabId);
      if (
        beforeFillState.onWaitlist ||
        beforeFillState.onHumanVerification ||
        beforeFillState.onSelfieUpload
      ) {
        ctx.passedMuseOtpStage = true;
        return;
      }

      if (beforeFillState.hasEnabledOtpInputs) {
        await fillOtpCode(ctx.tabId, code, { verifyDelayMs: 180, maxFillAttempts: 3 });
        await waitTick(200);
      }

      const afterFillState = await getMuseVerificationState(ctx.tabId);
      if (
        afterFillState.onWaitlist ||
        afterFillState.onHumanVerification ||
        afterFillState.onSelfieUpload
      ) {
        ctx.passedMuseOtpStage = true;
        return;
      }

      const submitTargets = ["Confirm", "Verify", "Continue", "Next", 'button[type="submit"]'];
      if (afterFillState.hasEnabledSubmitBtn && !afterFillState.isLoading) {
        try {
          const clickInfo = await clickElement(ctx.tabId, submitTargets, 1800);
          sendLog(`Clicked "${clickInfo.text || "Confirm"}" for Muse OTP.`);
        } catch {}
      }
    }

    // Wait for OTP confirmation to transition into Waitlist, Human Verification, Selfie Upload, or an error
    const postOtpDeadline = Date.now() + 25000;
    let lastClickAt = Date.now();
    let retriedSubmit = false;
    let sawRejectionError = false;

    while (Date.now() < postOtpDeadline) {
      if (shouldAbort()) throw new Error("Aborted");

      const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
      if (activeId) {
        ctx.tabId = activeId;
        currentTabId = activeId;
      }

      const state = await getMuseVerificationState(ctx.tabId);
      if (state.onLoginFailure) {
        throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
      }
      if (state.onMetaQuest) {
        sendLog('Meta Quest redirect detected after OTP — jumping to https://muse.ai/access ...');
        const nav = await navigateAndWait("https://muse.ai/access", WAITS.pageLoad, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
        ctx.passedMuseOtpStage = true;
        return;
      }
      if (state.onWelcomeMuse) {
        ctx.passedMuseOtpStage = true;
        await handleMuseProfileAndPasswordFlow(ctx);
        return;
      }
      if (state.onWaitlist || state.onHumanVerification || state.onSelfieUpload) {
        ctx.passedMuseOtpStage = true;
        return;
      }

      if (state.hasError) {
        lastErrorText = state.errorText || "That code is incorrect or has expired.";
        if (ctx.museOtpCode && !ctx.triedMuseCodes.includes(ctx.museOtpCode)) {
          ctx.triedMuseCodes.push(ctx.museOtpCode);
        }
        ctx.museOtpCode = "";
        sawRejectionError = true;
        sendLog(
          `Muse rejected OTP ("${lastErrorText}") — checking for newer email or resending code...`
        );
        break;
      }

      if (
        !state.isLoading &&
        !retriedSubmit &&
        Date.now() - lastClickAt >= 5000 &&
        state.hasEnabledOtpInputs
      ) {
        retriedSubmit = true;
        lastClickAt = Date.now();
        const joinedVals = state.otpValues.join("");
        if (ctx.museOtpCode && !joinedVals.includes(ctx.museOtpCode)) {
          await fillOtpCode(ctx.tabId, ctx.museOtpCode, {
            verifyDelayMs: 160,
            maxFillAttempts: 2,
          });
        }
        if (state.hasEnabledSubmitBtn) {
          await clickElement(
            ctx.tabId,
            ["Confirm", "Verify", "Continue", "Next", 'button[type="submit"]'],
            1500
          ).catch(() => {});
        }
      }

      await waitTick(180);
    }

    if (!sawRejectionError) {
      throw new Error("Timed out waiting for Muse OTP confirmation response");
    }

    if (otpAttempt >= maxOtpAttempts) {
      break;
    }

    // Check briefly if a distinct unused OTP (e.g. Muse's real email arriving after Meta's Step 1 email) is already in TempMail
    let unusedCodeAlreadyWaiting = null;
    try {
      unusedCodeAlreadyWaiting = await waitForCode(emailToUse, tokenToUse, 2200, {
        excludeIds: [
          ...(Array.isArray(ctx.preMuseMailIds) ? ctx.preMuseMailIds : []),
          ...ctx.museMailExcludeIds,
        ],
        excludeCodes: ctx.triedMuseCodes,
        preferMuse: true,
        museGraceMs: 1000,
        shouldAbort,
      });
    } catch {}

    if (unusedCodeAlreadyWaiting) {
      ctx.museOtpCode = unusedCodeAlreadyWaiting;
      sendLog(`Found another unused OTP in inbox (${unusedCodeAlreadyWaiting}); retrying...`);
      continue;
    }

    // No unused OTP waiting -> click "Resend code" on Muse and ignore old mail IDs
    if (typeof getInboxMailIds === "function" && emailToUse) {
      try {
        const currentIds = await getInboxMailIds(emailToUse, tokenToUse);
        for (const id of currentIds) {
          if (!ctx.museMailExcludeIds.includes(id)) {
            ctx.museMailExcludeIds.push(id);
          }
        }
      } catch {}
    }

    const resendHit = await waitForElement(
      ctx.tabId,
      ["Resend code", "Resend", "Send new code"],
      2000
    );
    if (resendHit) {
      try {
        await clickElement(ctx.tabId, [resendHit, "Resend code", "Resend"], 2000);
        sendLog('Clicked "Resend code" on Muse AI — waiting for fresh OTP...');
        await waitTick(600);
      } catch {}
    }
  }

  throw new Error(`Muse OTP error after ${maxOtpAttempts} attempts: ${lastErrorText || "confirmation failed"}`);
}

/**
 * Video-matched recovery when Meta's "Confirm that you're human to use your account"
 * checkpoint gets stuck after 2-3 Continue clicks:
 * 1. Click top-right 3-line / 3-dot menu icon -> click "Log out"
 * 2. Wait for logout to finish onto "Log in with your Meta Account" (`auth.meta.com/?rcs=...`)
 * 3. Click saved account card -> "Enter password instead" -> fill password -> "Log in"
 * 4. Wait for return to checkpoint / reCAPTCHA / selfie / waitlist
 */
async function performCheckpointLogoutAndRelogin(ctx) {
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  sendLog('Human checkpoint stuck — opening menu and clicking "Log out"...');
  let logoutRes = { ok: false };
  if (typeof clickCheckpointMenuAndLogout === "function") {
    logoutRes = await clickCheckpointMenuAndLogout(ctx.tabId);
    if (!logoutRes || !logoutRes.ok) {
      await waitTick(400);
      logoutRes = await clickCheckpointMenuAndLogout(ctx.tabId);
    }
  }

  if (!logoutRes || !logoutRes.ok) {
    throw new Error(
      (logoutRes && logoutRes.error) || "Could not click menu / Log out on checkpoint screen"
    );
  }

  sendLog('Clicked "Log out" — waiting for Meta logout to finish...');
  const logoutDeadline = Date.now() + 24000;
  let loggedOutState = null;

  while (Date.now() < logoutDeadline) {
    if (shouldAbort()) throw new Error("Aborted");
    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }

    const st = await getMuseVerificationState(ctx.tabId);
    const curUrl = String(st.url || (await getTabUrl(ctx.tabId)) || "").toLowerCase();

    if (st.onWelcomeMuse || st.onEnterPasswordInstead || st.onPasswordLogin || st.onWaitlist) {
      loggedOutState = st;
      break;
    }

    if (
      !curUrl.includes("/checkpoints/") &&
      !st.onHumanCheckpoint &&
      !st.isLoading &&
      (await isOnEmailScreen(ctx.tabId).catch(() => false))
    ) {
      loggedOutState = st;
      break;
    }

    await waitTick(180);
  }

  if (!loggedOutState) {
    throw new Error("Timed out waiting for Meta logout redirect after clicking Log out");
  }

  if (loggedOutState.onWaitlist) {
    return loggedOutState;
  }

  ctx.museUsedSavedProfile = true;
  ctx.inLogoutRecovery = true;
  sendLog("Logout finished — signing back in via saved account & password...");

  try {
    let flowRes = await handleMuseProfileAndPasswordFlow(ctx);

    if (!flowRes.handled && (await isOnEmailScreen(ctx.tabId).catch(() => false))) {
      const emailToUse = ctx.email || currentEmail;
      if (emailToUse) {
        await ensureEmailSeated(ctx.tabId, emailToUse, "Mobile number or email");
        await waitTick(WAITS.inputSettle);
        await clickElement(
          ctx.tabId,
          ["Continue", "Next", 'button[type="submit"]'],
          3000
        ).catch(() => {});
        await waitTick(400);
        flowRes = await handleMuseProfileAndPasswordFlow(ctx);
      }
    }

    // Handle multi-screen progression (e.g. saved profile -> Enter password instead -> Enter password)
    const reloginDeadline = Date.now() + 18000;
    while (Date.now() < reloginDeadline) {
      if (shouldAbort()) throw new Error("Aborted");

      const st = await getMuseVerificationState(ctx.tabId);
      if (st.onMetaQuest) {
        sendLog(`Meta Quest detected after re-login — redirecting to ${MUSE_ACCESS_URL} ...`);
        const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
        return await getMuseVerificationState(ctx.tabId);
      }
      if (st.onWaitlist || st.onSelfieUpload || st.onHumanVerification) {
        sendLog("Re-login complete — returned to verification flow.");
        return st;
      }
      if (st.onWelcomeMuse || st.onEnterPasswordInstead || st.onPasswordLogin) {
        await handleMuseProfileAndPasswordFlow(ctx);
      }
      await waitTick(180);
    }
  } finally {
    ctx.inLogoutRecovery = false;
  }

  return await getMuseVerificationState(ctx.tabId);
}

/**
 * Step 2 (part 2): handle_verification_and_selfie
 * - Immediately intercepts & redirects Meta Quest URLs to https://muse.ai/access
 * - Handles Human Checkpoint stuck loop via 3-dot/menu -> Log out -> wait -> video re-login flow
 * - Solves Captcha -> Continue -> uploads assets/selfie.jpg -> Confirm
 * - As soon as loading appears after selfie upload, auto-redirects to https://muse.ai/access
 */
async function stepHandleVerificationAndSelfie(ctx) {
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  const startAt = Date.now();
  let deadline = startAt + WAITS.captchaTimeout;
  const hardLoadingDeadline = startAt + WAITS.captchaTimeout + 45000;
  let lastHumanClickAt = 0;
  let checkpointClicks = 0;
  let logoutRecoveries = 0;
  let waitingForCheckpointResult = false;
  let checkpointClickAt = 0;
  let checkpointEmbedStuckStart = 0;
  let checkpointRefreshCount = 0;
  let pollCounter = 0;

  let uploadedSelfie = false;
  let clickedSelfieConfirm = false;
  let selfieConfirmClickedAt = 0;
  let postSelfieAccessRedirects = 0;
  let loggedCaptchaWait = false;
  let loggedLoading = false;
  let metaQuestRedirects = 0;

  while (Date.now() < deadline) {
    if (shouldAbort()) throw new Error("Aborted");
    pollCounter += 1;

    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }

    if (pollCounter % 15 === 0 && typeof inspectTabHealth === "function") {
      const health = await inspectTabHealth(ctx.tabId);
      if (health.isNetworkError || health.isOffline || health.isBlankShell) {
        await recoverFromNetworkOrLoading(ctx.tabId);
        deadline = Math.min(hardLoadingDeadline, Math.max(deadline, Date.now() + 30000));
        continue;
      }
      if (health.isLoading && Date.now() + 8000 >= deadline && Date.now() < hardLoadingDeadline) {
        deadline = Math.min(hardLoadingDeadline, Date.now() + 12000);
      }
    }

    const state = await getMuseVerificationState(ctx.tabId);
    const curUrlLower = String(state.url || (await getTabUrl(ctx.tabId)) || "").toLowerCase();

    if (state.onLoginFailure) {
      throw new Error("LOGIN_FAILURE_RESET:Your email address or password is incorrect");
    }

    if (state.onWaitlist) {
      sendLog("Loading complete — Join Waitlist detected.");
      return;
    }

    if (state.onMetaQuest && metaQuestRedirects < 10) {
      metaQuestRedirects += 1;
      sendLog(`Meta Quest detected — immediately opening ${MUSE_ACCESS_URL} ...`);
      const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
      ctx.tabId = nav.tabId;
      currentTabId = nav.tabId;
      await waitTick(100);
      continue;
    }

    // After selfie upload + Confirm: as soon as loading appears (or Meta leaves selfie),
    // auto-redirect to https://muse.ai/access so Meta Quest cannot trap the session.
    if (clickedSelfieConfirm) {
      const elapsedSinceConfirm = Date.now() - selfieConfirmClickedAt;
      const submitInFlight = state.isLoading || state.hasDisabledContinueBtn;
      const readyToRedirectToMuse =
        !state.hasCaptchaActive &&
        !state.onWelcomeMuse &&
        !state.onPasswordLogin &&
        !state.onEnterPasswordInstead &&
        !curUrlLower.includes("muse.ai/access") &&
        postSelfieAccessRedirects < 3 &&
        ((submitInFlight && elapsedSinceConfirm >= 200) ||
          (!state.onSelfieUpload && !state.onHumanCheckpoint && elapsedSinceConfirm >= 200));

      if (readyToRedirectToMuse) {
        postSelfieAccessRedirects += 1;
        sendLog(`Selfie upload loading detected — auto-redirecting to ${MUSE_ACCESS_URL} ...`);
        const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
        ctx.tabId = nav.tabId;
        currentTabId = nav.tabId;
        await waitTick(70);
        const postNavState = await getMuseVerificationState(ctx.tabId);
        if (postNavState.onWaitlist) {
          sendLog("Redirected to https://muse.ai/access — Join Waitlist ready.");
          return;
        }
        if (postNavState.onSelfieUpload) {
          clickedSelfieConfirm = false;
        }
        continue;
      }
    }

    if (
      state.onWelcomeMuse ||
      (state.onEnterPasswordInstead && (ctx.museUsedSavedProfile || ctx.inLogoutRecovery)) ||
      state.onPasswordLogin
    ) {
      await handleMuseProfileAndPasswordFlow(ctx);
      await waitTick(60);
      continue;
    }

    if (state.onHumanVerification) {
      if (state.hasCaptchaActive) {
        checkpointClicks = 0;
        checkpointEmbedStuckStart = 0;
        waitingForCheckpointResult = false;
        const canClickNow = Date.now() - lastHumanClickAt >= 650;
        if (canClickNow && state.hasConfirmBtn) {
          try {
            await clickElement(
              ctx.tabId,
              ["Confirm", "Verify", 'button[type="submit"]'],
              1200
            );
            lastHumanClickAt = Date.now();
            sendLog('Captcha Verification detected — clicked "Confirm".');
          } catch {}
        } else if (canClickNow && state.hasEnabledContinueBtn) {
          try {
            await clickElement(
              ctx.tabId,
              ["Continue", "Confirm", "Next", 'button[type="submit"]'],
              1200
            );
            lastHumanClickAt = Date.now();
            sendLog('Captcha solved — clicked "Continue"!');
          } catch {}
        } else if (!loggedCaptchaWait) {
          loggedCaptchaWait = true;
          sendLog("Waiting for Human Verification captcha to be solved...");
        }
        await waitTick(80);
        continue;
      }

      // Human checkpoint without reCAPTCHA ("Confirm that you're human")
      if (waitingForCheckpointResult) {
        const sinceClick = Date.now() - checkpointClickAt;
        if (state.isLoading && sinceClick < 5500) {
          await waitTick(90);
          continue;
        }
        if (sinceClick >= 550) {
          waitingForCheckpointResult = false;
        } else {
          await waitTick(80);
          continue;
        }
      }

      const canClickCheckpoint = Date.now() - lastHumanClickAt >= 550;
      if (canClickCheckpoint && (state.hasConfirmBtn || state.hasEnabledContinueBtn)) {
        checkpointEmbedStuckStart = 0;
        if (checkpointClicks >= 3) {
          if (logoutRecoveries < 3) {
            logoutRecoveries += 1;
            checkpointClicks = 0;
            loggedCaptchaWait = false;
            await performCheckpointLogoutAndRelogin(ctx);
            await waitTick(80);
            continue;
          }
          throw new Error("Human checkpoint remained stuck after menu Log out recovery attempts");
        }
        try {
          const btnTargets = state.hasConfirmBtn
            ? ["Confirm", "Continue", "Verify", 'button[type="submit"]']
            : ["Continue", "Confirm", "Next", 'button[type="submit"]'];
          await clickElement(ctx.tabId, btnTargets, 1200);
          checkpointClicks += 1;
          waitingForCheckpointResult = true;
          checkpointClickAt = Date.now();
          lastHumanClickAt = Date.now();
          sendLog(
            `Human checkpoint detected — clicked "${state.hasConfirmBtn ? "Confirm" : "Continue"}" (${checkpointClicks}/3).`
          );
        } catch {}
        await waitTick(80);
        continue;
      }

      // Broken/empty embed dot under "Confirm that you're human" with disabled Continue button:
      // Refresh page once, wait until Confirm/Continue button becomes visible & enabled, then click it.
      if (
        (state.hasBrokenOrEmptyEmbed ||
          (state.hasDisabledContinueBtn && !state.hasConfirmBtn && !state.hasEnabledContinueBtn)) &&
        !state.isLoading
      ) {
        if (!checkpointEmbedStuckStart) {
          checkpointEmbedStuckStart = Date.now();
        } else if (Date.now() - checkpointEmbedStuckStart >= 1400 && checkpointRefreshCount < 2) {
          checkpointRefreshCount += 1;
          checkpointEmbedStuckStart = 0;
          loggedCaptchaWait = false;
          waitingForCheckpointResult = false;
          checkpointClicks = 0;

          sendLog(
            `Empty/stuck checkpoint embed detected — refreshing page (${checkpointRefreshCount}/2)...`
          );
          await withTimeout(chrome.tabs.reload(ctx.tabId), 3000, null).catch(() => {});
          await waitTick(350);
          await waitForTabComplete(ctx.tabId, 20000);

          const postRefreshDeadline = Date.now() + 7500;
          while (Date.now() < postRefreshDeadline && !shouldAbort()) {
            const postState = await getMuseVerificationState(ctx.tabId);
            if (postState.onWaitlist) {
              sendLog("Loading complete after checkpoint refresh — Join Waitlist detected.");
              return;
            }
            if (postState.onSelfieUpload || postState.hasCaptchaActive) {
              break;
            }
            if (postState.hasConfirmBtn || postState.hasEnabledContinueBtn) {
              const refreshBtnTargets = postState.hasConfirmBtn
                ? ["Confirm", "Continue", "Verify", 'button[type="submit"]']
                : ["Continue", "Confirm", "Next", 'button[type="submit"]'];
              try {
                await clickElement(ctx.tabId, refreshBtnTargets, 1500);
                checkpointClicks += 1;
                waitingForCheckpointResult = true;
                checkpointClickAt = Date.now();
                lastHumanClickAt = Date.now();
                sendLog(
                  `Checkpoint refreshed — button visible, clicked "${postState.hasConfirmBtn ? "Confirm" : "Continue"}".`
                );
              } catch {}
              break;
            }
            await waitTick(110);
          }
          continue;
        }
      } else {
        checkpointEmbedStuckStart = 0;
      }

      if (checkpointClicks >= 3 && logoutRecoveries < 3) {
        logoutRecoveries += 1;
        checkpointClicks = 0;
        loggedCaptchaWait = false;
        await performCheckpointLogoutAndRelogin(ctx);
      }

      await waitTick(80);
      continue;
    }

    if (state.onSelfieUpload) {
      checkpointClicks = 0;
      checkpointEmbedStuckStart = 0;
      waitingForCheckpointResult = false;

      if (!uploadedSelfie) {
        sendLog("Selfie Upload detected — uploading specific selfie photo (assets/selfie.jpg)...");
        await uploadSelfiePhoto(ctx.tabId, "assets/selfie.jpg");
        uploadedSelfie = true;
        await waitTick(140);
      }

      const shouldRetryConfirm =
        clickedSelfieConfirm &&
        !state.isLoading &&
        !state.hasDisabledContinueBtn &&
        Date.now() - selfieConfirmClickedAt >= 3500;

      if (!clickedSelfieConfirm || shouldRetryConfirm) {
        const confirmBtn = await waitForElement(
          ctx.tabId,
          ["Confirm", "Submit", "Continue", "Next", 'button[type="submit"]'],
          3500
        );
        if (confirmBtn) {
          await clickElement(
            ctx.tabId,
            ["Confirm", "Submit", "Continue", "Next", 'button[type="submit"]'],
            2500
          );
          clickedSelfieConfirm = true;
          selfieConfirmClickedAt = Date.now();
          sendLog('Selfie uploaded & clicked "Confirm" — watching for loading / muse.ai/access redirect...');
        }
      }
      await waitTick(130);
      continue;
    }

    if (state.isLoading) {
      if (!loggedLoading) {
        loggedLoading = true;
        sendLog("Verification loading... waiting for Join Waitlist.");
      }
      await waitTick(110);
      continue;
    }

    // Fallback check for explicit Join Waitlist text
    const waitlistHit = await waitForElement(ctx.tabId, MUSE_WAITLIST_TARGETS, 180);
    if (waitlistHit) {
      sendLog(`Join Waitlist detected ("${waitlistHit}").`);
      return;
    }

    await waitTick(120);
  }

  throw new Error("Timed out during Human Verification / Selfie Upload / Loading");
}

// Step 3: waitlist_check
async function stepWaitlistCheck(ctx) {
  let fastState = await getMuseVerificationState(ctx.tabId);
  if (fastState.onMetaQuest || (typeof isMetaQuestUrl === "function" && isMetaQuestUrl(fastState.url))) {
    sendLog(`Meta Quest detected on waitlist check — redirecting to ${MUSE_ACCESS_URL} ...`);
    const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
    ctx.tabId = nav.tabId;
    currentTabId = nav.tabId;
    fastState = await getMuseVerificationState(ctx.tabId);
  }
  if (
    fastState.onWelcomeMuse ||
    fastState.onEnterPasswordInstead ||
    fastState.onPasswordLogin ||
    fastState.onHumanVerification ||
    fastState.onSelfieUpload
  ) {
    await stepHandleVerificationAndSelfie(ctx);
    fastState = await getMuseVerificationState(ctx.tabId);
  }
  if (fastState.onWaitlist) {
    sendLog("Step 3: Join Waitlist verified — proceeding to Accounts Center 2FA.");
    return;
  }

  const matched = await waitForElement(ctx.tabId, MUSE_WAITLIST_TARGETS, WAITS.pollElement);
  if (!matched) {
    let fallbackState = await getMuseVerificationState(ctx.tabId);
    const curUrl = String(fallbackState.url || (await getTabUrl(ctx.tabId)) || "").toLowerCase();
    if (fallbackState.onMetaQuest || !curUrl.includes("muse.ai/access")) {
      sendLog(`Opening ${MUSE_ACCESS_URL} to verify Join Waitlist...`);
      const nav = await navigateAndWait(MUSE_ACCESS_URL, WAITS.pageLoad, ctx.tabId);
      ctx.tabId = nav.tabId;
      currentTabId = nav.tabId;
      fallbackState = await getMuseVerificationState(ctx.tabId);
      if (
        fallbackState.onWelcomeMuse ||
        fallbackState.onPasswordLogin ||
        fallbackState.onHumanVerification ||
        fallbackState.onSelfieUpload
      ) {
        await stepHandleVerificationAndSelfie(ctx);
        fallbackState = await getMuseVerificationState(ctx.tabId);
      }
    }
    if (fallbackState.onWaitlist) {
      sendLog("Step 3: Join Waitlist verified.");
      return;
    }
    throw new Error("Join Waitlist screen not detected");
  }

  sendLog(`Step 3: Join Waitlist verified ("${matched}").`);
}

function isAccountsCenterOrMetaFlowUrl(url) {
  const u = String(url || "").toLowerCase();
  if (!u || u === "about:blank") return false;
  if (u.includes("muse.ai/access")) return false;
  return (
    u.includes("accountscenter.meta.com") ||
    u.includes("auth.meta.com") ||
    u.includes("facebook.com") ||
    u.includes("meta.com")
  );
}

function isTwoFactorUrl(url) {
  const u = String(url || "").toLowerCase();
  return u.includes("accountscenter.meta.com") && u.includes("two_factor");
}

function isWrongAccountsCenterPageForTarget(url, targetUrl) {
  const u = String(url || "").toLowerCase();
  const t = String(targetUrl || "").toLowerCase();
  if (!u.includes("accountscenter.meta.com")) return false;
  if (t.includes("two_factor")) return !u.includes("two_factor");
  if (t.includes("contact_points")) return !u.includes("contact_points");
  return false;
}

async function hasTargetAccountsCenterControls(tabId, targetUrl) {
  const t = String(targetUrl || "").toLowerCase();
  if (t.includes("two_factor")) {
    const landing =
      typeof get2faLandingState === "function"
        ? await get2faLandingState(tabId).catch(() => null)
        : null;
    if (
      landing &&
      (landing.hasSmsOption ||
        landing.hasAuthAppOption ||
        landing.hasGetStartedBtn ||
        landing.hasAddMethodBtn ||
        landing.onPasswordPrompt)
    ) {
      return true;
    }
    return false;
  }
  if (t.includes("contact_points")) {
    const hit = await waitForElement(
      tabId,
      [
        "Add new contact info",
        "Add new contact",
        "Add Contact",
        "Add mobile number",
        'input[type="password"]',
      ],
      140,
      { autoScroll: false, skipSubframes: true }
    ).catch(() => null);
    return Boolean(hit);
  }
  return true;
}

async function tryNavigateAccountsCenterTo2faViaUi(ctx) {
  const twoFactorLink = await waitForElement(
    ctx.tabId,
    ["Two-factor authentication", "Two factor authentication"],
    200,
    { autoScroll: false }
  ).catch(() => null);
  if (twoFactorLink) {
    await clickElement(ctx.tabId, [twoFactorLink, "Two-factor authentication"], 1600).catch(() => {});
    await waitTick(120);
    return true;
  }

  const pwSecLink = await waitForElement(
    ctx.tabId,
    ["Password and security"],
    200,
    { autoScroll: false }
  ).catch(() => null);
  if (pwSecLink) {
    await clickElement(ctx.tabId, [pwSecLink, "Password and security"], 1600).catch(() => {});
    await waitTick(150);
    const twoFaAfter = await waitForElement(
      ctx.tabId,
      ["Two-factor authentication", "Two factor authentication"],
      1800,
      { autoScroll: false }
    ).catch(() => null);
    if (twoFaAfter) {
      await clickElement(ctx.tabId, [twoFaAfter, "Two-factor authentication"], 1600).catch(() => {});
      await waitTick(120);
      return true;
    }
  }
  return false;
}

async function ensureNavigatedToAccountsCenter(ctx, targetUrl, label = "Accounts Center") {
  const isTwoFactorTarget = String(targetUrl || "").toLowerCase().includes("two_factor");

  for (let navAttempt = 0; navAttempt < 3; navAttempt++) {
    const nav = await navigateAndWait(targetUrl, META_FAST.pageLoad, ctx.tabId);
    ctx.tabId = nav.tabId;
    currentTabId = nav.tabId;
    ensureOverlayInjected(ctx.tabId);

    const actualUrl = String(nav.url || (await getTabUrl(ctx.tabId)) || "");
    const actualLower = actualUrl.toLowerCase();

    if (isAccountsCenterOrMetaFlowUrl(actualUrl)) {
      if (typeof isMetaQuestUrl === "function" && isMetaQuestUrl(actualLower)) {
        sendLog(`Meta Quest intercepted on ${label} — forcing ${targetUrl} ...`);
        continue;
      }

      if (isWrongAccountsCenterPageForTarget(actualUrl, targetUrl)) {
        await waitTick(180);
        const settledUrl = String((await getTabUrl(ctx.tabId)) || actualUrl);
        if (!isWrongAccountsCenterPageForTarget(settledUrl, targetUrl)) {
          return settledUrl;
        }
        if (await hasTargetAccountsCenterControls(ctx.tabId, targetUrl)) {
          return settledUrl;
        }

        sendLog(
          `Landed on Accounts Center (${settledUrl}) instead of ${label} — forcing ${targetUrl}...`
        );
        try {
          if (chrome.scripting && typeof chrome.scripting.executeScript === "function") {
            await withTimeout(
              chrome.scripting.executeScript({
                target: { tabId: ctx.tabId },
                func: (dest) => {
                  try {
                    window.location.assign(dest);
                  } catch {
                    window.location.href = dest;
                  }
                  return true;
                },
                args: [targetUrl],
              }),
              1200,
              null
            ).catch(() => null);
          }
        } catch {}
        await waitForTabComplete(ctx.tabId, 4500, "accountscenter.meta.com");
        await waitTick(120);

        const afterDirectUrl = String((await getTabUrl(ctx.tabId)) || "");
        if (
          !isWrongAccountsCenterPageForTarget(afterDirectUrl, targetUrl) ||
          (await hasTargetAccountsCenterControls(ctx.tabId, targetUrl))
        ) {
          return afterDirectUrl;
        }

        if (isTwoFactorTarget && navAttempt >= 1) {
          const uiNavigated = await tryNavigateAccountsCenterTo2faViaUi(ctx).catch(() => false);
          if (uiNavigated) {
            await waitForTabComplete(ctx.tabId, 3500, "accountscenter.meta.com");
            const afterUiUrl = String((await getTabUrl(ctx.tabId)) || "");
            if (
              !isWrongAccountsCenterPageForTarget(afterUiUrl, targetUrl) ||
              (await hasTargetAccountsCenterControls(ctx.tabId, targetUrl))
            ) {
              return afterUiUrl;
            }
          }
        }
        continue;
      }

      return actualUrl;
    }

    // Still stuck on muse.ai/access or wrong URL -> force direct tab assignment or fresh tab
    sendLog(`Tab still on "${actualUrl || "previous page"}" — forcing navigation to ${targetUrl}...`);
    try {
      if (chrome.scripting && typeof chrome.scripting.executeScript === "function") {
        await withTimeout(
          chrome.scripting.executeScript({
            target: { tabId: ctx.tabId },
            func: (dest) => {
              try {
                window.location.assign(dest);
              } catch {
                window.location.href = dest;
              }
              return true;
            },
            args: [targetUrl],
          }),
          1200,
          null
        ).catch(() => null);
      }
    } catch {}
    await waitForTabComplete(ctx.tabId, 3500, "accountscenter.meta.com");

    const afterAssignUrl = String((await getTabUrl(ctx.tabId)) || "");
    if (
      isAccountsCenterOrMetaFlowUrl(afterAssignUrl) &&
      (!isWrongAccountsCenterPageForTarget(afterAssignUrl, targetUrl) ||
        (await hasTargetAccountsCenterControls(ctx.tabId, targetUrl)))
    ) {
      return afterAssignUrl;
    }

    if (chrome.tabs && typeof chrome.tabs.create === "function") {
      try {
        const oldTabId = ctx.tabId;
        const freshTab = await withTimeout(
          chrome.tabs.create({ url: targetUrl, active: true }),
          3500,
          null
        );
        if (freshTab && freshTab.id !== undefined) {
          ctx.tabId = freshTab.id;
          currentTabId = freshTab.id;
          if (oldTabId && oldTabId !== freshTab.id && typeof chrome.tabs.remove === "function") {
            chrome.tabs.remove(oldTabId).catch(() => {});
          }
          await waitForTabComplete(ctx.tabId, 6000, "accountscenter.meta.com");
          ensureOverlayInjected(ctx.tabId);
          const freshUrl = String((await getTabUrl(ctx.tabId)) || targetUrl);
          if (
            !isWrongAccountsCenterPageForTarget(freshUrl, targetUrl) ||
            (await hasTargetAccountsCenterControls(ctx.tabId, targetUrl))
          ) {
            return freshUrl;
          }
        }
      } catch {}
    }
  }
  return String((await getTabUrl(ctx.tabId)) || targetUrl);
}

// Step 3 -> Step 4: open_2fa_url
async function stepOpen2faUrl(ctx) {
  sendLog(`Opening ${TWO_FACTOR_URL} ...`);
  let landedUrl = await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
  ensureOverlayInjected(ctx.tabId);

  const landing = await getMuseVerificationState(ctx.tabId);
  if (landing.onMetaQuest) {
    sendLog("Re-opening 2FA URL after Quest redirect...");
    landedUrl = await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
  } else if (landing.onWelcomeMuse || landing.onEnterPasswordInstead || landing.onPasswordLogin) {
    ctx.museUsedSavedProfile = true;
    await handleMuseProfileAndPasswordFlow(ctx);
    const afterUrl = String((await getTabUrl(ctx.tabId)) || "").toLowerCase();
    if (!isTwoFactorUrl(afterUrl)) {
      landedUrl = await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
    }
  }

  const currentUrl = String((await getTabUrl(ctx.tabId)) || landedUrl || "");
  if (
    isWrongAccountsCenterPageForTarget(currentUrl, TWO_FACTOR_URL) &&
    !(await hasTargetAccountsCenterControls(ctx.tabId, TWO_FACTOR_URL))
  ) {
    sendLog(`Accounts Center opened (${currentUrl}) instead of 2FA URL — switching to ${TWO_FACTOR_URL}...`);
    landedUrl = await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
  }

  sendLog(`Loaded 2FA settings in tab ${ctx.tabId} (${landedUrl}).`);
}

// Step 4: click_get_started
async function stepClickGetStarted(ctx) {
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  const deadline = Date.now() + WAITS.longPoll;
  let lastActionAt = 0;
  let lastNavRecoveryAt = 0;
  let clickedAccountCard = false;
  let direct2faNavRetries = 0;

  while (Date.now() < deadline) {
    if (shouldAbort()) throw new Error("Aborted");

    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }

    const landing =
      typeof get2faLandingState === "function"
        ? await get2faLandingState(ctx.tabId)
        : null;

    if (landing && landing.hasSmsOption) {
      sendLog("2FA method selection screen ready (SMS option visible).");
      return;
    }

    const smsDirectHit = await waitForElement(
      ctx.tabId,
      ["Text message (SMS) or WhatsApp", "SMS or WhatsApp", "Text message (SMS)", "SMS"],
      70,
      { autoScroll: false, skipSubframes: true }
    );
    if (smsDirectHit) {
      sendLog(`2FA method selection ready ("${smsDirectHit}").`);
      return;
    }

    const curUrlLower = String((landing && landing.url) || (await getTabUrl(ctx.tabId)) || "").toLowerCase();

    if (!isAccountsCenterOrMetaFlowUrl(curUrlLower) && Date.now() - lastNavRecoveryAt >= 1000) {
      lastNavRecoveryAt = Date.now();
      sendLog(`Tab still on "${curUrlLower || "unknown"}" — navigating directly to ${TWO_FACTOR_URL}...`);
      await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
      clickedAccountCard = false;
      await waitTick(35);
      continue;
    }

    const onWrongAccountsCenter =
      curUrlLower.includes("accountscenter.meta.com") &&
      !curUrlLower.includes("two_factor") &&
      (!landing ||
        (!landing.isLoading &&
          !landing.hasSmsOption &&
          !landing.hasAuthAppOption &&
          !landing.hasGetStartedBtn &&
          !landing.hasAddMethodBtn &&
          !landing.onPasswordPrompt));

    if (onWrongAccountsCenter && Date.now() - lastNavRecoveryAt >= 900) {
      lastNavRecoveryAt = Date.now();
      direct2faNavRetries += 1;
      sendLog(
        `Tab landed on Accounts Center (${curUrlLower}) instead of 2FA URL — navigating to ${TWO_FACTOR_URL}...`
      );
      await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
      const afterWrongUrl = String((await getTabUrl(ctx.tabId)) || "").toLowerCase();
      if (
        afterWrongUrl.includes("accountscenter.meta.com") &&
        !afterWrongUrl.includes("two_factor") &&
        direct2faNavRetries >= 2
      ) {
        await tryNavigateAccountsCenterTo2faViaUi(ctx).catch(() => false);
      }
      clickedAccountCard = false;
      await waitTick(45);
      continue;
    }

    const mState = await getMuseVerificationState(ctx.tabId);
    if (mState.onMetaQuest) {
      sendLog(`Meta Quest intercepted on 2FA step — returning to ${TWO_FACTOR_URL} ...`);
      await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
      clickedAccountCard = false;
      await waitTick(35);
      continue;
    }

    if (landing && landing.onPasswordPrompt && Date.now() - lastActionAt >= 300) {
      lastActionAt = Date.now();
      const pw = await resolveConfiguredPassword(ctx);
      await findAndFillPasswordReactSafe(ctx.tabId, pw, 2600);
      await waitTick(META_FAST.inputSettle);
      await clickElement(ctx.tabId, ["Continue", "Next", "Submit", "Log in", 'button[type="submit"]'], 1800).catch(() => {});
      sendLog("Submitted Accounts Center password confirmation.");
      await waitTick(70);
      continue;
    }

    if (
      mState.onWelcomeMuse ||
      mState.onEnterPasswordInstead ||
      (mState.onPasswordLogin && !curUrlLower.includes("accountscenter.meta.com"))
    ) {
      ctx.museUsedSavedProfile = true;
      await handleMuseProfileAndPasswordFlow(ctx);
      const afterUrl = String((await getTabUrl(ctx.tabId)) || "").toLowerCase();
      if (!isTwoFactorUrl(afterUrl)) {
        await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "2FA settings");
      }
      await waitTick(40);
      continue;
    }

    if (landing && landing.hasGetStartedBtn && Date.now() - lastActionAt >= 260) {
      lastActionAt = Date.now();
      await clickElement(ctx.tabId, ["Get started", "Set up two-factor authentication"], 1800).catch(() => {});
      sendLog('Clicked "Get started" on 2FA page.');
      await waitTick(55);
      continue;
    }

    if (landing && landing.hasAddMethodBtn && Date.now() - lastActionAt >= 260) {
      lastActionAt = Date.now();
      await clickElement(ctx.tabId, ["Add another method", "Add method"], 1800).catch(() => {});
      sendLog('Clicked "Add another method" on 2FA page.');
      await waitTick(55);
      continue;
    }

    if (
      landing &&
      landing.onAccountPicker &&
      !clickedAccountCard &&
      Date.now() - lastActionAt >= 260 &&
      typeof clickAccountsCenterAccountCard === "function"
    ) {
      const cardClick = await clickAccountsCenterAccountCard(ctx.tabId, {
        displayName: ctx.displayName,
        username: ctx.username || currentUsername,
      });
      if (cardClick && cardClick.ok) {
        clickedAccountCard = true;
        lastActionAt = Date.now();
        sendLog(`Selected Meta account on 2FA page ("${cardClick.label}").`);
        await waitTick(65);
        continue;
      }
    }

    if (landing && landing.hasContinueBtn && Date.now() - lastActionAt >= 360) {
      lastActionAt = Date.now();
      await clickElement(ctx.tabId, ["Continue", "Next"], 1600).catch(() => {});
      sendLog('Clicked "Continue" on 2FA landing screen.');
      await waitTick(65);
      continue;
    }

    await waitTick(35);
  }

  throw new Error("2FA security method screen did not load after opening Accounts Center 2FA");
}

// Step 4: click_sms_whatsapp
async function stepClickSmsWhatsapp(ctx) {
  const targets = [
    "Text message (SMS) or WhatsApp",
    "SMS or WhatsApp",
    "Text message (SMS)",
    "Text message or WhatsApp",
    "SMS",
  ];
  const matched = await waitForElement(ctx.tabId, targets, WAITS.pollElement);
  if (!matched) {
    throw new Error('Option not found: "SMS or WhatsApp"');
  }

  await clickElement(ctx.tabId, matched);
  await waitTick(META_FAST.inputSettle);
  sendLog(`Selected "${matched}".`);
}

// Step 4: click_continue_2fa
async function stepClickContinue2fa(ctx) {
  const phoneReadyTargets = [
    'input[type="tel"]',
    'input[name*="phone" i]',
    'input[name*="mobile" i]',
    'input[autocomplete="tel"]',
    'input[placeholder*="phone" i]',
    'input[placeholder*="mobile" i]',
    'input[aria-label*="phone" i]',
    'input[aria-label*="mobile" i]',
    "Enter your phone number",
    "Add a phone number",
    "Mobile number",
  ];

  const alreadyPhone = await waitForElement(ctx.tabId, phoneReadyTargets, 100, { autoScroll: false });
  if (alreadyPhone) {
    return;
  }

  const continueBtn = await waitForElement(
    ctx.tabId,
    ["Continue", "Next", 'button[type="submit"]'],
    WAITS.pollElement
  );
  if (!continueBtn) {
    throw new Error('"Continue" button not found on 2FA method screen');
  }

  await clickElement(ctx.tabId, ["Continue", "Next", 'button[type="submit"]']);
  await waitTick(META_FAST.short);

  const transitionDeadline = Date.now() + WAITS.pollElement;
  let handledPwPrompt = false;
  while (Date.now() < transitionDeadline) {
    const phoneHit = await waitForElement(ctx.tabId, phoneReadyTargets, 90, { autoScroll: false });
    if (phoneHit) {
      sendLog("2FA phone number screen loaded.");
      return;
    }
    if (!handledPwPrompt) {
      const pwState = await fillPasswordFieldIfVisible(ctx, 100);
      if (pwState && pwState.filled) {
        handledPwPrompt = true;
        await clickElement(ctx.tabId, ["Continue", "Next", "Submit", 'button[type="submit"]'], 1600).catch(() => {});
        sendLog("Confirmed password after 2FA method selection.");
      }
    }
    await waitTick(30);
  }

  throw new Error("Phone number entry screen did not load after 2FA method Continue");
}

// Step 4: fill_phone_2fa
async function stepFillPhone2fa(ctx) {
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  const countryCode = await resolveConfiguredCountry(ctx);
  const countryConfig = COUNTRY_2FA_CONFIGS[countryCode] || COUNTRY_2FA_CONFIGS.US;
  const nationalPhone = ctx.phone2faNational || generatePhoneNumberForCountry(countryCode);

  const phoneSelectors = [
    'input[type="tel"]',
    'input[name*="phone" i]',
    'input[name*="mobile" i]',
    'input[autocomplete="tel"]',
    'input[placeholder*="phone" i]',
    'input[placeholder*="mobile" i]',
    'input[aria-label*="phone" i]',
    'input[aria-label*="mobile" i]',
    'input[inputmode="tel"]',
    'input[inputmode="numeric"]',
    'input[type="text"]',
  ];

  const matchedSelector = await waitForElement(ctx.tabId, phoneSelectors, WAITS.pollElement);
  if (!matchedSelector) {
    throw new Error("2FA phone number input field not found");
  }

  let pickerRes = { hasPicker: false, selected: false };
  if (typeof selectPhoneCountryOnPage === "function") {
    try {
      pickerRes = await selectPhoneCountryOnPage(ctx.tabId, countryConfig);
    } catch {}
  }

  const phoneToFill =
    countryCode === "BD"
      ? nationalPhone
      : pickerRes && pickerRes.hasPicker
      ? nationalPhone
      : `${countryConfig.dialCode}${nationalPhone}`;

  const canonicalPhone =
    countryCode === "BD" ? nationalPhone : `${countryConfig.dialCode}${nationalPhone}`;

  currentPhone2fa = canonicalPhone;
  ctx.phone2fa = canonicalPhone;
  ctx.phone2faNational = nationalPhone;
  ctx.phone2faCountry = countryCode;

  await fillInput(
    ctx.tabId,
    matchedSelector,
    phoneToFill,
    countryCode === "BD"
      ? { verifyDelayMs: META_FAST.verifyDelayMs }
      : { matchDigitsOnly: true, verifyDelayMs: META_FAST.verifyDelayMs }
  );
  await waitTick(META_FAST.inputSettle);
  sendLog(`Entered 2FA phone (${countryConfig.code}): ${canonicalPhone}`);

  const initialUrl = await getTabUrl(ctx.tabId);
  const nextTargets = ["Next", "Continue", 'button[type="submit"]'];
  const nextBtn = await waitForElement(ctx.tabId, nextTargets, WAITS.pollElement);
  if (!nextBtn) {
    throw new Error('"Next" / "Continue" button not found on 2FA phone screen');
  }

  await clickElement(ctx.tabId, nextTargets);

  const confirmScreenTargets = [
    "Enter confirmation code",
    "Enter the 6-digit code",
    "Enter the code",
    "Confirmation code",
    "Check your messages",
    "We sent a code",
    'input[autocomplete="one-time-code"]',
    'input[name*="code" i]',
  ];

  const confirmDeadline = Date.now() + WAITS.pollElement;
  while (Date.now() < confirmDeadline) {
    if (shouldAbort()) throw new Error("Aborted");

    const confirmHit = await waitForElement(ctx.tabId, confirmScreenTargets, 75, { autoScroll: false });
    if (confirmHit) {
      return;
    }

    if (typeof getContactPhoneSubmitState === "function") {
      const subState = await getContactPhoneSubmitState(ctx.tabId, initialUrl);
      if (subState.onConfirmScreen || (!subState.hasTelInput && !subState.isLoading && subState.urlChanged)) {
        return;
      }
      if (!subState.hasTelInput) {
        const extraBtn = await waitForElement(ctx.tabId, ["Continue", "Next", "Done"], 70, { autoScroll: false });
        if (extraBtn) return;
      }
    }

    await waitTick(35);
  }

  throw new Error("2FA confirmation screen did not appear after clicking Next");
}

// Step 4: click_next_2fa
async function stepNext2fa(ctx) {
  await waitTick(META_FAST.short);
  const matched = await waitForElement(ctx.tabId, ["Continue", "Next", "Done"], 250, { autoScroll: false });
  if (matched) {
    await clickElement(ctx.tabId, matched).catch(() => {});
    await waitTick(META_FAST.short);
    sendLog(`Confirmed 2FA SMS screen ("${matched}").`);
  }
}

// Step 5: open_contact_points
async function stepOpenContactPoints(ctx) {
  sendLog(`Opening ${CONTACT_POINTS_URL} ...`);
  const landedUrl = await ensureNavigatedToAccountsCenter(ctx, CONTACT_POINTS_URL, "Contact Points");
  sendLog(`Loaded Contact Points in tab ${ctx.tabId} (${landedUrl}).`);
}

// Step 5: click_add_contact
async function stepClickAddContact(ctx) {
  const sheetOrPhoneTargets = [
    'input[type="tel"]',
    'input[name*="phone" i]',
    'input[name*="mobile" i]',
    'input[autocomplete="tel"]',
    'input[inputmode="tel"]',
    "Add mobile number",
    "Add a mobile number",
    "Mobile number",
    "Mobile Number",
    "Add email address",
    "Add email",
  ];

  const alreadySheet = await waitForElement(ctx.tabId, sheetOrPhoneTargets, 160, { autoScroll: false });
  if (alreadySheet) {
    return;
  }

  const targets = [
    "Add new contact info",
    "Add new contact",
    "Add a new contact",
    "Add Contact",
    "Add contact",
    "Add number",
    "Add a number",
    "Add Mobile",
    "Add mobile",
    "Add mobile number",
    "Add phone number",
    "Add phone number or email",
  ];
  const matched = await waitForElement(ctx.tabId, targets, WAITS.pollElement);
  if (!matched) {
    throw new Error('Button not found: "Add new contact info" / "Add Contact"');
  }

  for (let clickTry = 0; clickTry < 4; clickTry++) {
    await clickElement(ctx.tabId, [matched, ...targets], 2200).catch(() => {});
    const appeared = await waitForElement(
      ctx.tabId,
      sheetOrPhoneTargets,
      clickTry < 3 ? 950 : WAITS.pollElement
    );
    if (appeared) {
      sendLog(`Clicked "${matched}".`);
      return;
    }
    await waitTick(35);
  }

  throw new Error('"Add mobile number" option did not appear after clicking Add new contact info');
}

// Helper: advance past optional account picker / password prompt inside Contact Points Add Mobile flow
async function resolveContactMobileIntermediates(ctx) {
  const pwRes = await fillPasswordFieldIfVisible(ctx, 100);
  if (pwRes && pwRes.filled) {
    await clickElement(ctx.tabId, ["Continue", "Next", "Submit", 'button[type="submit"]'], 1600).catch(() => {});
    sendLog("Confirmed password during Add mobile number flow.");
    await waitTick(65);
    return true;
  }

  const chooseAcct = await waitForElement(
    ctx.tabId,
    ['[role="checkbox"]', 'input[type="checkbox"]', "Choose accounts", "Select accounts"],
    80,
    { autoScroll: false, skipSubframes: true }
  );
  if (chooseAcct) {
    await executeInAllFrames(ctx.tabId, () => {
      const boxes = Array.from(document.querySelectorAll('[role="checkbox"], input[type="checkbox"]'));
      for (const b of boxes) {
        const isChecked = b.checked === true || b.getAttribute("aria-checked") === "true";
        if (!isChecked) {
          b.click();
          break;
        }
      }
      return true;
    }).catch(() => {});
    await clickElement(ctx.tabId, ["Next", "Continue", 'button[type="submit"]'], 1400).catch(() => {});
    await waitTick(55);
    return true;
  }
  return false;
}

// Step 5: click_add_mobile
async function stepClickAddMobile(ctx) {
  const strictPhoneInputs = [
    'input[type="tel"]',
    'input[name*="phone" i]',
    'input[name*="mobile" i]',
    'input[autocomplete="tel"]',
    'input[placeholder*="mobile" i]',
    'input[placeholder*="phone" i]',
    'input[aria-label*="mobile" i]',
    'input[aria-label*="phone" i]',
    'input[inputmode="tel"]',
    'input[inputmode="numeric"]',
  ];

  const alreadyInput = await waitForElement(ctx.tabId, strictPhoneInputs, 100, { autoScroll: false });
  if (alreadyInput) {
    return;
  }

  const addContactBtnTargets = [
    "Add new contact info",
    "Add new contact",
    "Add a new contact",
    "Add Contact",
  ];
  const mobileOptionTargets = [
    "Add mobile number",
    "Add a mobile number",
    "Mobile Number",
    "Mobile number",
    "Add number",
    "Add a number",
    "Add phone number",
    "Add phone",
  ];

  for (let clickTry = 0; clickTry < 5; clickTry++) {
    const inputNow = await waitForElement(ctx.tabId, strictPhoneInputs, 90, { autoScroll: false });
    if (inputNow) {
      return;
    }

    let mobOpt = await waitForElement(ctx.tabId, mobileOptionTargets, 450, { autoScroll: false });
    if (!mobOpt) {
      const addContactHit = await waitForElement(ctx.tabId, addContactBtnTargets, 900);
      if (addContactHit) {
        await clickElement(ctx.tabId, [addContactHit, ...addContactBtnTargets], 1600).catch(() => {});
        await waitTick(50);
      }
      mobOpt = await waitForElement(ctx.tabId, mobileOptionTargets, WAITS.pollElement);
      if (!mobOpt) {
        throw new Error('Option not found: "Add mobile number"');
      }
    }

    await clickElement(ctx.tabId, [mobOpt, ...mobileOptionTargets], 2000).catch(() => {});
    const inputAppeared = await waitForElement(
      ctx.tabId,
      [...strictPhoneInputs, "Enter mobile number", "Enter a mobile number"],
      clickTry < 4 ? 950 : WAITS.pollElement
    );
    if (inputAppeared) {
      const strictConfirmed = await waitForElement(ctx.tabId, strictPhoneInputs, 500, { autoScroll: false });
      if (strictConfirmed) {
        sendLog(`Selected "${mobOpt}".`);
        return;
      }
    }

    await resolveContactMobileIntermediates(ctx);
    await waitTick(35);
  }

  throw new Error("Mobile number input screen did not appear");
}

// Step 5: fill_phone_contact
async function stepFillPhoneContact(ctx) {
  const countryCode = await resolveConfiguredCountry(ctx);
  const countryConfig = COUNTRY_2FA_CONFIGS[countryCode] || COUNTRY_2FA_CONFIGS.US;
  const rawStoredPhone = ctx.phone2faNational || ctx.phone2fa || currentPhone2fa || "";
  if (!rawStoredPhone) {
    throw new Error("No 2FA phone number saved to fill into Contact Points");
  }

  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  const phoneSelectors = [
    'input[type="tel"]',
    'input[name*="phone" i]',
    'input[name*="mobile" i]',
    'input[autocomplete="tel"]',
    'input[placeholder*="mobile" i]',
    'input[placeholder*="phone" i]',
    'input[aria-label*="mobile" i]',
    'input[aria-label*="phone" i]',
    'input[inputmode="tel"]',
    'input[inputmode="numeric"]',
  ];

  const combinedSelector = phoneSelectors.join(", ");
  const labelTargets = [
    "Enter mobile number",
    "Enter a mobile number",
    "Mobile number",
    "Phone number",
  ];

  let matchedTarget = null;
  const findDeadline = Date.now() + WAITS.pollElement;
  let lastRecoveryAt = 0;

  while (Date.now() < findDeadline) {
    if (shouldAbort()) throw new Error("Aborted");

    matchedTarget = await waitForElement(ctx.tabId, phoneSelectors, 120, { autoScroll: false });
    if (matchedTarget) break;

    if (Date.now() - lastRecoveryAt >= 320) {
      lastRecoveryAt = Date.now();
      const mobOpt = await waitForElement(
        ctx.tabId,
        ["Add mobile number", "Add a mobile number", "Mobile Number", "Mobile number", "Add number"],
        100,
        { autoScroll: false }
      );
      if (mobOpt) {
        await clickElement(ctx.tabId, [mobOpt, "Add mobile number", "Mobile Number", "Add number"], 1500).catch(() => {});
        sendLog(`Re-clicked "${mobOpt}" to open Contact Point phone input.`);
        await waitTick(60);
        continue;
      }

      const addContactOpt = await waitForElement(
        ctx.tabId,
        ["Add new contact info", "Add new contact", "Add Contact"],
        100,
        { autoScroll: false }
      );
      if (addContactOpt) {
        await clickElement(ctx.tabId, [addContactOpt, "Add new contact info", "Add new contact"], 1500).catch(() => {});
        sendLog(`Re-clicked "${addContactOpt}" on Contact info screen.`);
        await waitTick(60);
        continue;
      }

      if (await resolveContactMobileIntermediates(ctx)) {
        continue;
      }

      const labelHit = await waitForElement(ctx.tabId, ["Enter mobile number", "Enter a mobile number"], 90, { autoScroll: false });
      if (labelHit) {
        const fallbackTextInp = await waitForElement(ctx.tabId, ['input[type="text"]'], 90, { autoScroll: false });
        if (fallbackTextInp) {
          matchedTarget = labelHit;
          break;
        }
      }
    }

    await waitTick(35);
  }

  if (!matchedTarget) {
    throw new Error("Contact Point phone input field not found");
  }

  await waitTick(35);

  let pickerRes = { hasPicker: false, selected: false };
  if (typeof selectPhoneCountryOnPage === "function") {
    try {
      pickerRes = await selectPhoneCountryOnPage(ctx.tabId, countryConfig);
    } catch {}
  }

  const nationalDigits = String(ctx.phone2faNational || rawStoredPhone).replace(/\D/g, "");
  const phone =
    countryCode === "BD"
      ? String(rawStoredPhone)
      : pickerRes && pickerRes.hasPicker
      ? String(ctx.phone2faNational || rawStoredPhone)
      : String(rawStoredPhone).startsWith("+")
      ? String(rawStoredPhone)
      : `${countryConfig.dialCode}${ctx.phone2faNational || rawStoredPhone}`;

  const fillOpts =
    countryCode === "BD"
      ? { verifyDelayMs: META_FAST.verifyDelayMs }
      : { matchDigitsOnly: true, verifyDelayMs: META_FAST.verifyDelayMs };

  let filledOk = false;
  for (let fillTry = 0; fillTry < 2 && !filledOk; fillTry++) {
    try {
      if (phoneSelectors.includes(matchedTarget)) {
        await fillInput(ctx.tabId, `${matchedTarget}, ${combinedSelector}`, phone, fillOpts);
      } else {
        await fillInputNearLabel(ctx.tabId, matchedTarget, `${combinedSelector}, input[type="text"]`, phone, fillOpts);
      }
      filledOk = true;
    } catch (fillErr) {
      if (fillTry === 1) throw fillErr;
      const retryMob = await waitForElement(ctx.tabId, ["Add mobile number", "Mobile Number"], 100, { autoScroll: false });
      if (retryMob) await clickElement(ctx.tabId, [retryMob]).catch(() => {});
      else {
        const retryAdd = await waitForElement(ctx.tabId, ["Add new contact info", "Add new contact"], 100, { autoScroll: false });
        if (retryAdd) {
          await clickElement(ctx.tabId, [retryAdd]).catch(() => {});
          await waitTick(70);
          await clickElement(ctx.tabId, ["Add mobile number", "Mobile Number", "Add number"], 1400).catch(() => {});
        }
      }
      const nextTarget = await waitForElement(ctx.tabId, [...phoneSelectors, ...labelTargets], 2200);
      if (nextTarget) matchedTarget = nextTarget;
    }
  }

  const isPhoneMatchesVal = (val) => {
    const trimmed = String(val || "").trim();
    if (trimmed === phone) return true;
    if (countryCode !== "BD" && nationalDigits) {
      return trimmed.replace(/\D/g, "").endsWith(nationalDigits);
    }
    return false;
  };

  const vals = await readInputValues(ctx.tabId, `${combinedSelector}, input[type="text"]`);
  if (!vals.some(isPhoneMatchesVal)) {
    await fillInputNearLabel(ctx.tabId, "Enter mobile number", `${combinedSelector}, input[type="text"]`, phone, fillOpts);
  }
  await waitTick(META_FAST.inputSettle);

  const initialUrl = await getTabUrl(ctx.tabId);
  const saveTargets = ["Next", "Save", "Continue", 'button[type="submit"]'];
  const saveBtn = await waitForElement(ctx.tabId, saveTargets, WAITS.pollElement);
  if (!saveBtn) {
    throw new Error('"Next" / "Save" button not found on Contact Point phone screen');
  }

  await clickElement(ctx.tabId, saveTargets);
  sendLog(`Submitted Contact Point phone (${countryConfig.code}): ${phone}`);

  const confirmDeadline = Date.now() + 18000;
  let lastClickAt = Date.now();
  let retriedSave = false;

  while (Date.now() < confirmDeadline) {
    if (shouldAbort()) throw new Error("Aborted");

    const activeId = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
    if (activeId) {
      ctx.tabId = activeId;
      currentTabId = activeId;
    }

    const state = await getContactPhoneSubmitState(ctx.tabId, initialUrl);
    if (state.onConfirmScreen || state.movedOff || state.returnedToContactInfo) {
      sendLog("Contact Point phone saved.");
      return;
    }

    if (state.hasError) {
      throw new Error(`Contact phone save error: ${state.errorText || "rejected by Meta"}`);
    }

    if (!state.isLoading && !retriedSave && Date.now() - lastClickAt >= 2800 && state.hasTelInput) {
      retriedSave = true;
      lastClickAt = Date.now();
      if (state.hasEnabledNextBtn) {
        await clickElement(ctx.tabId, saveTargets, 1600).catch(() => {});
      }
    }

    await waitTick(45);
  }

  throw new Error("Timed out waiting for Contact Point phone save confirmation");
}

// Step 6 (part 1): open_2fa_auth_url
async function stepOpen2faAuthUrl(ctx) {
  sendLog(`Re-opening ${TWO_FACTOR_URL} for Authenticator App setup...`);
  await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "Authenticator 2FA");
}

/**
 * Step 6 (part 2): setup_2fa_authenticator
 */
async function stepSetup2faAuthenticator(ctx) {
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  const authAppTargets = [
    "Authentication app",
    "Authenticator app",
    "Authentication App",
    "Google Authenticator",
  ];

  for (let navTry = 0; navTry < 8; navTry++) {
    if (shouldAbort()) throw new Error("Aborted");

    const curUrlLower = String((await getTabUrl(ctx.tabId)) || "").toLowerCase();
    const landing =
      typeof get2faLandingState === "function"
        ? await get2faLandingState(ctx.tabId)
        : null;

    const onWrongAccountsCenter =
      curUrlLower.includes("accountscenter.meta.com") &&
      !curUrlLower.includes("two_factor") &&
      (!landing ||
        (!landing.isLoading &&
          !landing.hasAuthAppOption &&
          !landing.hasGetStartedBtn &&
          !landing.hasAddMethodBtn &&
          !landing.onPasswordPrompt));

    if (!isAccountsCenterOrMetaFlowUrl(curUrlLower) || onWrongAccountsCenter) {
      await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "Authenticator 2FA");
      await waitTick(35);
      continue;
    }

    if (landing && landing.hasAuthAppOption) break;

    const authAppHit = await waitForElement(ctx.tabId, authAppTargets, 120, { autoScroll: false });
    if (authAppHit) break;

    if (landing && landing.onPasswordPrompt) {
      const pw = await resolveConfiguredPassword(ctx);
      await findAndFillPasswordReactSafe(ctx.tabId, pw, 2500);
      await waitTick(META_FAST.inputSettle);
      await clickElement(ctx.tabId, ["Continue", "Next", "Submit", 'button[type="submit"]'], 1800).catch(() => {});
      await waitTick(65);
      continue;
    }

    if (landing && landing.hasAddMethodBtn) {
      await clickElement(ctx.tabId, ["Add another method", "Add method"], 1800).catch(() => {});
      await waitTick(60);
      continue;
    }

    if (landing && landing.hasGetStartedBtn) {
      await clickElement(ctx.tabId, ["Get started"], 1800).catch(() => {});
      await waitTick(60);
      continue;
    }

    if (landing && landing.onAccountPicker && typeof clickAccountsCenterAccountCard === "function") {
      const card = await clickAccountsCenterAccountCard(ctx.tabId, {
        displayName: ctx.displayName,
        username: ctx.username || currentUsername,
      });
      if (card && card.ok) {
        await waitTick(70);
        continue;
      }
    }

    const gateway = await waitForElement(
      ctx.tabId,
      ["Add another method", "Add method", "Get started", "Continue"],
      350,
      { autoScroll: false }
    );
    if (gateway) {
      await clickElement(ctx.tabId, [gateway]).catch(() => {});
      await waitTick(35);
    } else {
      await waitTick(50);
    }
  }

  let secretKey = "";
  for (let copyAttempt = 0; copyAttempt < 3; copyAttempt++) {
    if (shouldAbort()) throw new Error("Aborted");

    const authOption = await waitForElement(ctx.tabId, authAppTargets, WAITS.pollElement);
    if (!authOption) {
      throw new Error('"Authentication app" option not found on 2FA page');
    }

    try {
      await clickElement(ctx.tabId, [authOption, ...authAppTargets], 1500);
    } catch (clickErr) {
      sendLog(`Authentication app control not clickable (${copyAttempt + 1}/3) — resetting 2FA selection screen...`);
      const backRecover = await waitForElement(
        ctx.tabId,
        ["Back", 'button[aria-label*="Back" i]', '[role="button"][aria-label*="Back" i]'],
        450
      );
      if (backRecover) {
        await clickElement(ctx.tabId, [
          "Back",
          'button[aria-label*="Back" i]',
          '[role="button"][aria-label*="Back" i]',
        ]).catch(() => {});
        await waitTick(META_FAST.short);
      } else {
        await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "Authenticator 2FA");
      }
      const recoveredOpt = await waitForElement(ctx.tabId, authAppTargets, 2000);
      if (!recoveredOpt) throw clickErr;
      await clickElement(ctx.tabId, [recoveredOpt, ...authAppTargets], 2000);
    }
    await waitTick(META_FAST.short);

    const preSetupState =
      typeof get2faSetupScreenState === "function"
        ? await get2faSetupScreenState(ctx.tabId)
        : { onInstructionsScreen: false, onAuthMethodList: false, isKeyLoading: false, hasCopyKeyBtn: false, hasError: false };

    if (!preSetupState.onInstructionsScreen) {
      const hasSetupContinue = await waitForElement(
        ctx.tabId,
        ["Continue", "Next"],
        350,
        { autoScroll: false }
      );
      if (hasSetupContinue) {
        await clickElement(ctx.tabId, ["Continue", "Next"]).catch(() => {});
        await waitTick(META_FAST.medium);
      }
    }

    const keyWaitDeadline = Date.now() + 12000;
    let nonLoadingMissStart = 0;
    let loggedKeyLoading = false;

    while (Date.now() < keyWaitDeadline) {
      if (shouldAbort()) throw new Error("Aborted");

      const setupState =
        typeof get2faSetupScreenState === "function"
          ? await get2faSetupScreenState(ctx.tabId)
          : { onInstructionsScreen: true, onAuthMethodList: false, isKeyLoading: false, hasCopyKeyBtn: false, hasError: false };

      if (setupState.hasError) {
        break;
      }

      if (setupState.isKeyLoading && !setupState.hasCopyKeyBtn) {
        nonLoadingMissStart = 0;
        if (!loggedKeyLoading) {
          loggedKeyLoading = true;
          sendLog('2FA setup key is "Loading..." — waiting before copying...');
        }
        await waitTick(50);
        continue;
      }

      const extracted = await extract2faSecretKey(ctx.tabId);
      if (extracted && extracted.ok && extracted.key) {
        secretKey = extracted.key;
        break;
      }

      if (!nonLoadingMissStart) {
        nonLoadingMissStart = Date.now();
      } else if (Date.now() - nonLoadingMissStart >= 1200) {
        break;
      }

      await waitTick(45);
    }

    if (secretKey) {
      sendLog(`Copied 2FA Secret Key (${secretKey.slice(0, 6)}... via attempt ${copyAttempt + 1}).`);
      break;
    }

    sendLog(`2FA Secret Key copy failed (attempt ${copyAttempt + 1}/3) — going Back and retrying...`);
    const backBtn = await waitForElement(
      ctx.tabId,
      ["Back", 'button[aria-label*="Back" i]', '[role="button"][aria-label*="Back" i]'],
      800
    );
    if (backBtn) {
      await clickElement(ctx.tabId, [
        "Back",
        'button[aria-label*="Back" i]',
        '[role="button"][aria-label*="Back" i]',
      ]).catch(() => {});
      await waitTick(META_FAST.short);
    } else {
      await ensureNavigatedToAccountsCenter(ctx, TWO_FACTOR_URL, "Authenticator 2FA");
    }
    await waitTick(META_FAST.short);
  }

  if (!secretKey) {
    throw new Error("Failed to copy 2FA Secret Key from Authentication app setup after retries");
  }

  currentTwoFaKey = secretKey;
  ctx.twoFaKey = secretKey;

  const setupOrEnterBtn = await waitForElement(
    ctx.tabId,
    ["Enter code", "Setup", "Set up", "Next", "Continue"],
    1600
  );
  if (setupOrEnterBtn) {
    await clickElement(ctx.tabId, ["Enter code", "Setup", "Set up", "Next", "Continue"]).catch(
      () => {}
    );
    await waitTick(META_FAST.short);
  }

  const connectTargets = [
    "Connect device",
    "Name this device",
    "Name your device",
    "Device name",
    'input[placeholder*="name" i]',
    'input[aria-label*="name" i]',
    'input[name*="device" i]',
    'input[aria-label*="device" i]',
    'input[placeholder*="device" i]',
  ];
  const getCodeOrOtpTargets = [
    "Get your code",
    "Enter the 6-digit code",
    "Enter confirmation code",
    'input[autocomplete="one-time-code"]',
    'input[name*="code" i]',
    'input[placeholder*="code" i]',
    'input[aria-label*="code" i]',
    'input[maxlength="6"]',
    'input[maxlength="1"]',
    'input[inputmode="numeric"]',
  ];

  const combinedHit = await waitForElement(
    ctx.tabId,
    [...connectTargets, ...getCodeOrOtpTargets],
    WAITS.pollElement
  );
  if (!combinedHit) {
    throw new Error('"Connect device" or "Get your code" / OTP screen did not appear');
  }

  if (connectTargets.includes(combinedHit)) {
    const deviceInputSel = [
      'input[placeholder*="name" i]',
      'input[aria-label*="name" i]',
      'input[name*="name" i]',
      'input[name*="device" i]',
      'input[aria-label*="device" i]',
      'input[placeholder*="device" i]',
      'input[type="text"]:not([autocomplete="one-time-code"]):not([maxlength="6"])',
      'input:not([type]):not([autocomplete="one-time-code"]):not([maxlength="6"])',
    ];
    const combinedDeviceSel = deviceInputSel.join(", ");

    for (let devTry = 0; devTry < 3; devTry++) {
      const devInput = await waitForElement(ctx.tabId, deviceInputSel, 2000);
      if (devInput) {
        await fillInput(ctx.tabId, `${devInput}, ${combinedDeviceSel}`, "SEXY HASAN", {
          verifyDelayMs: META_FAST.verifyDelayMs,
          maxFillAttempts: 3,
        });
        await waitTick(META_FAST.inputSettle);
        sendLog('Filled device name "SEXY HASAN" on Connect device screen.');
      }

      const devNext = await waitForElement(
        ctx.tabId,
        ["Next", "Continue", "Get your code", 'button[type="submit"]'],
        2000
      );
      if (devNext) {
        await clickElement(
          ctx.tabId,
          ["Next", "Continue", "Get your code", 'button[type="submit"]'],
          2000
        ).catch(() => {});
      }

      const nextScreenHit = await waitForElement(
        ctx.tabId,
        getCodeOrOtpTargets,
        devTry < 2 ? 1800 : WAITS.pollElement
      );
      if (nextScreenHit) {
        break;
      }

      const stillOnConnect = await waitForElement(
        ctx.tabId,
        ["Connect device", "Name this device"],
        120,
        { autoScroll: false }
      );
      if (!stillOnConnect) {
        break;
      }
    }

    await syncAndWaitForScreen(
      ctx,
      getCodeOrOtpTargets,
      WAITS.pollElement,
      '"Get your code" / 6-digit Authenticator OTP input screen did not appear'
    );
  }

  const codeInputCheck = [
    'input[autocomplete="one-time-code"]',
    'input[name*="code" i]',
    'input[placeholder*="code" i]',
    'input[aria-label*="code" i]',
    'input[maxlength="6"]',
    'input[maxlength="1"]',
    'input[inputmode="numeric"]',
  ];
  const isCodeInputVisible = await waitForElement(ctx.tabId, codeInputCheck, 120, { autoScroll: false });
  if (!isCodeInputVisible) {
    await clickElement(ctx.tabId, ["Get your code", "Next", "Continue"], 1800).catch(() => {});
    await syncAndWaitForScreen(
      ctx,
      codeInputCheck,
      WAITS.pollElement,
      "6-digit Authenticator OTP input field did not appear"
    );
  }

  if (typeof TotpHelper === "undefined" || typeof TotpHelper.generateTotpCode !== "function") {
    throw new Error("TOTP helper not loaded");
  }
  const totpOtp = await TotpHelper.generateTotpCode(secretKey);
  sendLog(`Generated 6-digit Authenticator OTP: ${totpOtp}`);

  await fillOtpCode(ctx.tabId, totpOtp, { verifyDelayMs: META_FAST.verifyDelayMs, maxFillAttempts: 3 });
  await waitTick(META_FAST.inputSettle);

  const nextBtn = await waitForElement(
    ctx.tabId,
    ["Next", "Continue", "Confirm", "Verify", 'button[type="submit"]'],
    WAITS.pollElement
  );
  if (!nextBtn) {
    throw new Error('"Next" button not found after entering 6-digit Authenticator OTP');
  }
  await clickElement(ctx.tabId, ["Next", "Continue", "Confirm", "Verify", 'button[type="submit"]']);

  const doneReady = await syncAndWaitForScreen(
    ctx,
    [
      "Your two-factor authentication has been set up",
      "Two-factor authentication is on",
      "two-factor authentication has been set up",
      "Done",
    ],
    WAITS.pollElement,
    '"Your two-factor authentication has been set up" screen did not appear'
  );
  sendLog(`Authenticator setup confirmed ("${doneReady}").`);

  const doneBtn = await waitForElement(ctx.tabId, ["Done", "Finish", "Close", "OK"], 3500);
  if (doneBtn) {
    await clickElement(ctx.tabId, ["Done", "Finish", "Close", "OK"]);
    await waitTick(META_FAST.short);
    sendLog('Clicked "Done" on Authenticator 2FA setup.');
  }
}

// Step 7 (part 1): open_contact_points_delete
async function stepOpenContactPointsDelete(ctx) {
  sendLog(`Opening ${CONTACT_POINTS_URL} to delete email...`);
  await ensureNavigatedToAccountsCenter(ctx, CONTACT_POINTS_URL, "Contact Points delete");
}

// Step 7 (part 2): delete_contact_email
async function stepDeleteContactEmail(ctx) {
  const shouldAbort = () =>
    !globalState.isRunning || (ctx.runToken && activeRunToken !== ctx.runToken);

  const candidateEmails = [ctx.email, ctx.initialGmail, currentEmail, currentInitialGmail].filter(
    Boolean
  );
  const deleteSuccessTargets = [
    "Email address deleted",
    "Email deleted",
    "Removed email address",
    "Email address removed",
    "Your email address has been deleted",
  ];
  const deleteConfirmModalTargets = [
    "Delete email address?",
    "You'll no longer be able to use this email address",
  ];

  const earlySuccess = await waitForElement(ctx.tabId, deleteSuccessTargets, 100, { autoScroll: false });
  if (earlySuccess) {
    sendLog(`Confirmed "${earlySuccess}" — ready to save Vault credentials.`);
    return;
  }

  let alreadyInDeleteModal = Boolean(
    await waitForElement(ctx.tabId, deleteConfirmModalTargets, 100, { autoScroll: false })
  );

  if (!alreadyInDeleteModal) {
    const emailTargets = [
      ...candidateEmails,
      'button[aria-label*="@" i]',
      '[role="button"][aria-label*="@" i]',
      'a[href*="email" i]',
      "@",
    ];

    const emailRow = await waitForElement(ctx.tabId, emailTargets, WAITS.pollElement);
    if (!emailRow) {
      const lateSuccess = await waitForElement(ctx.tabId, deleteSuccessTargets, 250, { autoScroll: false });
      if (lateSuccess) {
        sendLog(`Confirmed "${lateSuccess}" — ready to save Vault credentials.`);
        return;
      }
      alreadyInDeleteModal = Boolean(
        await waitForElement(ctx.tabId, deleteConfirmModalTargets, 100, { autoScroll: false })
      );
      if (!alreadyInDeleteModal) {
        throw new Error("Email entry not found on Contact Points page to delete");
      }
    } else {
      await clickElement(ctx.tabId, [...candidateEmails, emailRow]);
      await waitTick(META_FAST.short);

      const modalOpenedEarly = await waitForElement(ctx.tabId, deleteConfirmModalTargets, 140, { autoScroll: false });
      if (!modalOpenedEarly) {
        const deleteTargets = [
          "Delete email",
          "Delete Email",
          "Delete email address",
          "Remove email",
          "Remove",
          "Delete",
        ];
        const deleteBtn = await waitForElement(ctx.tabId, deleteTargets, WAITS.pollElement);
        if (!deleteBtn) {
          throw new Error('"Delete Email" / "Remove" button not found');
        }
        const preRes =
          typeof clickDeleteEmailConfirmButton === "function"
            ? await clickDeleteEmailConfirmButton(ctx.tabId, { allowPreConfirm: true })
            : { clicked: false };
        if (!preRes || !preRes.clicked) {
          await clickElement(ctx.tabId, [deleteBtn, ...deleteTargets]);
        }
        await waitTick(META_FAST.short);
      }
    }
  }

  const confirmDeadline = Date.now() + 16000;
  let lastActionAt = 0;
  let submittedDeleteAction = false;

  while (Date.now() < confirmDeadline) {
    if (shouldAbort()) throw new Error("Aborted");

    const deletedHit = await waitForElement(ctx.tabId, deleteSuccessTargets, 110, { autoScroll: false });
    if (deletedHit) {
      sendLog(`Confirmed "${deletedHit}" (${candidateEmails[0] || "email"}) — ready to save!`);
      return;
    }

    if (Date.now() - lastActionAt >= 280) {
      const pwVisible = await waitForElement(ctx.tabId, ['input[type="password"]'], 90, { autoScroll: false });
      if (pwVisible) {
        const passCheck = await fillPasswordFieldIfVisible(ctx, 350);
        if (passCheck.filled) {
          lastActionAt = Date.now();
          submittedDeleteAction = true;
          sendLog("Auto-filled password to confirm email deletion.");
          await clickElement(
            ctx.tabId,
            ["Continue", "Confirm", "Delete", "Remove", "Submit", 'button[type="submit"]'],
            2500
          ).catch(() => {});
          await waitTick(META_FAST.short);
          continue;
        }
      }

      const confirmRes =
        typeof clickDeleteEmailConfirmButton === "function"
          ? await clickDeleteEmailConfirmButton(ctx.tabId, { allowPreConfirm: true })
          : { clicked: false, inDeleteConfirmModal: false };

      if (confirmRes && confirmRes.clicked) {
        lastActionAt = Date.now();
        submittedDeleteAction = true;
        sendLog(`Clicked "${confirmRes.label}" to confirm email deletion.`);
        await waitTick(META_FAST.short);
        continue;
      }

      if (!confirmRes || !confirmRes.inDeleteConfirmModal) {
        const confirmBtn = await waitForElement(
          ctx.tabId,
          ["Delete", "Remove", "Confirm", "Continue"],
          100,
          { autoScroll: false }
        );
        if (confirmBtn) {
          lastActionAt = Date.now();
          submittedDeleteAction = true;
          await clickElement(
            ctx.tabId,
            [confirmBtn, "Delete", "Remove", "Confirm", "Continue"],
            1600
          ).catch(() => {});
          await waitTick(META_FAST.short);
          continue;
        }
      }
    }

    if (submittedDeleteAction) {
      const stillInModal = await waitForElement(ctx.tabId, deleteConfirmModalTargets, 80, { autoScroll: false });
      if (!stillInModal) {
        const stillHasEmail = await waitForElement(ctx.tabId, candidateEmails, 90, { autoScroll: false });
        const onHomeOrContact = await waitForElement(
          ctx.tabId,
          ["Meta Security Checkup", "Add new contact info", "Add new contact"],
          90,
          { autoScroll: false }
        );
        if (onHomeOrContact && !stillHasEmail) {
          sendLog(`Deleted email confirmed on Accounts Center (${candidateEmails[0] || "email"}) — ready to save!`);
          return;
        }
      }
    }

    await waitTick(40);
  }

  throw new Error('Timed out waiting for "Email address deleted" confirmation');
}

// Step 8 (part 1): save_credentials (Save Number, Password, 2FA Key to Vault + XLSX)
async function stepSaveCredentials(ctx) {
  const countryCode = normalizeCountryCode(
    ctx.phone2faCountry || ctx.countryCode || currentCountryCode
  );
  const countryConfig = COUNTRY_2FA_CONFIGS[countryCode] || COUNTRY_2FA_CONFIGS.US;
  const savedPhone =
    countryCode === "BD"
      ? ctx.phone2fa || currentPhone2fa || ""
      : ctx.phone2faNational
      ? `${countryConfig.dialCode}${ctx.phone2faNational}`
      : ctx.phone2fa || currentPhone2fa || "";

  const record = {
    phone: savedPhone,
    password: ctx.password || currentAccountPassword || "",
    twoFaKey: ctx.twoFaKey || currentTwoFaKey || "",
    initialGmail: ctx.initialGmail || currentInitialGmail || "",
    email: ctx.email || currentEmail || "",
    username: ctx.username || currentUsername || "",
    dob: ctx.dob || currentDob || { month: 6, day: 15, year: 1999 },
    country: countryCode,
    createdAt: new Date().toISOString(),
  };

  if (!record.phone || !record.twoFaKey) {
    throw new Error("Cannot save Vault record: phone or 2FA key is missing");
  }

  const stored = await chrome.storage.local.get(["savedAccounts", "savedCredentials"]);
  const baseList =
    Array.isArray(stored.savedAccounts) && stored.savedAccounts.length > 0
      ? stored.savedAccounts
      : Array.isArray(stored.savedCredentials)
        ? stored.savedCredentials
        : [];
  const existingList = baseList.slice();
  const dedupKey = record.phone + "|" + record.twoFaKey;
  const existingIdx = existingList.findIndex(
    (item) => item && `${item.phone || ""}|${item.twoFaKey || ""}` === dedupKey
  );
  if (existingIdx >= 0) {
    existingList[existingIdx] = record;
  } else {
    existingList.push(record);
  }

  await chrome.storage.local.set({
    savedAccounts: existingList,
    savedCredentials: existingList,
    latestCredentials: record,
  });

  // Automatically export / update meta_vault.xlsx file
  if (
    typeof VaultXlsx !== "undefined" &&
    typeof VaultXlsx.buildAccountsXlsxDataUrl === "function" &&
    chrome.downloads &&
    typeof chrome.downloads.download === "function"
  ) {
    try {
      const xlsxUrl = VaultXlsx.buildAccountsXlsxDataUrl(existingList);
      await chrome.downloads.download({
        url: xlsxUrl,
        filename: "meta_vault.xlsx",
        conflictAction: "overwrite",
        saveAs: false,
      });
      sendLog(`Saved to meta_vault.xlsx (#${existingList.length}).`);
    } catch {}
  }

  const credPayload = {
    type: "credentialsUpdated",
    savedCount: existingList.length,
    latestCredentials: record,
  };
  chrome.runtime.sendMessage(credPayload).catch(() => {});
  if (currentTabId && chrome.tabs && typeof chrome.tabs.sendMessage === "function") {
    chrome.tabs.sendMessage(currentTabId, credPayload).catch(() => {});
  }

  sendLog(
    `Vault Saved (#${existingList.length}): ${record.phone} | 2FA: ${record.twoFaKey}`
  );
  broadcastState();
}

// Step 8 (part 2): clear_and_next
async function stepClearAndNext(ctx) {
  sendLog("Clearing tab & session for next account cycle...");
  const oldTabId = ctx.tabId;

  await clearBrowserSession(ctx, { silent: true }).catch(() => {});
  await applySessionNetworkProfile(false).catch(() => false);

  if (chrome.tabs && typeof chrome.tabs.create === "function") {
    try {
      const freshTab = await withTimeout(
        chrome.tabs.create({ url: "about:blank", active: true }),
        2000,
        null
      );
      if (freshTab && freshTab.id) {
        ctx.tabId = freshTab.id;
        currentTabId = freshTab.id;
        if (oldTabId && oldTabId !== freshTab.id && typeof chrome.tabs.remove === "function") {
          await withTimeout(chrome.tabs.remove(oldTabId), 1200, null).catch(() => {});
        }
      }
    } catch {}
  }

  await prepareFreshBrowserSession(ctx).catch(() => {});

  currentInitialGmail = "";
  currentEmail = "";
  currentEmailToken = "";
  currentUsername = "";
  currentDob = { month: 6, day: 15, year: 1999 };
  currentPhone2fa = "";
  currentTwoFaKey = "";

  globalState.taskCount += 1;
  broadcastState(true);
  sendLog(`Cycle #${globalState.taskCount} completed — restarting fresh tab.`);

  const cooldownMs = randomInt(WAITS.cooldownMinMs, WAITS.cooldownMaxMs);
  await interruptibleSleep(cooldownMs, ctx.runToken, "Cooling down");
}

const stepHandlers = {
  open_meta: stepOpenMeta,
  click_login: stepClickLogin,
  click_mobile_option: stepClickMobileOption,
  fill_random_gmail: stepFillRandomGmail,
  click_continue_meta: stepClickContinueMeta,
  fill_dob_password: stepFillDobPassword,
  click_continue_meta2: stepClickContinueMeta2,
  fill_username: stepFillUsername,
  click_continue_meta3: stepClickContinueMeta3,
  meta_otp_switch_tempmail: stepMetaOtpSwitchTempMail,
  open_muse: stepOpenMuse,
  fill_muse_email: stepFillMuseEmail,
  click_continue_muse: stepClickContinueMuse,
  fill_muse_code: stepFillMuseCode,
  handle_verification_and_selfie: stepHandleVerificationAndSelfie,
  waitlist_check: stepWaitlistCheck,
  open_2fa_url: stepOpen2faUrl,
  click_get_started: stepClickGetStarted,
  click_sms_whatsapp: stepClickSmsWhatsapp,
  click_continue_2fa: stepClickContinue2fa,
  fill_phone_2fa: stepFillPhone2fa,
  click_next_2fa: stepNext2fa,
  open_contact_points: stepOpenContactPoints,
  click_add_contact: stepClickAddContact,
  click_add_mobile: stepClickAddMobile,
  fill_phone_contact: stepFillPhoneContact,
  open_2fa_auth_url: stepOpen2faAuthUrl,
  setup_2fa_authenticator: stepSetup2faAuthenticator,
  open_contact_points_delete: stepOpenContactPointsDelete,
  delete_contact_email: stepDeleteContactEmail,
  save_credentials: stepSaveCredentials,
  clear_and_next: stepClearAndNext,
};

let keepAlivePort = null;
let keepAliveInterval = null;
const KEEP_ALIVE_ALARM = "meta-ai-auto-task-keepalive";
let consecutiveRateLimits = 0;

function startKeepAlive() {
  if (keepAliveInterval) return;

  keepAliveInterval = setInterval(() => {
    if (!globalState.isRunning) return;
    chrome.runtime.getPlatformInfo(() => {});
  }, 20000);

  if (chrome.alarms && typeof chrome.alarms.create === "function") {
    chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.5 });
  }
}

function stopKeepAlive() {
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
  }
  if (chrome.alarms && typeof chrome.alarms.clear === "function") {
    chrome.alarms.clear(KEEP_ALIVE_ALARM).catch(() => {});
  }
}

async function persistWorkerSession(isRunning, resetStartTime = false) {
  try {
    const data = {
      workerState: { ...globalState, isRunning: Boolean(isRunning) },
      currentTabId,
    };
    if (resetStartTime) {
      data.workerStartTime = null;
    } else if (isRunning) {
      const existing = await chrome.storage.local.get(["workerStartTime"]);
      if (!existing.workerStartTime) {
        data.workerStartTime = Date.now();
      }
    }
    await chrome.storage.local.set(data);
  } catch {}
}

function isRateLimitErrorMessage(errMsg) {
  return /rate limit|429|temporarily blocked|too many requests|action blocked/i.test(
    String(errMsg || "")
  );
}

async function executeStepWithRetry(stepName, ctx) {
  const handler = stepHandlers[stepName];
  if (!handler) {
    throw new Error(`No handler defined for step: ${stepName}`);
  }

  let lastError = null;
  let attempt = 0;
  let networkRecoveries = 0;

  while (attempt <= MAX_STEP_RETRIES) {
    if (!globalState.isRunning || activeRunToken !== ctx.runToken) {
      throw new Error("Aborted");
    }

    try {
      if (attempt > 0 || networkRecoveries > 0) {
        if (attempt > 0) {
          const delayMs = 220 * attempt + randomInt(30, 90);
          sendLog(`Retrying step "${stepName}" (${attempt}/${MAX_STEP_RETRIES})...`);
          await waitTick(delayMs);
        }
        if (!globalState.isRunning || activeRunToken !== ctx.runToken) {
          throw new Error("Aborted");
        }
        const refreshedTab = await syncActiveTabId(ctx.tabId, { stickToPreferred: true });
        if (refreshedTab) {
          ctx.tabId = refreshedTab;
          currentTabId = refreshedTab;
        }
      }

      if (ctx.tabId && stepName !== "open_meta" && stepName !== "clear_and_next") {
        if (typeof inspectTabHealth === "function" && typeof recoverFromNetworkOrLoading === "function") {
          const health = await inspectTabHealth(ctx.tabId);
          if (health.isNetworkError || health.isOffline || health.isLoading || health.isBlankShell) {
            await recoverFromNetworkOrLoading(ctx.tabId);
          }
        }
        const rateStatus = await detectRateLimitOrBlock(ctx.tabId);
        if (rateStatus && rateStatus.accessDenied) {
          throw new Error(`ACCESS_DENIED_RESET:${rateStatus.reason || "access denied"}`);
        }
        if (rateStatus && rateStatus.limited) {
          throw new Error(`Rate limit detected on Meta (${rateStatus.reason})`);
        }
      }

      await handler(ctx);
      consecutiveRateLimits = 0;
      return;
    } catch (err) {
      lastError = err;
      const msg = err && err.message ? err.message : String(err);

      if (
        !globalState.isRunning ||
        activeRunToken !== ctx.runToken ||
        msg === "Aborted" ||
        msg.startsWith("PASSWORD_HIDE_RESET:") ||
        msg.startsWith("ACCESS_DENIED_RESET:") ||
        msg.startsWith("LOGIN_FAILURE_RESET:")
      ) {
        throw err;
      }

      if (isRateLimitErrorMessage(msg)) {
        throw err;
      }

      sendLog(`Step "${stepName}" attempt ${attempt + 1} issue: ${msg}`);

      if (
        ctx.tabId &&
        networkRecoveries < 3 &&
        typeof inspectTabHealth === "function" &&
        typeof recoverFromNetworkOrLoading === "function"
      ) {
        const health = await inspectTabHealth(ctx.tabId);
        if (health.isNetworkError || health.isOffline || health.isLoading || health.isBlankShell) {
          networkRecoveries += 1;
          sendLog(
            `Detected browser/network loading issue on "${stepName}" — recovering without cycle reset (${networkRecoveries}/3)...`
          );
          await recoverFromNetworkOrLoading(ctx.tabId);
          continue;
        }
      }

      if (attempt < MAX_STEP_RETRIES && ctx.tabId && !stepName.startsWith("open_")) {
        const pageState = await detectRateLimitOrBlock(ctx.tabId);
        if (pageState && pageState.accessDenied) {
          throw new Error(`ACCESS_DENIED_RESET:${pageState.reason || "access denied"}`);
        }
        if (pageState && pageState.limited) {
          throw new Error(`Rate limit detected on Meta (${pageState.reason})`);
        }
      }

      attempt += 1;
    }
  }

  throw lastError || new Error(`Step ${stepName} failed`);
}

async function runStateMachine(runToken, maxCycles = Infinity) {
  const context = {
    runToken,
    tabId: currentTabId,
    initialGmail: currentInitialGmail,
    email: currentEmail,
    token: currentEmailToken,
    password: currentAccountPassword,
    countryCode: currentCountryCode,
    gmailGeneratedInCycle: false,
    emailGeneratedInCycle: false,
    dob: null,
    username: "",
    displayName: "",
    phone2fa: "",
    phone2faNational: "",
    phone2faCountry: "",
    twoFaKey: "",
    passwordHideResets: 0,
    preservingPasswordHideCount: false,
  };

  let completedInRun = 0;
  while (globalState.isRunning && activeRunToken === runToken && completedInRun < maxCycles) {
    resetCycleContext(context);

    try {
      for (const stepName of STEPS) {
        if (!globalState.isRunning || activeRunToken !== runToken) {
          return;
        }

        globalState.currentStep = stepName;
        broadcastState();

        await executeStepWithRetry(stepName, context);

        if (!globalState.isRunning || activeRunToken !== runToken) {
          return;
        }

        await waitTick(WAITS.stepPause);
      }
      completedInRun += 1;
    } catch (err) {
      const errorMessage = err && err.message ? err.message : String(err);
      if (
        !globalState.isRunning ||
        activeRunToken !== runToken ||
        errorMessage === "Aborted"
      ) {
        sendLog("Automation stopped.");
        return;
      }

      if (errorMessage.startsWith("PASSWORD_HIDE_RESET:")) {
        sendLog("Password hidden on DOB page — restarting clean cycle immediately...");
        await interruptibleSleep(450, runToken, "Restarting clean session");
        continue;
      }

      if (errorMessage.startsWith("ACCESS_DENIED_RESET:") || errorMessage.startsWith("LOGIN_FAILURE_RESET:")) {
        sendLog(
          errorMessage.startsWith("LOGIN_FAILURE_RESET:")
            ? "Meta Login failure (incorrect email/password) — clearing session & restarting clean cycle..."
            : "Meta showed Access Denied — clearing cookies & reloading Meta..."
        );
        const oldTabId = context.tabId;
        await clearBrowserSession(context, { silent: false }).catch(() => {});
        await applySessionNetworkProfile(false).catch(() => false);
        if (chrome.tabs && typeof chrome.tabs.create === "function") {
          try {
            const freshTab = await withTimeout(
              chrome.tabs.create({ url: "about:blank", active: true }),
              2000,
              null
            );
            if (freshTab && freshTab.id) {
              context.tabId = freshTab.id;
              currentTabId = freshTab.id;
              if (oldTabId && oldTabId !== freshTab.id && typeof chrome.tabs.remove === "function") {
                await withTimeout(chrome.tabs.remove(oldTabId), 1200, null).catch(() => {});
              }
            }
          } catch {}
        }
        await prepareFreshBrowserSession(context).catch(() => {});
        await interruptibleSleep(300, runToken, "Reloading fresh Meta session");
        continue;
      }

      console.error(`[StateMachine] Error in step ${globalState.currentStep}:`, err);
      sendLog(`Error at [${globalState.currentStep}]: ${errorMessage}`);

      if (isRateLimitErrorMessage(errorMessage)) {
        consecutiveRateLimits += 1;
        const rateDelay = Math.min(
          WAITS.rateLimitMaxCooldownMs,
          WAITS.rateLimitBaseCooldownMs * consecutiveRateLimits
        );
        sendLog(`Backing off for ${Math.round(rateDelay / 1000)}s due to rate limit...`);
        await clearCookiesForTargetDomains().catch(() => {});
        await clearPageStorage(context.tabId).catch(() => {});
        await applySessionNetworkProfile(false).catch(() => {});
        await interruptibleSleep(rateDelay, runToken, "Rate-limit backoff");
      } else {
        sendLog("Clearing site cookies and restarting cycle...");
        await clearCookiesForTargetDomains().catch(() => {});
        await clearPageStorage(context.tabId).catch(() => {});
        await applySessionNetworkProfile(false).catch(() => {});
        await interruptibleSleep(1200, runToken, "Recovering & restarting");
      }
    }
  }
}

let activeRunPromise = null;

async function startWorker(passwordFromPopup, countryFromPopup, maxCycles = Infinity) {
  if (globalState.isRunning) {
    return;
  }

  let passwordToUse = typeof passwordFromPopup === "string" ? passwordFromPopup : "";
  if (!passwordToUse) {
    try {
      const stored = await chrome.storage.local.get(["accountPassword"]);
      if (stored && typeof stored.accountPassword === "string") {
        passwordToUse = stored.accountPassword;
      }
    } catch {}
  }

  if (passwordToUse.length < 6) {
    throw new Error("Please enter an account password (at least 6 characters).");
  }

  let countryToUse = typeof countryFromPopup === "string" ? countryFromPopup : "";
  if (!countryToUse) {
    try {
      const storedCountry = await chrome.storage.local.get(["selectedCountry"]);
      if (storedCountry && typeof storedCountry.selectedCountry === "string") {
        countryToUse = storedCountry.selectedCountry;
      }
    } catch {}
  }
  currentCountryCode = normalizeCountryCode(countryToUse || currentCountryCode);

  currentAccountPassword = passwordToUse;
  await chrome.storage.local
    .set({
      accountPassword: passwordToUse,
      selectedCountry: currentCountryCode,
    })
    .catch(() => {});

  activeRunToken += 1;
  const runToken = activeRunToken;

  globalState.isRunning = true;
  globalState.currentStep = "starting";
  consecutiveRateLimits = 0;

  startKeepAlive();
  await persistWorkerSession(true, false);

  sendLog(
    `Worker started (2FA Country: ${COUNTRY_2FA_CONFIGS[currentCountryCode].name} ${COUNTRY_2FA_CONFIGS[currentCountryCode].dialCode}).`
  );
  broadcastState(true);

  if (typeof findTargetWebTab === "function") {
    const initialTab = await findTargetWebTab(currentTabId).catch(() => null);
    if (initialTab && initialTab.id) {
      currentTabId = initialTab.id;
      ensureOverlayInjected(currentTabId);
    }
  }

  activeRunPromise = runStateMachine(runToken, maxCycles)
    .catch((err) => {
      console.error("[Worker] Unhandled state machine error:", err);
      throw err;
    })
    .finally(() => {
      if (activeRunToken === runToken && Number.isFinite(maxCycles)) {
        globalState.isRunning = false;
        globalState.currentStep = "idle";
        stopKeepAlive();
        persistWorkerSession(false, true).catch(() => {});
        broadcastState(true);
      }
    });
}

async function startWorkerAndWait(passwordFromPopup, countryFromPopup, maxCycles = 1) {
  await startWorker(passwordFromPopup, countryFromPopup, maxCycles);
  if (activeRunPromise) {
    await activeRunPromise;
  }
  return {
    taskCount: globalState.taskCount,
    state: { ...globalState },
    logs: [...logHistory],
  };
}

async function stopWorker() {
  activeRunToken += 1;
  globalState.isRunning = false;
  globalState.currentStep = "idle";
  stopKeepAlive();
  await persistWorkerSession(false, true);
  sendLog("Worker stopped by user.");
  broadcastState(true);
}

async function getSavedCredentialsCount() {
  const stored = await chrome.storage.local.get(["savedAccounts", "savedCredentials"]);
  const list =
    Array.isArray(stored.savedAccounts) && stored.savedAccounts.length > 0
      ? stored.savedAccounts
      : Array.isArray(stored.savedCredentials)
        ? stored.savedCredentials
        : [];
  return list.length;
}

async function downloadCredentialsFile() {
  const stored = await chrome.storage.local.get(["savedAccounts", "savedCredentials"]);
  const accounts =
    Array.isArray(stored.savedAccounts) && stored.savedAccounts.length > 0
      ? stored.savedAccounts
      : Array.isArray(stored.savedCredentials)
        ? stored.savedCredentials
        : [];

  if (accounts.length === 0) {
    return { ok: false, error: "No saved accounts available to download." };
  }

  const xlsxDataUrl =
    typeof VaultXlsx !== "undefined" && typeof VaultXlsx.buildAccountsXlsxDataUrl === "function"
      ? VaultXlsx.buildAccountsXlsxDataUrl(accounts)
      : "";

  if (!xlsxDataUrl) {
    return { ok: false, error: "XLSX generator unavailable." };
  }

  try {
    const downloadId = await chrome.downloads.download({
      url: xlsxDataUrl,
      filename: "meta_vault.xlsx",
      saveAs: true,
    });
    sendLog(`Triggered XLSX download for ${accounts.length} account(s) (ID: ${downloadId}).`);
    return { ok: true, count: accounts.length, downloadId };
  } catch {
    const downloadId = await chrome.downloads.download({
      url: xlsxDataUrl,
      filename: "meta_vault.xlsx",
      saveAs: false,
    });
    sendLog(`Downloaded meta_vault.xlsx (${accounts.length} account(s), ID: ${downloadId}).`);
    return { ok: true, count: accounts.length, downloadId };
  }
}

async function resumeWorkerIfInterrupted() {
  try {
    const stored = await chrome.storage.local.get([
      "workerState",
      "accountPassword",
      "selectedCountry",
      "currentTabId",
    ]);
    if (stored.selectedCountry) {
      currentCountryCode = normalizeCountryCode(stored.selectedCountry);
    }
    if (stored.workerState && stored.workerState.isRunning) {
      if (typeof stored.workerState.taskCount === "number") {
        globalState.taskCount = stored.workerState.taskCount;
      }
      if (stored.currentTabId) {
        currentTabId = stored.currentTabId;
      }
      if (stored.accountPassword && stored.accountPassword.length >= 6) {
        sendLog("Service worker woke up; resuming active automation...");
        await startWorker(stored.accountPassword, currentCountryCode);
      } else {
        globalState.isRunning = false;
        globalState.currentStep = "idle";
        await persistWorkerSession(false, true);
      }
    }
  } catch {}
}

chrome.runtime.onStartup.addListener(() => {
  resumeWorkerIfInterrupted().catch(() => {});
});

if (chrome.alarms && typeof chrome.alarms.onAlarm?.addListener === "function") {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === KEEP_ALIVE_ALARM) {
      if (globalState.isRunning) {
        chrome.runtime.getPlatformInfo(() => {});
      } else {
        resumeWorkerIfInterrupted().catch(() => {});
      }
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "popup-keepalive" || port.name === "metaAiKeepAlive") {
    keepAlivePort = port;
    port.onDisconnect.addListener(() => {
      if (keepAlivePort === port) {
        keepAlivePort = null;
      }
    });
  }
});

const MUSE_QUEST_GUARD_STEPS = new Set([
  "open_muse",
  "fill_muse_email",
  "click_continue_muse",
  "fill_muse_code",
  "handle_verification_and_selfie",
  "waitlist_check",
]);
let lastQuestTabRedirectAt = 0;

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const updatedUrl = (changeInfo && changeInfo.url) || (tab && tab.url) || "";
    if (
      globalState.isRunning &&
      tabId === currentTabId &&
      MUSE_QUEST_GUARD_STEPS.has(globalState.currentStep) &&
      typeof isMetaQuestUrl === "function" &&
      isMetaQuestUrl(updatedUrl) &&
      Date.now() - lastQuestTabRedirectAt >= 750
    ) {
      lastQuestTabRedirectAt = Date.now();
      sendLog(`Blocked Meta Quest redirect (${updatedUrl}) — opening ${MUSE_ACCESS_URL} immediately...`);
      chrome.tabs.update(tabId, { url: MUSE_ACCESS_URL }).catch(() => {});
      return;
    }

    if (changeInfo.status === "complete" && tab && isSupportedOverlayUrl(tab.url)) {
      ensureOverlayInjected(tabId);
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false;
  }

  if (message.action === "setCountry") {
    currentCountryCode = normalizeCountryCode(message.country);
    chrome.storage.local.set({ selectedCountry: currentCountryCode }).catch(() => {});
    sendResponse({ ok: true, country: currentCountryCode });
    return true;
  }

  if (message.action === "start") {
    startWorker(message.password, message.country)
      .then(() => {
        sendResponse({
          ok: true,
          state: { ...globalState },
          country: currentCountryCode,
        });
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : String(err),
          state: { ...globalState },
          country: currentCountryCode,
        });
      });
    return true;
  }

  if (message.action === "stop") {
    stopWorker()
      .then(() => {
        sendResponse({
          ok: true,
          state: { ...globalState },
          country: currentCountryCode,
        });
      })
      .catch(() => {
        sendResponse({
          ok: false,
          state: { ...globalState },
          country: currentCountryCode,
        });
      });
    return true;
  }

  if (message.action === "getState") {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(["selectedCountry"]);
        if (stored && typeof stored.selectedCountry === "string") {
          currentCountryCode = normalizeCountryCode(stored.selectedCountry);
        }
      } catch {}
      const count = await getSavedCredentialsCount().catch(() => 0);
      sendResponse({
        ok: true,
        state: { ...globalState },
        logs: logHistory,
        savedCount: count,
        country: currentCountryCode,
      });
    })();
    return true;
  }

  if (message.action === "downloadCredentials") {
    downloadCredentialsFile()
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) })
      );
    return true;
  }

  if (message.action === "deleteCredentials") {
    chrome.storage.local
      .remove(["savedAccounts", "savedCredentials", "latestCredentials"])
      .then(() => {
        const payload = { type: "credentialsUpdated", savedCount: 0 };
        chrome.runtime.sendMessage(payload).catch(() => {});
        if (currentTabId && chrome.tabs && typeof chrome.tabs.sendMessage === "function") {
          chrome.tabs.sendMessage(currentTabId, payload).catch(() => {});
        }
        sendLog("Deleted all saved Vault credentials.");
        sendResponse({ ok: true, savedCount: 0 });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) })
      );
    return true;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  console.log("[Meta AI Auto Task] Extension v2.0.4 initialized.");
  chrome.storage.local.set({
    state: { ...globalState },
  });
});

if (typeof globalThis !== "undefined") {
  globalThis.__MetaMuseWorker = {
    STEPS,
    WAITS,
    stepHandlers,
    runStateMachine,
    executeStepWithRetry,
    startWorker,
    startWorkerAndWait,
    stopWorker,
    performCheckpointLogoutAndRelogin,
    handleMuseProfileAndPasswordFlow,
    globalState,
    generatePhoneNumberForCountry,
    normalizeCountryCode,
  };
}
