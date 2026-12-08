(() => {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  if (window.__metaAiOverlayMounted) {
    return;
  }
  window.__metaAiOverlayMounted = true;

  const HOST_ID = "meta-ai-auto-task-overlay-host";
  const PREFS_KEY = "overlayPrefs";
  const MAX_OVERLAY_LOGS = 6;
  const SUPPORTED_COUNTRIES = ["US", "CA", "BD", "JP"];

  if (document.getElementById(HOST_ID)) {
    return;
  }

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.setAttribute("data-meta-ai-overlay", "true");
  host.style.cssText =
    "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;";

  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = `
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .hud {
      position: fixed;
      bottom: 14px;
      left: 12px;
      width: min(304px, calc(100vw - 20px));
      background: rgba(255, 255, 255, 0.96);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      border: 1px solid #cbd5e1;
      border-radius: 12px;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.24);
      color: #0f172a;
      pointer-events: auto;
      overflow: hidden;
      z-index: 2147483647;
      font-size: 12px;
      line-height: 1.4;
      user-select: none;
      -webkit-user-select: none;
    }
    .hud.hidden {
      display: none !important;
    }
    .hud-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 11px;
      background: #f8fafc;
      border-bottom: 1px solid #e2e8f0;
      cursor: grab;
      touch-action: none;
    }
    .hud-header:active {
      cursor: grabbing;
    }
    .hud-brand {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 700;
      font-size: 12px;
      color: #0f172a;
      min-width: 0;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #94a3b8;
      flex-shrink: 0;
    }
    .dot.running {
      background: #16a34a;
      box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.2);
    }
    .dot.cooldown {
      background: #d97706;
      box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.2);
    }
    .dot.error {
      background: #dc2626;
    }
    .hud-header-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .status-text {
      font-size: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #475569;
    }
    .icon-btn {
      width: 22px;
      height: 22px;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      background: #ffffff;
      color: #334155;
      font-size: 13px;
      font-weight: 700;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .icon-btn:hover {
      background: #f1f5f9;
    }
    .hud-body {
      padding: 10px 11px;
    }
    .stats {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      margin-bottom: 8px;
    }
    .completed {
      font-weight: 700;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .step-badge {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10.5px;
      color: #334155;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: right;
    }
    .auth-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 8px;
    }
    .pw-input {
      width: 100%;
      height: 32px;
      padding: 0 9px;
      border: 1px solid #cbd5e1;
      border-radius: 7px;
      font-size: 12px;
      color: #0f172a;
      background: #ffffff;
      outline: none;
      user-select: text;
      -webkit-user-select: text;
    }
    .pw-input:focus {
      border-color: #16a34a;
    }
    .country-select {
      width: 100%;
      height: 30px;
      padding: 0 8px;
      border: 1px solid #cbd5e1;
      border-radius: 7px;
      font-size: 11.5px;
      color: #0f172a;
      background: #ffffff;
      outline: none;
      cursor: pointer;
    }
    .country-select:focus {
      border-color: #16a34a;
    }
    .country-row {
      margin-bottom: 7px;
    }
    .controls {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-bottom: 8px;
    }
    .btn {
      height: 32px;
      border: none;
      border-radius: 7px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0 8px;
      white-space: nowrap;
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .btn-green {
      background: #16a34a;
      color: #ffffff;
    }
    .btn-red {
      background: #dc2626;
      color: #ffffff;
    }
    .btn-outline {
      background: #ffffff;
      color: #0f172a;
      border: 1px solid #cbd5e1;
      width: 100%;
      height: 29px;
      font-size: 11px;
    }
    .btn-outline:hover:not(:disabled) {
      background: #f1f5f9;
    }
    .btn-danger-outline {
      background: #ffffff;
      color: #dc2626;
      border: 1px solid #fecaca;
      height: 29px;
      font-size: 11px;
      padding: 0 9px;
    }
    .btn-danger-outline:hover:not(:disabled) {
      background: #fef2f2;
      border-color: #fca5a5;
    }
    .cred-actions {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 6px;
    }
    .success-box {
      display: none;
      flex-direction: column;
      gap: 6px;
      padding: 8px;
      margin-bottom: 8px;
      background: #f0fdf4;
      border: 1px solid #bbf7d0;
      border-radius: 8px;
    }
    .success-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .success-title {
      font-size: 11.5px;
      font-weight: 700;
      color: #166534;
    }
    .success-count {
      font-size: 10px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #15803d;
      background: #dcfce7;
      padding: 1px 6px;
      border-radius: 5px;
      font-variant-numeric: tabular-nums;
    }
    .success-actions {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 6px;
    }
    .success-actions .btn {
      height: 30px;
      font-size: 11px;
    }
    .success-new-btn {
      height: 26px !important;
      font-size: 10.5px !important;
    }
    .confirm-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 6px 8px;
      margin-bottom: 8px;
      background: #fef2f2;
      border: 1px solid #fecaca;
      border-radius: 7px;
    }
    .confirm-bar.open {
      display: flex;
    }
    .confirm-label {
      font-size: 11px;
      font-weight: 600;
      color: #991b1b;
    }
    .confirm-btns {
      display: flex;
      gap: 5px;
    }
    .mini-btn {
      height: 24px;
      padding: 0 8px;
      border-radius: 5px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
    }
    .mini-cancel {
      background: #ffffff;
      color: #334155;
      border-color: #cbd5e1;
    }
    .mini-confirm {
      background: #dc2626;
      color: #ffffff;
    }
    .logs {
      background: #0f172a;
      color: #e2e8f0;
      border-radius: 7px;
      padding: 7px 8px;
      height: 92px;
      overflow-y: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      line-height: 1.4;
      margin-bottom: 7px;
      user-select: text;
      -webkit-user-select: text;
    }
    .log-row {
      margin-bottom: 3px;
      word-break: break-word;
    }
    .log-time {
      color: #94a3b8;
      margin-right: 4px;
    }
    .pill {
      position: fixed;
      bottom: 14px;
      left: 12px;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 7px 11px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      color: #ffffff;
      border: 1px solid rgba(148, 163, 184, 0.4);
      box-shadow: 0 8px 20px rgba(15, 23, 42, 0.25);
      font-size: 11.5px;
      font-weight: 600;
      cursor: grab;
      pointer-events: auto;
      touch-action: none;
      z-index: 2147483647;
    }
    .pill.hidden {
      display: none !important;
    }
    .pill:active {
      cursor: grabbing;
    }
  `;
  shadow.appendChild(style);

  const hud = document.createElement("div");
  hud.className = "hud";
  hud.innerHTML = `
    <div class="hud-header" id="ov-drag-handle">
      <div class="hud-brand">
        <span class="dot" id="ov-dot"></span>
        <span>Meta AI Auto Task</span>
      </div>
      <div class="hud-header-right">
        <span class="status-text" id="ov-status">Idle</span>
        <button class="icon-btn" id="ov-min-btn" type="button" title="Minimize overlay">—</button>
      </div>
    </div>
    <div class="hud-body">
      <div class="stats">
        <span class="completed" id="ov-count">Completed: 0</span>
        <span class="step-badge" id="ov-step">idle</span>
      </div>
      <div class="success-box" id="ov-success-box">
        <div class="success-head">
          <span class="success-title">Vault Ready</span>
          <span class="success-count" id="ov-success-count">0 Saved</span>
        </div>
        <div class="success-actions">
          <button class="btn btn-green" id="ov-success-download" type="button">Download XLSX (0)</button>
          <button class="btn btn-danger-outline" id="ov-success-delete" type="button">Delete</button>
        </div>
        <button class="btn btn-outline success-new-btn" id="ov-success-new" type="button">Start New Task</button>
      </div>
      <div class="auth-box" id="ov-auth-box" style="display:none;">
        <input class="pw-input" id="ov-pw-input" type="password" placeholder="Enter account password" autocomplete="off" />
        <select class="country-select" id="ov-auth-country" aria-label="2FA Country">
          <option value="US">United States (+1)</option>
          <option value="CA">Canada (+1)</option>
          <option value="BD">Bangladesh (+880)</option>
          <option value="JP">Japan (+81)</option>
        </select>
        <button class="btn btn-green" id="ov-auth-start" type="button">Unlock & Start</button>
      </div>
      <div class="country-row" id="ov-country-row">
        <select class="country-select" id="ov-main-country" aria-label="2FA Country">
          <option value="US">United States (+1)</option>
          <option value="CA">Canada (+1)</option>
          <option value="BD">Bangladesh (+880)</option>
          <option value="JP">Japan (+81)</option>
        </select>
      </div>
      <div class="controls" id="ov-controls">
        <button class="btn btn-green" id="ov-start-btn" type="button">Start</button>
        <button class="btn btn-red" id="ov-stop-btn" type="button" disabled>Stop</button>
      </div>
      <div class="confirm-bar" id="ov-stop-confirm">
        <span class="confirm-label">Stop running task?</span>
        <div class="confirm-btns">
          <button class="mini-btn mini-cancel" id="ov-stop-cancel" type="button">Cancel</button>
          <button class="mini-btn mini-confirm" id="ov-stop-yes" type="button">Confirm</button>
        </div>
      </div>
      <div class="confirm-bar" id="ov-delete-confirm">
        <span class="confirm-label">Delete vault records?</span>
        <div class="confirm-btns">
          <button class="mini-btn mini-cancel" id="ov-delete-cancel" type="button">Cancel</button>
          <button class="mini-btn mini-confirm" id="ov-delete-yes" type="button">Confirm</button>
        </div>
      </div>
      <div class="logs" id="ov-logs">
        <div class="log-row"><span style="color:#64748b;">Waiting for logs...</span></div>
      </div>
      <div class="cred-actions">
        <button class="btn btn-outline" id="ov-download-btn" type="button">Download XLSX (0)</button>
        <button class="btn btn-danger-outline" id="ov-delete-btn" type="button" disabled>Delete</button>
      </div>
    </div>
  `;

  const pill = document.createElement("div");
  pill.className = "pill hidden";
  pill.innerHTML = `
    <span class="dot" id="ov-pill-dot"></span>
    <span id="ov-pill-label">Meta AI • 0</span>
  `;

  shadow.appendChild(hud);
  shadow.appendChild(pill);

  const dragHandle = shadow.getElementById("ov-drag-handle");
  const dotEl = shadow.getElementById("ov-dot");
  const pillDotEl = shadow.getElementById("ov-pill-dot");
  const statusEl = shadow.getElementById("ov-status");
  const minBtn = shadow.getElementById("ov-min-btn");
  const countEl = shadow.getElementById("ov-count");
  const stepEl = shadow.getElementById("ov-step");
  const successBox = shadow.getElementById("ov-success-box");
  const successCountEl = shadow.getElementById("ov-success-count");
  const successDownloadBtn = shadow.getElementById("ov-success-download");
  const successDeleteBtn = shadow.getElementById("ov-success-delete");
  const successNewBtn = shadow.getElementById("ov-success-new");
  const authBox = shadow.getElementById("ov-auth-box");
  const pwInput = shadow.getElementById("ov-pw-input");
  const authCountrySelect = shadow.getElementById("ov-auth-country");
  const authStartBtn = shadow.getElementById("ov-auth-start");
  const countryRow = shadow.getElementById("ov-country-row");
  const mainCountrySelect = shadow.getElementById("ov-main-country");
  const controlsBox = shadow.getElementById("ov-controls");
  const startBtn = shadow.getElementById("ov-start-btn");
  const stopBtn = shadow.getElementById("ov-stop-btn");
  const stopConfirmBar = shadow.getElementById("ov-stop-confirm");
  const stopCancelBtn = shadow.getElementById("ov-stop-cancel");
  const stopYesBtn = shadow.getElementById("ov-stop-yes");
  const deleteConfirmBar = shadow.getElementById("ov-delete-confirm");
  const deleteCancelBtn = shadow.getElementById("ov-delete-cancel");
  const deleteYesBtn = shadow.getElementById("ov-delete-yes");
  const logsEl = shadow.getElementById("ov-logs");
  const downloadBtn = shadow.getElementById("ov-download-btn");
  const deleteBtn = shadow.getElementById("ov-delete-btn");
  const pillLabel = shadow.getElementById("ov-pill-label");

  let minimized = false;
  let hasPassword = false;
  let currentPassword = "";
  let currentCountry = "US";
  let savedCount = 0;
  let manualShowControls = false;
  let currentState = { isRunning: false, taskCount: 0, currentStep: "idle" };
  let latestLogs = [];
  let keepAlivePort = null;
  let keepAliveReconnectTimer = null;

  function normalizeCountryCode(code) {
    const upper = String(code || "").trim().toUpperCase();
    return SUPPORTED_COUNTRIES.includes(upper) ? upper : "US";
  }

  function syncCountryUI(code) {
    const normalized = normalizeCountryCode(code);
    currentCountry = normalized;
    if (authCountrySelect) authCountrySelect.value = normalized;
    if (mainCountrySelect) mainCountrySelect.value = normalized;
    return normalized;
  }

  async function persistCountry(code, notifyWorker = true) {
    const normalized = syncCountryUI(code);
    try {
      if (chrome.storage && chrome.storage.local) {
        await chrome.storage.local.set({ selectedCountry: normalized }).catch(() => {});
      }
    } catch {}
    if (notifyWorker) {
      sendRuntimeAction("setCountry", { country: normalized });
    }
    return normalized;
  }

  function applyMinimizedUI(isMin) {
    minimized = Boolean(isMin);
    if (minimized) {
      hud.classList.add("hidden");
      pill.classList.remove("hidden");
    } else {
      pill.classList.add("hidden");
      hud.classList.remove("hidden");
    }
  }

  function applyPosition(pos) {
    if (!pos || typeof pos.left !== "number" || typeof pos.top !== "number") return;
    const maxLeft = Math.max(8, (window.innerWidth || 360) - 90);
    const maxTop = Math.max(8, (window.innerHeight || 640) - 50);
    const clampedLeft = Math.min(Math.max(4, pos.left), maxLeft);
    const clampedTop = Math.min(Math.max(4, pos.top), maxTop);
    [hud, pill].forEach((el) => {
      el.style.left = `${clampedLeft}px`;
      el.style.top = `${clampedTop}px`;
      el.style.right = "auto";
      el.style.bottom = "auto";
    });
  }

  function savePrefs(partial) {
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local
          .get([PREFS_KEY])
          .then((data) => {
            const prev = (data && data[PREFS_KEY]) || {};
            chrome.storage.local.set({ [PREFS_KEY]: { ...prev, ...partial } }).catch(() => {});
          })
          .catch(() => {});
      }
    } catch {}
  }

  function attachDraggable(el, handleEl, onTapWithoutDrag) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;

    handleEl.addEventListener("pointerdown", (e) => {
      if (
        e.target &&
        (e.target.tagName === "BUTTON" ||
          e.target.tagName === "INPUT" ||
          e.target.tagName === "SELECT")
      ) {
        return;
      }
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = el.getBoundingClientRect();
      originLeft = rect.left;
      originTop = rect.top;
      if (handleEl.setPointerCapture && e.pointerId !== undefined) {
        try {
          handleEl.setPointerCapture(e.pointerId);
        } catch {}
      }
    });

    handleEl.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        moved = true;
      }
      if (!moved) return;
      applyPosition({ left: originLeft + dx, top: originTop + dy });
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      if (moved) {
        const rect = el.getBoundingClientRect();
        savePrefs({ left: rect.left, top: rect.top });
      } else if (typeof onTapWithoutDrag === "function") {
        onTapWithoutDrag(e);
      }
    };

    handleEl.addEventListener("pointerup", endDrag);
    handleEl.addEventListener("pointercancel", () => {
      dragging = false;
    });
  }

  attachDraggable(hud, dragHandle, null);
  attachDraggable(pill, pill, () => {
    applyMinimizedUI(false);
    savePrefs({ minimized: false });
  });

  minBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    applyMinimizedUI(true);
    savePrefs({ minimized: true });
  });

  function ensureKeepAlivePort(shouldConnect) {
    if (shouldConnect) {
      if (keepAlivePort) return;
      try {
        if (chrome.runtime && typeof chrome.runtime.connect === "function") {
          keepAlivePort = chrome.runtime.connect({ name: "metaAiKeepAlive" });
          keepAlivePort.onDisconnect.addListener(() => {
            keepAlivePort = null;
            if (currentState.isRunning) {
              clearTimeout(keepAliveReconnectTimer);
              keepAliveReconnectTimer = setTimeout(() => {
                if (currentState.isRunning) {
                  ensureKeepAlivePort(true);
                }
              }, 800);
            }
          });
        }
      } catch {
        keepAlivePort = null;
      }
    } else {
      clearTimeout(keepAliveReconnectTimer);
      if (keepAlivePort) {
        try {
          keepAlivePort.disconnect();
        } catch {}
        keepAlivePort = null;
      }
    }
  }

  function renderAuthMode() {
    const showSuccessMeta = !currentState.isRunning && savedCount > 0 && !manualShowControls;
    if (showSuccessMeta && successBox) {
      successBox.style.display = "flex";
      authBox.style.display = "none";
      if (countryRow) countryRow.style.display = "none";
      controlsBox.style.display = "none";
      stopConfirmBar.classList.remove("open");
      return;
    }
    if (successBox) {
      successBox.style.display = "none";
    }
    if (!hasPassword && !currentState.isRunning) {
      authBox.style.display = "flex";
      if (countryRow) countryRow.style.display = "none";
      controlsBox.style.display = "none";
      stopConfirmBar.classList.remove("open");
    } else {
      authBox.style.display = "none";
      if (countryRow) countryRow.style.display = "block";
      controlsBox.style.display = "grid";
    }
  }

  function updateStateUI(state) {
    if (!state || typeof state !== "object") return;
    currentState = { ...currentState, ...state };
    const isRunning = Boolean(currentState.isRunning);
    if (isRunning) {
      manualShowControls = false;
    }
    const taskCount = Number.isFinite(Number(currentState.taskCount))
      ? Number(currentState.taskCount)
      : 0;
    const step = currentState.currentStep || "idle";
    const isCooldown = String(step).toLowerCase().includes("cooldown");
    const isError = step === "error";

    countEl.textContent = `Completed: ${taskCount}`;
    stepEl.textContent = step;
    stepEl.title = step;
    pillLabel.textContent = isCooldown ? `Cooldown • ${taskCount}` : `Meta AI • ${taskCount}`;

    startBtn.disabled = isRunning;
    stopBtn.disabled = !isRunning;

    const stateLabel = isCooldown
      ? "Cooldown"
      : isRunning
        ? "Running"
        : isError
          ? "Error"
          : !hasPassword
            ? "Locked"
            : "Stopped";
    statusEl.textContent = stateLabel;

    const dotClass = isCooldown
      ? "dot cooldown"
      : isRunning
        ? "dot running"
        : isError
          ? "dot error"
          : "dot";
    dotEl.className = dotClass;
    pillDotEl.className = dotClass;

    if (!isRunning) {
      stopConfirmBar.classList.remove("open");
    }

    renderAuthMode();
    ensureKeepAlivePort(isRunning);
  }

  function updateSavedCountUI(count) {
    const safe = Number.isFinite(Number(count)) ? Number(count) : 0;
    const prev = savedCount;
    savedCount = safe;
    if (safe === 0 || safe > prev) {
      manualShowControls = false;
    }
    downloadBtn.textContent = `Download XLSX (${safe})`;
    if (deleteBtn) deleteBtn.disabled = safe === 0;
    if (successCountEl) successCountEl.textContent = `${safe} Saved`;
    if (successDownloadBtn) {
      successDownloadBtn.textContent = `Download XLSX (${safe})`;
      successDownloadBtn.disabled = safe === 0;
    }
    if (successDeleteBtn) successDeleteBtn.disabled = safe === 0;
    if (safe === 0 && deleteConfirmBar) {
      deleteConfirmBar.classList.remove("open");
    }
    renderAuthMode();
  }

  function renderLogs(logs) {
    if (!Array.isArray(logs)) return;
    latestLogs = logs.slice(-MAX_OVERLAY_LOGS);
    if (latestLogs.length === 0) {
      logsEl.innerHTML =
        '<div class="log-row"><span style="color:#64748b;">Waiting for logs...</span></div>';
      return;
    }
    logsEl.innerHTML = "";
    for (const entry of latestLogs) {
      const msg = entry && (entry.msg ?? entry.message);
      if (!msg) continue;
      const row = document.createElement("div");
      row.className = "log-row";
      const ts = document.createElement("span");
      ts.className = "log-time";
      ts.textContent = `[${entry.timestamp || "--:--:--"}]`;
      const txt = document.createElement("span");
      txt.textContent = String(msg);
      row.appendChild(ts);
      row.appendChild(txt);
      logsEl.appendChild(row);
    }
    logsEl.scrollTop = logsEl.scrollHeight;
  }

  function appendLog(entry) {
    if (!entry) return;
    const msg = entry.msg ?? entry.message;
    if (!msg) return;
    if (entry.id !== undefined && latestLogs.some((item) => item && item.id === entry.id)) {
      return;
    }
    renderLogs([...latestLogs, entry]);
  }

  function sendRuntimeAction(action, extra = {}) {
    try {
      chrome.runtime.sendMessage({ action, ...extra }, (response) => {
        if (chrome.runtime.lastError) return;
        if (response && response.state) updateStateUI(response.state);
        if (response && typeof response.savedCount === "number") {
          updateSavedCountUI(response.savedCount);
        }
        if (response && response.country) {
          syncCountryUI(response.country);
        }
        if (response && Array.isArray(response.logs)) renderLogs(response.logs);
      });
    } catch {}
  }

  async function syncFromStorage() {
    try {
      if (!chrome.storage || !chrome.storage.local) return;
      const data = await chrome.storage.local.get([
        "state",
        "workerSession",
        "savedAccounts",
        "savedCredentials",
        "latestCredentials",
        "accountPassword",
        "selectedCountry",
        "recentLogs",
        PREFS_KEY,
      ]);

      if (data[PREFS_KEY]) {
        applyPosition(data[PREFS_KEY]);
        if (typeof data[PREFS_KEY].minimized === "boolean") {
          applyMinimizedUI(data[PREFS_KEY].minimized);
        }
      }

      if (typeof data.accountPassword === "string" && data.accountPassword.trim()) {
        hasPassword = true;
        currentPassword = data.accountPassword;
      }

      if (typeof data.selectedCountry === "string" && data.selectedCountry.trim()) {
        syncCountryUI(data.selectedCountry);
      } else {
        syncCountryUI(currentCountry);
      }

      const credCount =
        Array.isArray(data.savedAccounts) && data.savedAccounts.length > 0
          ? data.savedAccounts.length
          : Array.isArray(data.savedCredentials) && data.savedCredentials.length > 0
            ? data.savedCredentials.length
            : data.latestCredentials
              ? 1
              : 0;
      updateSavedCountUI(credCount);

      if (Array.isArray(data.recentLogs) && data.recentLogs.length > 0) {
        renderLogs(data.recentLogs);
      }

      if (data.state) {
        updateStateUI(data.state);
      } else if (data.workerSession) {
        updateStateUI({
          isRunning: Boolean(data.workerSession.isRunning),
          taskCount: data.workerSession.taskCount ?? 0,
          currentStep: data.workerSession.currentStep || "idle",
        });
      } else {
        renderAuthMode();
      }
    } catch {}
  }

  if (authCountrySelect) {
    authCountrySelect.addEventListener("change", () => {
      persistCountry(authCountrySelect.value, true);
    });
  }

  if (mainCountrySelect) {
    mainCountrySelect.addEventListener("change", () => {
      persistCountry(mainCountrySelect.value, true);
    });
  }

  authStartBtn.addEventListener("click", async () => {
    const val = (pwInput.value || "").trim();
    if (!val) {
      pwInput.focus();
      return;
    }
    const chosenCountry = normalizeCountryCode(
      (authCountrySelect && authCountrySelect.value) || currentCountry
    );
    currentPassword = val;
    hasPassword = true;
    syncCountryUI(chosenCountry);
    try {
      if (chrome.storage && chrome.storage.local) {
        await chrome.storage.local.set({
          accountPassword: val,
          selectedCountry: chosenCountry,
        });
      }
    } catch {}
    renderAuthMode();
    sendRuntimeAction("start", { password: val, country: chosenCountry });
  });

  pwInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      authStartBtn.click();
    }
  });

  startBtn.addEventListener("click", () => {
    const chosenCountry = normalizeCountryCode(
      (mainCountrySelect && mainCountrySelect.value) || currentCountry
    );
    persistCountry(chosenCountry, false);
    sendRuntimeAction("start", {
      ...(currentPassword ? { password: currentPassword } : {}),
      country: chosenCountry,
    });
  });

  stopBtn.addEventListener("click", () => {
    stopConfirmBar.classList.add("open");
  });

  stopCancelBtn.addEventListener("click", () => {
    stopConfirmBar.classList.remove("open");
  });

  stopYesBtn.addEventListener("click", () => {
    stopConfirmBar.classList.remove("open");
    sendRuntimeAction("stop");
  });

  function triggerOverlayDownload() {
    chrome.runtime.sendMessage({ action: "downloadCredentials" }, () => {
      void chrome.runtime.lastError;
    });
  }

  downloadBtn.addEventListener("click", triggerOverlayDownload);
  if (successDownloadBtn) {
    successDownloadBtn.addEventListener("click", triggerOverlayDownload);
  }

  const openDeleteConfirm = () => {
    if (savedCount === 0) return;
    if (deleteConfirmBar) deleteConfirmBar.classList.add("open");
  };

  if (deleteBtn) deleteBtn.addEventListener("click", openDeleteConfirm);
  if (successDeleteBtn) successDeleteBtn.addEventListener("click", openDeleteConfirm);
  if (deleteCancelBtn) {
    deleteCancelBtn.addEventListener("click", () => {
      if (deleteConfirmBar) deleteConfirmBar.classList.remove("open");
    });
  }
  if (deleteYesBtn) {
    deleteYesBtn.addEventListener("click", async () => {
      if (deleteConfirmBar) deleteConfirmBar.classList.remove("open");
      manualShowControls = false;
      try {
        await chrome.storage.local.remove(["savedAccounts", "savedCredentials", "latestCredentials"]);
      } catch {}
      updateSavedCountUI(0);
      sendRuntimeAction("deleteCredentials");
    });
  }
  if (successNewBtn) {
    successNewBtn.addEventListener("click", () => {
      manualShowControls = true;
      renderAuthMode();
    });
  }

  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "log") {
        appendLog(message);
        if (message.state) updateStateUI(message.state);
      } else if (message.type === "stateUpdate" && message.state) {
        updateStateUI(message.state);
      } else if (message.type === "credentialsUpdated") {
        updateSavedCountUI(message.savedCount ?? 0);
      }
    });
  }

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.accountPassword && typeof changes.accountPassword.newValue === "string") {
        hasPassword = Boolean(changes.accountPassword.newValue.trim());
        currentPassword = changes.accountPassword.newValue;
        renderAuthMode();
      }
      if (changes.selectedCountry && typeof changes.selectedCountry.newValue === "string") {
        syncCountryUI(changes.selectedCountry.newValue);
      }
      if (changes.savedAccounts || changes.savedCredentials) {
        const list =
          changes.savedAccounts && Array.isArray(changes.savedAccounts.newValue) && changes.savedAccounts.newValue.length > 0
            ? changes.savedAccounts.newValue
            : changes.savedCredentials && Array.isArray(changes.savedCredentials.newValue)
              ? changes.savedCredentials.newValue
              : [];
        updateSavedCountUI(list.length);
      }
      if (changes.recentLogs && Array.isArray(changes.recentLogs.newValue)) {
        renderLogs(changes.recentLogs.newValue);
      }
      if (changes.state && changes.state.newValue) {
        updateStateUI(changes.state.newValue);
      }
    });
  }

  const mountRoot = document.body || document.documentElement;
  if (mountRoot) {
    mountRoot.appendChild(host);
  }

  syncFromStorage().then(() => {
    sendRuntimeAction("getState");
  });
})();
