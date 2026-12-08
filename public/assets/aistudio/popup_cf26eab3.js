const UNLOCK_STORAGE_KEY = "metaAiAutoTaskUnlocked";
const PASSWORD_STORAGE_KEY = "metaAiAutoTaskPassword";
const COUNTRY_STORAGE_KEY = "metaAiAutoTaskCountry";
const SUPPORTED_COUNTRIES = ["US", "CA", "BD", "JP"];

const authScreen = document.getElementById("auth-screen");
const authSuccessPanel = document.getElementById("auth-success-panel");
const authFormFields = document.getElementById("auth-form-fields");
const authSuccessCountEl = document.getElementById("auth-success-count");
const authSuccessDownloadBtn = document.getElementById("auth-success-download-btn");
const authSuccessDeleteBtn = document.getElementById("auth-success-delete-btn");
const authShowFormBtn = document.getElementById("auth-show-form-btn");

const mainScreen = document.getElementById("main-screen");
const mainSuccessPanel = document.getElementById("main-success-panel");
const mainRunFields = document.getElementById("main-run-fields");
const mainSuccessCountEl = document.getElementById("main-success-count");
const mainSuccessDownloadBtn = document.getElementById("main-success-download-btn");
const mainSuccessDeleteBtn = document.getElementById("main-success-delete-btn");
const mainShowRunBtn = document.getElementById("main-show-run-btn");

const passwordInput = document.getElementById("password-input");
const countrySelect = document.getElementById("country-select");
const mainCountrySelect = document.getElementById("main-country-select");
const authStartBtn = document.getElementById("auth-start-btn");

const startBtn = document.getElementById("start-btn");
const stopBtn = document.getElementById("stop-btn");
const downloadCredentialsBtn = document.getElementById("download-credentials-btn");
const deleteCredentialsBtn = document.getElementById("delete-credentials-btn");
const changePasswordBtn = document.getElementById("change-password-btn");
const taskCountEl = document.getElementById("task-count");
const currentStepEl = document.getElementById("current-step");
const headerStatusEl = document.getElementById("header-status");
const logAreaEl = document.getElementById("log-area");

const modalOverlay = document.getElementById("modal-overlay");
const modalTitleEl = document.getElementById("modal-title");
const modalMessageEl = document.getElementById("modal-message");
const modalCancelBtn = document.getElementById("modal-cancel-btn");
const modalConfirmBtn = document.getElementById("modal-confirm-btn");

let pendingConfirmResolve = null;
let latestSavedCount = 0;
let latestIsRunning = false;
let manualShowAuthForm = false;
let manualShowRunControls = false;

function normalizeCountryCode(code) {
  const upper = String(code || "").trim().toUpperCase();
  return SUPPORTED_COUNTRIES.includes(upper) ? upper : "US";
}

function getSelectedCountry() {
  const fromMain = mainCountrySelect && !mainScreen.classList.contains("hidden") ? mainCountrySelect.value : "";
  const fromAuth = countrySelect ? countrySelect.value : "";
  const fromStorage = localStorage.getItem(COUNTRY_STORAGE_KEY) || "";
  return normalizeCountryCode(fromMain || fromAuth || fromStorage || "US");
}

function syncCountryDropdowns(code) {
  const normalized = normalizeCountryCode(code);
  if (countrySelect) countrySelect.value = normalized;
  if (mainCountrySelect) mainCountrySelect.value = normalized;
  localStorage.setItem(COUNTRY_STORAGE_KEY, normalized);
  return normalized;
}

async function persistSelectedCountry(code, notifyWorker = true) {
  const normalized = syncCountryDropdowns(code);
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ selectedCountry: normalized }).catch(() => {});
  }
  if (notifyWorker && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
    chrome.runtime.sendMessage({ action: "setCountry", country: normalized }, () => {
      void chrome.runtime.lastError;
    });
  }
  return normalized;
}

function closeModal(result = false) {
  if (modalOverlay) {
    modalOverlay.classList.add("hidden");
  }
  const resolver = pendingConfirmResolve;
  pendingConfirmResolve = null;
  if (resolver) {
    resolver(Boolean(result));
  }
}

function showInPopupConfirm({
  title = "Confirm",
  message = "Are you sure?",
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = true,
  hideCancel = false,
}) {
  if (pendingConfirmResolve) {
    closeModal(false);
  }
  modalTitleEl.textContent = title;
  modalMessageEl.textContent = message;
  modalConfirmBtn.textContent = confirmLabel;
  modalConfirmBtn.className = danger
    ? "modal-btn modal-btn-confirm-danger"
    : "modal-btn modal-btn-confirm-green";

  if (hideCancel) {
    modalCancelBtn.classList.add("hidden");
  } else {
    modalCancelBtn.classList.remove("hidden");
    modalCancelBtn.textContent = cancelLabel;
  }

  modalOverlay.classList.remove("hidden");
  return new Promise((resolve) => {
    pendingConfirmResolve = resolve;
  });
}

if (modalCancelBtn) {
  modalCancelBtn.addEventListener("click", () => closeModal(false));
}
if (modalConfirmBtn) {
  modalConfirmBtn.addEventListener("click", () => closeModal(true));
}
if (modalOverlay) {
  modalOverlay.addEventListener("click", (event) => {
    if (event.target === modalOverlay) {
      closeModal(false);
    }
  });
}

function extractSavedCredentialsList(data) {
  if (!data || typeof data !== "object") return [];
  if (Array.isArray(data.savedAccounts) && data.savedAccounts.length > 0) {
    return data.savedAccounts;
  }
  if (Array.isArray(data.savedCredentials) && data.savedCredentials.length > 0) {
    return data.savedCredentials;
  }
  if (data.latestCredentials) {
    return [data.latestCredentials];
  }
  return [];
}

function updateSuccessMetaVisibility() {
  const showAuthSuccess = !latestIsRunning && latestSavedCount > 0 && !manualShowAuthForm;
  const showMainSuccess = !latestIsRunning && latestSavedCount > 0 && !manualShowRunControls;

  if (authSuccessPanel && authFormFields) {
    authSuccessPanel.classList.toggle("hidden", !showAuthSuccess);
    authFormFields.classList.toggle("hidden", showAuthSuccess);
  }
  if (mainSuccessPanel && mainRunFields) {
    mainSuccessPanel.classList.toggle("hidden", !showMainSuccess);
    mainRunFields.classList.toggle("hidden", showMainSuccess);
  }
}

function updateSavedCountUI(count) {
  const safeCount = Number.isFinite(Number(count)) ? Number(count) : 0;
  const prevCount = latestSavedCount;
  latestSavedCount = safeCount;

  if (safeCount === 0) {
    manualShowAuthForm = false;
    manualShowRunControls = false;
  } else if (safeCount > prevCount) {
    manualShowRunControls = false;
  }

  if (downloadCredentialsBtn) {
    downloadCredentialsBtn.textContent = `Download XLSX (${safeCount})`;
  }
  if (deleteCredentialsBtn) {
    deleteCredentialsBtn.disabled = safeCount === 0;
  }
  if (authSuccessCountEl) {
    authSuccessCountEl.textContent = `${safeCount} Saved`;
  }
  if (mainSuccessCountEl) {
    mainSuccessCountEl.textContent = `${safeCount} Saved`;
  }
  if (authSuccessDownloadBtn) {
    authSuccessDownloadBtn.textContent = `Download XLSX (${safeCount})`;
    authSuccessDownloadBtn.disabled = safeCount === 0;
  }
  if (mainSuccessDownloadBtn) {
    mainSuccessDownloadBtn.textContent = `Download XLSX (${safeCount})`;
    mainSuccessDownloadBtn.disabled = safeCount === 0;
  }
  if (authSuccessDeleteBtn) {
    authSuccessDeleteBtn.disabled = safeCount === 0;
  }
  if (mainSuccessDeleteBtn) {
    mainSuccessDeleteBtn.disabled = safeCount === 0;
  }

  updateSuccessMetaVisibility();
}

async function refreshSavedCountFromStorage() {
  try {
    const data = await chrome.storage.local.get([
      "savedAccounts",
      "savedCredentials",
      "latestCredentials",
      "state",
      "workerSession",
      "selectedCountry",
    ]);
    const list = extractSavedCredentialsList(data);
    const count = list.length;
    updateSavedCountUI(count);

    if (typeof data.selectedCountry === "string" && data.selectedCountry.trim()) {
      syncCountryDropdowns(data.selectedCountry);
    }

    if (data.state) {
      updateStateUI(data.state);
    } else if (data.workerSession && data.workerSession.isRunning) {
      updateStateUI({
        isRunning: true,
        taskCount: data.workerSession.taskCount ?? 0,
        currentStep: data.workerSession.currentStep || "running",
      });
    }
    return count;
  } catch {
    return 0;
  }
}

const seenLogIds = new Set();

function setRunningButtons(isRunning, stepName = "") {
  const running = Boolean(isRunning);
  if (running) {
    manualShowRunControls = false;
    manualShowAuthForm = false;
  }
  latestIsRunning = running;
  startBtn.disabled = running;
  stopBtn.disabled = !running;
  const isCooldown = String(stepName || "").toLowerCase().includes("cooldown");
  headerStatusEl.textContent = isCooldown
    ? "Cooldown"
    : running
      ? "Running"
      : stepName === "error"
        ? "Error"
        : "Stopped";
  updateSuccessMetaVisibility();
}

function updateCountUI(count) {
  const safeCount = Number.isFinite(Number(count)) ? Number(count) : 0;
  taskCountEl.textContent = `Completed: ${safeCount}`;
}

function updateStepUI(stepName) {
  const label = stepName || "idle";
  currentStepEl.textContent = label;
  currentStepEl.title = label;
}

function updateStateUI(state) {
  if (!state) return;
  updateCountUI(state.taskCount ?? 0);
  updateStepUI(state.currentStep || "idle");
  setRunningButtons(Boolean(state.isRunning), state.currentStep || "");
}

function formatNow() {
  return new Date().toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function appendLogEntry(entry) {
  if (!entry) return;
  if (entry.id !== undefined && entry.id !== null) {
    if (seenLogIds.has(entry.id)) {
      return;
    }
    seenLogIds.add(entry.id);
  }

  const text = entry.msg ?? entry.message ?? "";
  if (!text) return;

  const emptyEl = logAreaEl.querySelector(".log-empty");
  if (emptyEl) {
    emptyEl.remove();
  }

  const row = document.createElement("div");
  row.className = "log-entry";

  const timeSpan = document.createElement("span");
  timeSpan.className = "log-time";
  timeSpan.textContent = `[${entry.timestamp || formatNow()}]`;

  const msgSpan = document.createElement("span");
  msgSpan.textContent = text;

  row.appendChild(timeSpan);
  row.appendChild(msgSpan);
  logAreaEl.appendChild(row);
  logAreaEl.scrollTop = logAreaEl.scrollHeight;
}

function renderLogs(logs) {
  if (!Array.isArray(logs) || logs.length === 0) {
    return;
  }
  logs.forEach((entry) => appendLogEntry(entry));
}

function sendAction(action, extraPayload = {}) {
  chrome.runtime.sendMessage({ action, ...extraPayload }, (response) => {
    if (chrome.runtime.lastError) {
      appendLogEntry({
        timestamp: formatNow(),
        msg: `Error: ${chrome.runtime.lastError.message}`,
      });
      return;
    }
    if (response && response.state) {
      updateStateUI(response.state);
    }
    if (response && typeof response.savedCount === "number") {
      updateSavedCountUI(response.savedCount);
    }
    if (response && response.country) {
      syncCountryDropdowns(response.country);
    }
    if (response && Array.isArray(response.logs)) {
      renderLogs(response.logs);
    }
  });
}

function showMainScreen() {
  authScreen.classList.add("hidden");
  mainScreen.classList.remove("hidden");
  headerStatusEl.textContent = "Ready";
  syncCountryDropdowns(getSelectedCountry());
  refreshSavedCountFromStorage();
  updateSuccessMetaVisibility();
}

function showAuthScreen() {
  mainScreen.classList.add("hidden");
  authScreen.classList.remove("hidden");
  headerStatusEl.textContent = "Locked";
  syncCountryDropdowns(getSelectedCountry());
  updateSuccessMetaVisibility();
  if (authFormFields && !authFormFields.classList.contains("hidden")) {
    passwordInput.value = "";
    passwordInput.focus();
  }
}

async function handlePasswordSubmit() {
  const enteredPassword = passwordInput.value;
  const selectedCountry = normalizeCountryCode(
    (countrySelect && countrySelect.value) || getSelectedCountry()
  );

  if (!enteredPassword || !enteredPassword.trim()) {
    await showInPopupConfirm({
      title: "Password Required",
      message: "Please enter a password for the accounts.",
      confirmLabel: "OK",
      danger: false,
      hideCancel: true,
    });
    passwordInput.focus();
    return;
  }

  localStorage.setItem(UNLOCK_STORAGE_KEY, "true");
  localStorage.setItem(PASSWORD_STORAGE_KEY, enteredPassword);
  syncCountryDropdowns(selectedCountry);

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    await chrome.storage.local
      .set({
        [UNLOCK_STORAGE_KEY]: true,
        accountPassword: enteredPassword,
        selectedCountry,
      })
      .catch(() => {});
  }

  showMainScreen();
  sendAction("start", { password: enteredPassword, country: selectedCountry });
}

async function handleDownloadCredentials() {
  try {
    const data = await chrome.storage.local.get([
      "savedAccounts",
      "savedCredentials",
      "latestCredentials",
    ]);

    const list = extractSavedCredentialsList(data);

    if (list.length === 0) {
      appendLogEntry({
        timestamp: formatNow(),
        msg: "No saved vault records found in storage yet.",
      });
      return;
    }

    if (typeof VaultXlsx === "undefined" || typeof VaultXlsx.buildAccountsXlsxBytes !== "function") {
      throw new Error("XLSX generator is not loaded");
    }

    const bytes = VaultXlsx.buildAccountsXlsxBytes(list);
    const dataUrl = VaultXlsx.buildAccountsXlsxDataUrl(list);

    let downloaded = false;
    if (
      typeof chrome !== "undefined" &&
      chrome.downloads &&
      typeof chrome.downloads.download === "function"
    ) {
      try {
        await chrome.downloads.download({
          url: dataUrl,
          filename: "meta_vault.xlsx",
          saveAs: false,
        });
        downloaded = true;
      } catch {
        downloaded = false;
      }
    }

    if (!downloaded) {
      const blob = new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "meta_vault.xlsx";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    }

    appendLogEntry({
      timestamp: formatNow(),
      msg: `Downloaded meta_vault.xlsx (${list.length} record${list.length === 1 ? "" : "s"}).`,
    });
  } catch (error) {
    appendLogEntry({
      timestamp: formatNow(),
      msg: `Download failed: ${error && error.message ? error.message : String(error)}`,
    });
  }
}

if (countrySelect) {
  countrySelect.addEventListener("change", () => {
    persistSelectedCountry(countrySelect.value, true);
  });
}

if (mainCountrySelect) {
  mainCountrySelect.addEventListener("change", () => {
    persistSelectedCountry(mainCountrySelect.value, true);
  });
}

authStartBtn.addEventListener("click", handlePasswordSubmit);

passwordInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    handlePasswordSubmit();
  }
});

startBtn.addEventListener("click", async () => {
  let savedPassword = localStorage.getItem(PASSWORD_STORAGE_KEY) || "";
  if (!savedPassword && typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    try {
      const stored = await chrome.storage.local.get(["accountPassword"]);
      if (stored && typeof stored.accountPassword === "string" && stored.accountPassword) {
        savedPassword = stored.accountPassword;
        localStorage.setItem(PASSWORD_STORAGE_KEY, savedPassword);
      }
    } catch {}
  }
  if (!savedPassword) {
    showAuthScreen();
    return;
  }
  const selectedCountry = getSelectedCountry();
  await persistSelectedCountry(selectedCountry, false);
  sendAction("start", { password: savedPassword, country: selectedCountry });
});

stopBtn.addEventListener("click", async () => {
  const confirmed = await showInPopupConfirm({
    title: "Stop Task",
    message: "Are you sure you want to stop the running task?",
    confirmLabel: "Confirm",
    cancelLabel: "Cancel",
    danger: true,
  });
  if (!confirmed) {
    return;
  }
  sendAction("stop");
});

async function handleDeleteCredentials() {
  const count = await refreshSavedCountFromStorage();
  if (count === 0) {
    appendLogEntry({
      timestamp: formatNow(),
      msg: "No saved vault records to delete.",
    });
    return;
  }

  const confirmed = await showInPopupConfirm({
    title: "Delete Vault Records",
    message: `Are you sure you want to delete all ${count} saved vault record${count === 1 ? "" : "s"}?`,
    confirmLabel: "Confirm",
    cancelLabel: "Cancel",
    danger: true,
  });
  if (!confirmed) {
    return;
  }

  try {
    await chrome.storage.local.remove(["savedAccounts", "savedCredentials", "latestCredentials"]);
    manualShowAuthForm = false;
    manualShowRunControls = false;
    updateSavedCountUI(0);
    sendAction("deleteCredentials");
  } catch (error) {
    appendLogEntry({
      timestamp: formatNow(),
      msg: `Delete failed: ${error && error.message ? error.message : String(error)}`,
    });
  }
}

downloadCredentialsBtn.addEventListener("click", handleDownloadCredentials);

if (deleteCredentialsBtn) {
  deleteCredentialsBtn.addEventListener("click", handleDeleteCredentials);
}

if (authSuccessDownloadBtn) {
  authSuccessDownloadBtn.addEventListener("click", handleDownloadCredentials);
}

if (mainSuccessDownloadBtn) {
  mainSuccessDownloadBtn.addEventListener("click", handleDownloadCredentials);
}

if (authSuccessDeleteBtn) {
  authSuccessDeleteBtn.addEventListener("click", handleDeleteCredentials);
}

if (mainSuccessDeleteBtn) {
  mainSuccessDeleteBtn.addEventListener("click", handleDeleteCredentials);
}

if (authShowFormBtn) {
  authShowFormBtn.addEventListener("click", () => {
    manualShowAuthForm = true;
    updateSuccessMetaVisibility();
    passwordInput.focus();
  });
}

if (mainShowRunBtn) {
  mainShowRunBtn.addEventListener("click", () => {
    manualShowRunControls = true;
    updateSuccessMetaVisibility();
  });
}

if (changePasswordBtn) {
  changePasswordBtn.addEventListener("click", () => {
    manualShowAuthForm = true;
    localStorage.removeItem(UNLOCK_STORAGE_KEY);
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [UNLOCK_STORAGE_KEY]: false }).catch(() => {});
    }
    showAuthScreen();
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  let isUnlocked = localStorage.getItem(UNLOCK_STORAGE_KEY) === "true";
  let hasPassword = Boolean(localStorage.getItem(PASSWORD_STORAGE_KEY));
  let savedCountry = localStorage.getItem(COUNTRY_STORAGE_KEY) || "US";

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    try {
      const stored = await chrome.storage.local.get([
        UNLOCK_STORAGE_KEY,
        "accountPassword",
        "recentLogs",
        "selectedCountry",
      ]);
      if (stored && typeof stored.selectedCountry === "string" && stored.selectedCountry.trim()) {
        savedCountry = stored.selectedCountry;
      }
      if ((!isUnlocked || !hasPassword) && stored && typeof stored.accountPassword === "string" && stored.accountPassword.trim()) {
        localStorage.setItem(PASSWORD_STORAGE_KEY, stored.accountPassword);
        hasPassword = true;
        if (stored[UNLOCK_STORAGE_KEY] !== false) {
          localStorage.setItem(UNLOCK_STORAGE_KEY, "true");
          isUnlocked = true;
        }
      }
      if (stored && Array.isArray(stored.recentLogs)) {
        renderLogs(stored.recentLogs);
      }
    } catch {}
  }

  syncCountryDropdowns(savedCountry);
  refreshSavedCountFromStorage();
  if (isUnlocked && hasPassword) {
    showMainScreen();
    sendAction("getState");
  }
});

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.selectedCountry && typeof changes.selectedCountry.newValue === "string") {
      syncCountryDropdowns(changes.selectedCountry.newValue);
    }
    if (changes.state && changes.state.newValue) {
      updateStateUI(changes.state.newValue);
    }
    if (changes.savedAccounts || changes.savedCredentials) {
      const list =
        (changes.savedAccounts && Array.isArray(changes.savedAccounts.newValue) && changes.savedAccounts.newValue.length > 0
          ? changes.savedAccounts.newValue
          : changes.savedCredentials && Array.isArray(changes.savedCredentials.newValue)
            ? changes.savedCredentials.newValue
            : []);
      updateSavedCountUI(list.length);
    }
    if (changes.recentLogs && Array.isArray(changes.recentLogs.newValue)) {
      renderLogs(changes.recentLogs.newValue);
    }
  });
}

setInterval(() => {
  refreshSavedCountFromStorage();
}, 1500);

chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== "object") return;

  if (message.type === "log") {
    appendLogEntry({
      id: message.id,
      timestamp: message.timestamp,
      msg: message.msg ?? message.message,
    });
    if (message.state) {
      updateStateUI(message.state);
    }
  } else if (message.type === "step") {
    updateStepUI(message.name);
  } else if (message.type === "count") {
    updateCountUI(message.val);
  } else if (message.type === "credentialsUpdated") {
    updateSavedCountUI(message.savedCount ?? 0);
  } else if (message.type === "stateUpdate" && message.state) {
    updateStateUI(message.state);
  }
});
