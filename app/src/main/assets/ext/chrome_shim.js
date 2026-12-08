(function (global) {
  "use strict";

  const B = global.AndroidWorkerBridge;
  if (!B) {
    console.error("[chrome_shim] AndroidWorkerBridge not found!");
    return;
  }

  const SLOT_INDEX = Number(B.getSlotIndex());
  let callbackSeq = 1;
  const pendingAsync = new Map();

  global.__resolveBridgeAsync = function (reqId, ok, payloadJson) {
    const entry = pendingAsync.get(String(reqId));
    if (!entry) return;
    pendingAsync.delete(String(reqId));
    try {
      const parsed = payloadJson ? JSON.parse(payloadJson) : null;
      if (ok) {
        entry.resolve(parsed);
      } else {
        entry.reject(new Error((parsed && parsed.error) || String(payloadJson || "Bridge error")));
      }
    } catch (e) {
      if (ok) entry.resolve(payloadJson);
      else entry.reject(e);
    }
  };

  function makeEvent() {
    const listeners = new Set();
    return {
      addListener(fn) {
        if (typeof fn === "function") listeners.add(fn);
      },
      removeListener(fn) {
        listeners.delete(fn);
      },
      hasListener(fn) {
        return listeners.has(fn);
      },
      _emit(...args) {
        for (const fn of Array.from(listeners)) {
          try {
            fn(...args);
          } catch (e) {
            console.error("[chrome_shim] listener error:", e);
          }
        }
      },
      _listeners: listeners,
    };
  }

  // Synchronous importScripts compatible with MV3 service worker scripts
  global.importScripts = function (...paths) {
    for (const rawPath of paths) {
      const cleanPath = String(rawPath || "").replace(/^\.\//, "");
      const url = `https://appassets.androidplatform.net/ext/${cleanPath}`;
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, false);
      xhr.send(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          (0, eval)(xhr.responseText + `\n//# sourceURL=${url}`);
        } catch (err) {
          console.error(`[importScripts] Failed evaluating ${cleanPath}:`, err);
          throw err;
        }
      } else {
        throw new Error(`importScripts failed for ${cleanPath}: HTTP ${xhr.status}`);
      }
    }
  };

  // Native OkHttp-backed fetch wrapper to bypass CORS for TempMailPlus & external endpoints
  const nativeOrigFetch = typeof global.fetch === "function" ? global.fetch.bind(global) : null;
  global.fetch = function (input, init = {}) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!url || url.startsWith("https://appassets.androidplatform.net/") || url.startsWith("data:") || url.startsWith("blob:")) {
      if (nativeOrigFetch) {
        return nativeOrigFetch(input, init);
      }
    }

    return new Promise((resolve, reject) => {
      const reqId = `fetch_${SLOT_INDEX}_${callbackSeq++}`;
      let aborted = false;

      if (init && init.signal) {
        if (init.signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            pendingAsync.delete(reqId);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      }

      pendingAsync.set(reqId, {
        resolve(resObj) {
          if (aborted) return;
          const bodyStr = (resObj && resObj.bodyText) || "";
          const status = Number((resObj && resObj.status) || 200);
          const statusText = String((resObj && resObj.statusText) || "");
          const ok = status >= 200 && status < 300;
          const headersMap = new Map();
          if (resObj && resObj.headers && typeof resObj.headers === "object") {
            for (const [k, v] of Object.entries(resObj.headers)) {
              headersMap.set(String(k).toLowerCase(), String(v));
            }
          }
          resolve({
            ok,
            status,
            statusText,
            url,
            headers: {
              get(name) {
                return headersMap.get(String(name || "").toLowerCase()) || null;
              },
              has(name) {
                return headersMap.has(String(name || "").toLowerCase());
              },
            },
            async text() {
              return bodyStr;
            },
            async json() {
              return JSON.parse(bodyStr);
            },
            async arrayBuffer() {
              const enc = new TextEncoder().encode(bodyStr);
              return enc.buffer;
            },
            async blob() {
              return new Blob([bodyStr]);
            },
          });
        },
        reject(err) {
          if (!aborted) reject(err);
        },
      });

      try {
        const method = String((init && init.method) || "GET").toUpperCase();
        const headersJson = JSON.stringify((init && init.headers) || {});
        const body = init && init.body !== undefined && init.body !== null ? String(init.body) : "";
        B.nativeFetch(reqId, url, method, headersJson, body);
      } catch (e) {
        pendingAsync.delete(reqId);
        reject(e);
      }
    });
  };

  const onMessageEvent = makeEvent();
  const onInstalledEvent = makeEvent();
  const onStartupEvent = makeEvent();
  const onConnectEvent = makeEvent();
  const onTabUpdatedEvent = makeEvent();
  const onAlarmEvent = makeEvent();
  const onStorageChangedEvent = makeEvent();

  const alarmTimers = new Map();

  function wrapCallbackOrPromise(cb, promise) {
    if (typeof cb === "function") {
      promise.then(
        (res) => {
          global.chrome.runtime.lastError = null;
          try {
            cb(res);
          } catch (e) {
            console.error(e);
          }
        },
        (err) => {
          global.chrome.runtime.lastError = { message: err && err.message ? err.message : String(err) };
          try {
            cb(undefined);
          } catch (e) {
            console.error(e);
          }
        }
      );
    }
    return promise;
  }

  global.chrome = {
    runtime: {
      lastError: null,
      getURL(path) {
        const clean = String(path || "").replace(/^\/+/, "");
        return `https://appassets.androidplatform.net/ext/${clean}`;
      },
      getPlatformInfo(cb) {
        const info = { os: "android", arch: "arm", nacl_arch: "arm" };
        if (typeof cb === "function") {
          setTimeout(() => cb(info), 0);
        }
        return Promise.resolve(info);
      },
      sendMessage(message, cb) {
        try {
          B.onRuntimeMessage(SLOT_INDEX, JSON.stringify(message || {}));
        } catch {}
        return wrapCallbackOrPromise(cb, Promise.resolve({ ok: true }));
      },
      connect() {
        return {
          name: "keepalive",
          onDisconnect: makeEvent(),
          onMessage: makeEvent(),
          postMessage() {},
          disconnect() {},
        };
      },
      onMessage: onMessageEvent,
      onInstalled: onInstalledEvent,
      onStartup: onStartupEvent,
      onConnect: onConnectEvent,
    },

    storage: {
      local: {
        get(keys, cb) {
          const promise = new Promise((resolve) => {
            try {
              const keysArg =
                keys === undefined || keys === null
                  ? "null"
                  : JSON.stringify(typeof keys === "string" ? [keys] : keys);
              const raw = B.storageGet(SLOT_INDEX, keysArg);
              resolve(raw ? JSON.parse(raw) : {});
            } catch {
              resolve({});
            }
          });
          return wrapCallbackOrPromise(cb, promise);
        },
        set(obj, cb) {
          const promise = new Promise((resolve) => {
            try {
              B.storageSet(SLOT_INDEX, JSON.stringify(obj || {}));
            } catch {}
            resolve();
          });
          return wrapCallbackOrPromise(cb, promise);
        },
        remove(keys, cb) {
          const promise = new Promise((resolve) => {
            try {
              const arr = Array.isArray(keys) ? keys : [keys];
              B.storageRemove(SLOT_INDEX, JSON.stringify(arr));
            } catch {}
            resolve();
          });
          return wrapCallbackOrPromise(cb, promise);
        },
      },
      onChanged: onStorageChangedEvent,
    },

    tabs: {
      get(tabId, cb) {
        const promise = new Promise((resolve, reject) => {
          try {
            const raw = B.tabsGet(SLOT_INDEX, Number(tabId || 0));
            const parsed = raw ? JSON.parse(raw) : null;
            if (!parsed) reject(new Error("Tab not found"));
            else resolve(parsed);
          } catch (e) {
            reject(e);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      query(queryObj, cb) {
        const promise = new Promise((resolve) => {
          try {
            const raw = B.tabsQuery(SLOT_INDEX, JSON.stringify(queryObj || {}));
            resolve(raw ? JSON.parse(raw) : []);
          } catch {
            resolve([]);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      create(createProps, cb) {
        const promise = new Promise((resolve, reject) => {
          const reqId = `tcreate_${SLOT_INDEX}_${callbackSeq++}`;
          pendingAsync.set(reqId, { resolve, reject });
          try {
            B.tabsCreate(reqId, SLOT_INDEX, String((createProps && createProps.url) || "about:blank"));
          } catch (e) {
            pendingAsync.delete(reqId);
            reject(e);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      update(tabId, updateProps, cb) {
        const promise = new Promise((resolve, reject) => {
          const reqId = `tupd_${SLOT_INDEX}_${callbackSeq++}`;
          pendingAsync.set(reqId, { resolve, reject });
          try {
            B.tabsUpdate(
              reqId,
              SLOT_INDEX,
              Number(tabId || 0),
              String((updateProps && updateProps.url) || "")
            );
          } catch (e) {
            pendingAsync.delete(reqId);
            reject(e);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      remove(tabId, cb) {
        const promise = new Promise((resolve) => {
          try {
            B.tabsRemove(SLOT_INDEX, Number(tabId || 0));
          } catch {}
          resolve();
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      reload(tabId, cb) {
        const promise = new Promise((resolve) => {
          const reqId = `treload_${SLOT_INDEX}_${callbackSeq++}`;
          pendingAsync.set(reqId, { resolve, reject: () => resolve() });
          try {
            B.tabsReload(reqId, SLOT_INDEX, Number(tabId || 0));
          } catch {
            pendingAsync.delete(reqId);
            resolve();
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      sendMessage(tabId, payload, cb) {
        return wrapCallbackOrPromise(cb, Promise.resolve());
      },
      onUpdated: onTabUpdatedEvent,
    },

    scripting: {
      executeScript(injection, cb) {
        const files = Array.isArray(injection && injection.files) ? injection.files : [];
        if (files.length > 0 && !injection.func) {
          // overlay.js is replaced by the native Compose HUD
          return wrapCallbackOrPromise(cb, Promise.resolve([]));
        }

        const promise = new Promise((resolve, reject) => {
          const reqId = `exec_${SLOT_INDEX}_${callbackSeq++}`;
          pendingAsync.set(reqId, {
            resolve(resArr) {
              resolve(Array.isArray(resArr) ? resArr : []);
            },
            reject,
          });
          try {
            const target = (injection && injection.target) || {};
            const tabId = Number(target.tabId || 0);
            const allFrames = Boolean(target.allFrames);
            const frameIds = Array.isArray(target.frameIds) ? target.frameIds : [];
            const funcStr = typeof injection.func === "function" ? injection.func.toString() : "";
            const argsJson = JSON.stringify(Array.isArray(injection.args) ? injection.args : []);
            B.executeScript(reqId, SLOT_INDEX, tabId, allFrames, JSON.stringify(frameIds), funcStr, argsJson);
          } catch (e) {
            pendingAsync.delete(reqId);
            reject(e);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
    },

    cookies: {
      getAll(details, cb) {
        const promise = new Promise((resolve) => {
          try {
            const raw = B.cookiesGetAll(SLOT_INDEX, String((details && details.domain) || ""));
            resolve(raw ? JSON.parse(raw) : []);
          } catch {
            resolve([]);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      remove(details, cb) {
        const promise = new Promise((resolve) => {
          try {
            const ok = B.cookiesRemove(
              SLOT_INDEX,
              String((details && details.url) || ""),
              String((details && details.name) || "")
            );
            resolve(ok ? { url: details.url, name: details.name } : null);
          } catch {
            resolve(null);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
    },

    browsingData: {
      remove(options, dataToRemove, cb) {
        const promise = new Promise((resolve) => {
          const reqId = `bdata_${SLOT_INDEX}_${callbackSeq++}`;
          pendingAsync.set(reqId, { resolve: () => resolve(), reject: () => resolve() });
          try {
            B.browsingDataRemove(reqId, SLOT_INDEX);
          } catch {
            pendingAsync.delete(reqId);
            resolve();
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
      removeOrigins(options, dataToRemove, cb) {
        const promise = new Promise((resolve) => {
          const reqId = `borig_${SLOT_INDEX}_${callbackSeq++}`;
          pendingAsync.set(reqId, { resolve: () => resolve(), reject: () => resolve() });
          try {
            B.browsingDataRemove(reqId, SLOT_INDEX);
          } catch {
            pendingAsync.delete(reqId);
            resolve();
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
    },

    downloads: {
      download(options, cb) {
        const promise = new Promise((resolve, reject) => {
          try {
            const id = B.downloadFile(
              SLOT_INDEX,
              String((options && options.url) || ""),
              String((options && options.filename) || "meta_vault.xlsx")
            );
            resolve(Number(id || 1));
          } catch (e) {
            reject(e);
          }
        });
        return wrapCallbackOrPromise(cb, promise);
      },
    },

    declarativeNetRequest: {
      updateSessionRules(opts, cb) {
        const promise = new Promise((resolve) => {
          try {
            B.updateSessionRules(SLOT_INDEX, JSON.stringify(opts || {}));
          } catch {}
          resolve();
        });
        return wrapCallbackOrPromise(cb, promise);
      },
    },

    alarms: {
      create(name, alarmInfo) {
        const periodMs = Math.max(5000, ((alarmInfo && alarmInfo.periodInMinutes) || 0.5) * 60000);
        if (alarmTimers.has(name)) clearInterval(alarmTimers.get(name));
        const id = setInterval(() => {
          onAlarmEvent._emit({ name });
        }, periodMs);
        alarmTimers.set(name, id);
      },
      clear(name) {
        if (alarmTimers.has(name)) {
          clearInterval(alarmTimers.get(name));
          alarmTimers.delete(name);
        }
        return Promise.resolve(true);
      },
      onAlarm: onAlarmEvent,
    },
  };

  global.__dispatchTabUpdated = function (tabId, changeInfoJson, tabJson) {
    try {
      const changeInfo = JSON.parse(changeInfoJson || "{}");
      const tab = JSON.parse(tabJson || "{}");
      onTabUpdatedEvent._emit(Number(tabId), changeInfo, tab);
    } catch {}
  };

  global.__dispatchRuntimeAction = function (actionReqId, messageJson) {
    let responded = false;
    const message = JSON.parse(messageJson || "{}");
    const sendResponse = (resp) => {
      if (responded) return;
      responded = true;
      try {
        B.onActionResponse(SLOT_INDEX, String(actionReqId), JSON.stringify(resp || { ok: true }));
      } catch {}
    };

    let anyAsync = false;
    for (const fn of Array.from(onMessageEvent._listeners)) {
      try {
        const ret = fn(message, { id: "meta-auto-pro" }, sendResponse);
        if (ret === true) anyAsync = true;
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    }
    if (!anyAsync && !responded) {
      sendResponse({ ok: true });
    }
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
