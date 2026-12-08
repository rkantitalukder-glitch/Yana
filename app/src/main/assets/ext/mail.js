const TEMPMAIL_BASE_URL = "https://tempmail.plus";
const TEMPMAIL_DOMAINS = [
  "mailto.plus",
  "fexpost.com",
  "fexbox.org",
  "mailbox.in.ua",
  "rover.info",
  "fextemp.com",
  "any.pink",
  "merepost.com",
];
const DEFAULT_POLL_INTERVAL_MS = 750;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_FETCH_TIMEOUT_MS = 7000;
const MAX_RETRIES = 2;
const SIX_DIGIT_CODE_REGEX = /\b\d{6}\b/;
const usedEmailsInSession = new Set();
let emailNonce = 0;
let domainCursor = -1;

const GMAIL_PREFIXES = [
  "alex", "ryan", "liam", "noah", "emma", "maya", "aria", "owen",
  "caleb", "lucas", "nora", "clara", "ethan", "mason", "logan", "elena",
  "daniel", "nathan", "grace", "hannah", "user", "metauser", "devon", "kieran",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function interruptibleMailSleep(ms, shouldAbort) {
  const endAt = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < endAt) {
    if (typeof shouldAbort === "function" && shouldAbort()) {
      return false;
    }
    if (typeof globalThis.__isAutomationAborted === "function" && globalThis.__isAutomationAborted()) {
      return false;
    }
    const rem = endAt - Date.now();
    await sleep(Math.min(90, rem));
  }
  return true;
}

function secureRandomIndex(max) {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] % max;
  }
  return Math.floor(Math.random() * max);
}

function generateRandomGmail() {
  emailNonce = (emailNonce + 1) % 1679616;
  const prefix = GMAIL_PREFIXES[secureRandomIndex(GMAIL_PREFIXES.length)];
  const suffixChars = "abcdefghijklmnopqrstuvwxyz";
  const c1 = suffixChars[secureRandomIndex(suffixChars.length)];
  const c2 = suffixChars[secureRandomIndex(suffixChars.length)];
  const digits = String(1000 + secureRandomIndex(9000));
  const noncePart = emailNonce.toString(36).slice(-2);
  let candidate = `${prefix}${c1}${c2}${digits}${noncePart}@gmail.com`;
  let guard = 0;
  while (usedEmailsInSession.has(candidate.toLowerCase()) && guard < 10) {
    const extra = String(100 + secureRandomIndex(900));
    candidate = `${prefix}${c1}${extra}${digits}@gmail.com`;
    guard++;
  }
  usedEmailsInSession.add(candidate.toLowerCase());
  return candidate;
}

function createRandomUsername(length = 10) {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const digits = "0123456789";
  const all = letters + digits;
  emailNonce = (emailNonce + 1) % 1679616;
  const timeStampPart = Date.now().toString(36).slice(-4);
  const noncePart = emailNonce.toString(36).padStart(2, "0");
  let result = "meta" + letters.charAt(secureRandomIndex(letters.length)) + timeStampPart + noncePart;
  for (let i = 0; i < length; i++) {
    result += all.charAt(secureRandomIndex(all.length));
  }
  return result;
}

function buildHeaders(token, extraHeaders = {}) {
  const headers = {
    Accept: "application/json",
    "X-Requested-With": "XMLHttpRequest",
    ...extraHeaders,
  };

  if (token) {
    headers["X-Epin"] = token;
  }

  return headers;
}

function parseRetryAfterMs(response) {
  try {
    const raw =
      response && response.headers && typeof response.headers.get === "function"
        ? response.headers.get("Retry-After")
        : null;
    if (!raw) return 0;
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(sec * 1000, 15000);
    }
    const targetMs = Date.parse(raw);
    if (Number.isFinite(targetMs)) {
      return Math.min(Math.max(0, targetMs - Date.now()), 15000);
    }
  } catch {}
  return 0;
}

async function fetchWithRetry(url, options = {}, maxRetries = MAX_RETRIES) {
  let lastError = null;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;
  const shouldAbort = options.shouldAbort;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (typeof shouldAbort === "function" && shouldAbort()) {
      throw new Error("Aborted");
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timerId = null;
    try {
      const fetchOpts = {
        ...options,
        cache: "no-store",
        credentials: "omit",
      };
      delete fetchOpts.timeoutMs;
      delete fetchOpts.shouldAbort;
      if (controller && !fetchOpts.signal) {
        fetchOpts.signal = controller.signal;
      }

      const fetchPromise = fetch(url, fetchOpts);
      const response = await Promise.race([
        fetchPromise,
        new Promise((_, reject) => {
          timerId = setTimeout(() => {
            try {
              if (controller) controller.abort();
            } catch {}
            reject(new Error(`Request timed out after ${timeoutMs}ms for ${url}`));
          }, timeoutMs);
        }),
      ]);

      if (
        response.status === 429 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 529
      ) {
        const retryAfter = parseRetryAfterMs(response);
        const err = new Error(
          `HTTP ${response.status} ${response.statusText || "Rate Limited"} (rate limit) for ${url}`
        );
        err.isRateLimit = response.status === 429;
        err.retryAfterMs = retryAfter;
        throw err;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
      }

      return response;
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        const jitter = secureRandomIndex(300);
        const backoff =
          error && error.isRateLimit
            ? Math.max(error.retryAfterMs || 0, 1200 * Math.pow(2, attempt) + jitter)
            : 400 * (attempt + 1) + jitter;
        const ok = await interruptibleMailSleep(backoff, shouldAbort);
        if (!ok) {
          throw new Error("Aborted");
        }
      }
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }
  }

  throw lastError || new Error(`Request failed after ${maxRetries + 1} attempts`);
}

async function saveTempMailSession(session) {
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ tempMailSession: session });
    }
  } catch {}
}

function stripHtml(html) {
  if (!html || typeof html !== "string") return "";
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isMuseSpecificMail(mail) {
  const combined = [
    mail.from,
    mail.from_mail,
    mail.from_name,
    mail.sender,
    mail.subject,
    mail.text,
    stripHtml(mail.html),
    mail.body,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return (
    combined.includes("muse ai") ||
    combined.includes("muse.ai") ||
    /\bmuse\b/.test(combined)
  );
}

function isTargetServiceMail(mail) {
  const combined = [
    mail.from,
    mail.from_mail,
    mail.from_name,
    mail.sender,
    mail.subject,
    mail.text,
    stripHtml(mail.html),
    mail.body,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return (
    combined.includes("meta ai") ||
    combined.includes("meta.ai") ||
    combined.includes("muse ai") ||
    combined.includes("muse.ai") ||
    combined.includes("facebook") ||
    combined.includes("facebookmail") ||
    combined.includes("accountscenter") ||
    combined.includes("verification") ||
    combined.includes("code") ||
    /\bmeta\b/.test(combined) ||
    /\bmuse\b/.test(combined)
  );
}

function decodeBasicEntities(str) {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&amp;/gi, "&");
}

function extractSixDigitCode(mail) {
  const candidates = [mail.subject, mail.text, mail.body, stripHtml(mail.html)];

  for (const rawField of candidates) {
    if (typeof rawField !== "string" || !rawField) continue;
    const field = decodeBasicEntities(rawField);

    const contextual = field.match(
      /(?:code(?:\s+is)?|otp|verification|confirm(?:ation)?|fb[-:\s]|pin)[:\s#-]*(\d{6})\b/i
    );
    if (contextual && contextual[1]) {
      return contextual[1];
    }

    const strippedColors = field.replace(/#[0-9a-f]{6}\b/gi, " ");
    const match = strippedColors.match(SIX_DIGIT_CODE_REGEX);
    if (match) {
      return match[0];
    }
  }

  return null;
}

async function getInboxMailIds(email, token = "") {
  if (!email) return [];
  try {
    const params = new URLSearchParams({
      email,
      limit: "20",
      epin: token || "",
    });
    const res = await fetchWithRetry(
      `${TEMPMAIL_BASE_URL}/api/mails?${params.toString()}`,
      {
        method: "GET",
        headers: buildHeaders(token),
        timeoutMs: 6000,
      },
      1
    );
    const data = await res.json();
    const list = Array.isArray(data)
      ? data
      : data.mail_list || data.mails || data.list || [];
    return list
      .map((item) => item.mail_id ?? item.id ?? item._id)
      .filter((id) => id !== undefined && id !== null)
      .map((id) => String(id));
  } catch {
    return [];
  }
}

async function getRecentEmailsSet() {
  const combined = new Set(usedEmailsInSession);
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      const data = await chrome.storage.local.get(["recentGeneratedEmails"]);
      if (Array.isArray(data.recentGeneratedEmails)) {
        for (const item of data.recentGeneratedEmails) {
          if (item) combined.add(String(item).toLowerCase());
        }
      }
    }
  } catch {}
  return combined;
}

async function rememberGeneratedEmail(email) {
  const normalized = String(email || "").toLowerCase();
  if (!normalized) return;
  usedEmailsInSession.add(normalized);
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      const data = await chrome.storage.local.get(["recentGeneratedEmails"]);
      const list = Array.isArray(data.recentGeneratedEmails) ? data.recentGeneratedEmails : [];
      if (!list.includes(normalized)) {
        list.push(normalized);
      }
      const trimmed = list.slice(-200);
      await chrome.storage.local.set({ recentGeneratedEmails: trimmed });
    }
  } catch {}
}

async function generateRandomEmail() {
  let lastError = null;
  const recentSet = await getRecentEmailsSet();
  if (domainCursor < 0) {
    domainCursor = secureRandomIndex(TEMPMAIL_DOMAINS.length);
  } else {
    domainCursor =
      (domainCursor + 1 + secureRandomIndex(TEMPMAIL_DOMAINS.length - 1)) %
      TEMPMAIL_DOMAINS.length;
  }

  for (let i = 0; i < TEMPMAIL_DOMAINS.length; i++) {
    let username = createRandomUsername();
    const domain = TEMPMAIL_DOMAINS[(domainCursor + i) % TEMPMAIL_DOMAINS.length];
    let email = `${username}@${domain}`;
    let guard = 0;
    while (recentSet.has(email.toLowerCase()) && guard < 10) {
      username = createRandomUsername();
      email = `${username}@${domain}`;
      guard++;
    }
    const token = "";

    try {
      const inboxParams = new URLSearchParams({
        email,
        limit: "20",
        epin: token,
      });
      const inboxUrl = `${TEMPMAIL_BASE_URL}/api/mails?${inboxParams.toString()}`;
      const inboxRes = await fetchWithRetry(
        inboxUrl,
        {
          method: "GET",
          headers: buildHeaders(token),
          timeoutMs: 5000,
        },
        1
      );

      const inboxData = await inboxRes.json();
      if (inboxData && inboxData.result === false && inboxData.err) {
        throw new Error(inboxData.err.msg || `TempMail Plus error ${inboxData.err.code}`);
      }

      const existingMails = Array.isArray(inboxData)
        ? inboxData
        : inboxData?.mail_list || inboxData?.mails || inboxData?.list || [];
      if (Array.isArray(existingMails) && existingMails.length > 0 && i < 4) {
        continue;
      }

      let hiddenEmail = "";
      try {
        const hiddenParams = new URLSearchParams({ email, epin: token });
        const hiddenRes = await fetchWithRetry(
          `${TEMPMAIL_BASE_URL}/api/box/hidden?${hiddenParams.toString()}`,
          {
            method: "GET",
            headers: buildHeaders(token),
            timeoutMs: 3000,
          },
          0
        );
        if (hiddenRes.ok) {
          const hiddenData = await hiddenRes.json();
          if (hiddenData && hiddenData.email) {
            hiddenEmail = String(hiddenData.email);
          }
        }
      } catch {}

      await rememberGeneratedEmail(email);

      const session = {
        email,
        hiddenEmail,
        token,
        createdAt: Date.now(),
      };
      await saveTempMailSession(session);

      return { email, token, hiddenEmail };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Failed to initialize TempMail Plus inbox");
}

async function fetchMailDetail(mailId, token, email = "", shouldAbort = null) {
  const params = new URLSearchParams({
    email: email || "",
    epin: token || "",
  });
  const url = `${TEMPMAIL_BASE_URL}/api/mails/${encodeURIComponent(
    String(mailId)
  )}?${params.toString()}`;

  const response = await fetchWithRetry(
    url,
    {
      method: "GET",
      headers: buildHeaders(token),
      timeoutMs: 7000,
      shouldAbort,
    },
    MAX_RETRIES
  );

  return response.json();
}

async function waitForCode(
  email,
  token = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  options = {}
) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const shouldAbort = options && options.shouldAbort;
  const preferMuse = Boolean(options && options.preferMuse);
  const museGraceMs = Number.isFinite(options && options.museGraceMs)
    ? options.museGraceMs
    : 5500;
  const museGraceUntil = startedAt + museGraceMs;
  const excludeSet = new Set(
    Array.isArray(options && options.excludeIds)
      ? options.excludeIds.map((id) => String(id))
      : []
  );
  const excludeCodeSet = new Set(
    Array.isArray(options && options.excludeCodes)
      ? options.excludeCodes.map((c) => String(c || "").trim()).filter(Boolean)
      : []
  );
  const checkedNoCodeIds = new Set();

  while (Date.now() < deadline) {
    if (
      (typeof shouldAbort === "function" && shouldAbort()) ||
      (typeof globalThis.__isAutomationAborted === "function" &&
        globalThis.__isAutomationAborted())
    ) {
      return null;
    }

    try {
      const params = new URLSearchParams({
        email: email || "",
        limit: "20",
        epin: token || "",
      });
      const listUrl = `${TEMPMAIL_BASE_URL}/api/mails?${params.toString()}`;
      const response = await fetchWithRetry(
        listUrl,
        {
          method: "GET",
          headers: buildHeaders(token),
          timeoutMs: 7000,
          shouldAbort,
        },
        MAX_RETRIES
      );

      const data = await response.json();
      const rawList = Array.isArray(data)
        ? data
        : data.mail_list || data.mails || data.list || [];

      const mailList = [...rawList].sort((a, b) => {
        const idA = Number(a.mail_id ?? a.id ?? a._id);
        const idB = Number(b.mail_id ?? b.id ?? b._id);
        if (Number.isFinite(idA) && Number.isFinite(idB)) {
          return idB - idA;
        }
        return 0;
      });

      const freshItems = mailList.filter((item) => {
        const mailId = item.mail_id ?? item.id ?? item._id;
        if (mailId === undefined || mailId === null) return true;
        const idStr = String(mailId);
        return !excludeSet.has(idStr) && !checkedNoCodeIds.has(idStr);
      });

      const detailCache = new Map();
      const getFullDetail = async (item) => {
        const mailId = item.mail_id ?? item.id ?? item._id;
        const idStr = mailId !== undefined && mailId !== null ? String(mailId) : "";
        if (idStr && detailCache.has(idStr)) {
          return detailCache.get(idStr);
        }
        let mailDetail = item;
        let fetchedOk = false;
        if (idStr) {
          try {
            const detailResponse = await fetchMailDetail(mailId, token, email, shouldAbort);
            if (detailResponse && typeof detailResponse === "object") {
              mailDetail = { ...item, ...detailResponse };
              fetchedOk = true;
            }
          } catch {}
          detailCache.set(idStr, { mailDetail, fetchedOk });
        }
        return { mailDetail, fetchedOk };
      };

      // Pass 1: If waiting for Muse OTP, always prefer a Muse-specific email first
      if (preferMuse) {
        for (const item of freshItems) {
          const { mailDetail } = await getFullDetail(item);
          if (isMuseSpecificMail(mailDetail)) {
            const code = extractSixDigitCode(mailDetail);
            if (code && !excludeCodeSet.has(code)) {
              return code;
            }
          }
        }
      }

      // If preferMuse is enabled and we're still within the initial grace window,
      // wait briefly before falling back to generic Meta emails so Meta's Step 1 OTP
      // does not preempt Muse's incoming Step 2 OTP.
      const allowGenericFallback = !preferMuse || Date.now() >= museGraceUntil;

      if (allowGenericFallback) {
        for (const item of freshItems) {
          const { mailDetail } = await getFullDetail(item);
          if (isTargetServiceMail(mailDetail)) {
            const code = extractSixDigitCode(mailDetail);
            if (code && !excludeCodeSet.has(code)) {
              return code;
            }
          }
        }

        for (const item of freshItems) {
          const mailId = item.mail_id ?? item.id ?? item._id;
          const { mailDetail, fetchedOk } = await getFullDetail(item);
          const fallbackCode = extractSixDigitCode(mailDetail);
          if (fallbackCode && !excludeCodeSet.has(fallbackCode)) {
            return fallbackCode;
          }
          if (fetchedOk && mailId !== undefined && mailId !== null && !fallbackCode) {
            checkedNoCodeIds.add(String(mailId));
          }
        }
      }
    } catch (err) {
      if (err && err.message === "Aborted") {
        return null;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    const jitteredInterval = DEFAULT_POLL_INTERVAL_MS + secureRandomIndex(250);
    const ok = await interruptibleMailSleep(
      Math.min(jitteredInterval, remainingMs),
      shouldAbort
    );
    if (!ok) {
      return null;
    }
  }

  return null;
}

if (typeof globalThis !== "undefined") {
  globalThis.generateRandomGmail = generateRandomGmail;
  globalThis.TempMailPlus = {
    generateRandomGmail,
    generateRandomEmail,
    waitForCode,
    fetchMailDetail,
    getInboxMailIds,
    fetchWithRetry,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    generateRandomGmail,
    generateRandomEmail,
    waitForCode,
    fetchMailDetail,
    getInboxMailIds,
    fetchWithRetry,
  };
}
