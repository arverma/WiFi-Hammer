(function () {
  const GA_ENDPOINT = "https://www.google-analytics.com/mp/collect";
  const CLIENT_ID_KEY = "ga_client_id";
  const SESSION_KEY = "ga_session";
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const EVENT_PARAMS_DEFAULTS = {
    engagement_time_msec: 100
  };

  let cachedClientId = null;
  let cachedOS = null;
  const QUEUE_KEY = "ga_event_queue";
  const QUEUE_MAX_EVENTS = 20;
  const QUEUE_MAX_AGE_MS = 48 * 60 * 60 * 1000; // GA accepts backdated events up to 72h
  let cachedChromeVersion = null;
  let cachedAppVersion = null;
  let flushing = false;
  let cachedSession = null;
  let sessionPromise = null;

  function getConfig() {
    if (typeof self !== "undefined" && self.ANALYTICS_CONFIG) {
      return self.ANALYTICS_CONFIG;
    }
    if (typeof globalThis !== "undefined" && globalThis.ANALYTICS_CONFIG) {
      return globalThis.ANALYTICS_CONFIG;
    }
    return null;
  }

  async function getClientId() {
    if (cachedClientId) return cachedClientId;
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        const stored = await chrome.storage.local.get(CLIENT_ID_KEY);
        if (stored && typeof stored[CLIENT_ID_KEY] === "string" && stored[CLIENT_ID_KEY]) {
          cachedClientId = stored[CLIENT_ID_KEY];
          return cachedClientId;
        }
      }

      let newId;
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        newId = crypto.randomUUID();
      } else {
        newId = `${Math.floor(Math.random() * 0x7fffffff)}.${Date.now()}`;
      }

      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        await chrome.storage.local.set({ [CLIENT_ID_KEY]: newId });
      }
      cachedClientId = newId;
      return cachedClientId;
    } catch {
      return null;
    }
  }

  async function getPlatformOS() {
    if (cachedOS) return cachedOS;
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getPlatformInfo === "function") {
        const info = await chrome.runtime.getPlatformInfo();
        cachedOS = info?.os || "unknown";
        return cachedOS;
      }
    } catch {
      // Ignore errors when querying platform info
    }
    return "unknown";
  }

  function getAppVersion() {
    if (cachedAppVersion) return cachedAppVersion;
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getManifest === "function") {
        const version = chrome.runtime.getManifest()?.version;
        if (typeof version === "string" && version) {
          cachedAppVersion = version;
          return cachedAppVersion;
        }
      }
    } catch {
      // fall through
    }
    return "unknown";
  }

  async function getChromeVersion() {
    if (cachedChromeVersion) return cachedChromeVersion;
    if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getBrowserInfo === "function") {
      try {
        const info = await chrome.runtime.getBrowserInfo();
        if (typeof info?.version === "string" && info.version) {
          cachedChromeVersion = info.version;
          return cachedChromeVersion;
        }
      } catch {
        // Fall back to the user agent when the browser info API is unavailable.
      }
    }

    try {
      const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";
      const match = userAgent.match(/Chrome\/([\d.]+)/);
      cachedChromeVersion = match?.[1] || "unknown";
      return cachedChromeVersion;
    } catch {
      return "unknown";
    }
  }

  async function getSession() {
    const now = Date.now();
    if (cachedSession && now - cachedSession.lastEventAt < SESSION_TIMEOUT_MS) {
      cachedSession.lastEventAt = now;
      try {
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) {
          await chrome.storage.session.set({ [SESSION_KEY]: cachedSession });
        }
      } catch {
        // Keep the in-memory session if session storage is unavailable.
      }
      return cachedSession;
    }
    if (sessionPromise) return sessionPromise;

    sessionPromise = (async () => {
      let stored = {};
      try {
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) {
          stored = await chrome.storage.session.get(SESSION_KEY);
        }
      } catch {
        stored = {};
      }

      const previous = stored?.[SESSION_KEY];
      const session = previous
        && Number.isFinite(previous.id)
        && Number.isFinite(previous.lastEventAt)
        && now - previous.lastEventAt < SESSION_TIMEOUT_MS
        ? { id: previous.id, lastEventAt: now }
        : { id: now, lastEventAt: now };
      cachedSession = session;
      try {
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) {
          await chrome.storage.session.set({ [SESSION_KEY]: session });
        }
      } catch {
        // Keep the in-memory session if session storage is unavailable.
      }
      return session;
    })();

    try {
      return await sessionPromise;
    } finally {
      sessionPromise = null;
    }
  }

  function isUrlOrIp(value) {
    if (typeof value !== "string") return false;
    // Checks for http/https URLs, common domains/paths, and IPv4 addresses
    if (/^https?:\/\//i.test(value)) return true;
    if (/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/.test(value)) return true;
    if (/fast\.com|netflix|nflxvideo|cloudflare/i.test(value)) return true;
    return false;
  }

  function sanitizeParam(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value === "boolean") {
      return value ? "true" : "false";
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed || isUrlOrIp(trimmed)) return null;
      return trimmed.slice(0, 100);
    }
    return null;
  }

  function sanitizeParams(rawParams = {}) {
    const clean = {};
    for (const [key, val] of Object.entries(rawParams)) {
      if (key === "os" || key === "chrome_version" || key === "app_version" || key === "client_id") continue;
      const sanitized = sanitizeParam(val);
      if (sanitized !== null) {
        clean[key] = sanitized;
      }
    }
    return clean;
  }

  // Returns the GA endpoint URL, or null when credentials are missing/invalid.
  function getEndpointUrl() {
    const config = getConfig();
    if (!config || !config.MEASUREMENT_ID || !config.API_SECRET) return null;
    const measurementId = String(config.MEASUREMENT_ID).trim();
    const apiSecret = String(config.API_SECRET).trim();
    if (!measurementId.startsWith("G-") || apiSecret.length === 0) return null;
    return `${GA_ENDPOINT}?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`;
  }

  // Builds one sanitized event with the privacy guarantees applied.
  async function buildEvent(name, params) {
    const os = await getPlatformOS();
    const chromeVersion = await getChromeVersion();
    const session = await getSession();
    const eventParams = {
      os,
      chrome_version: chromeVersion,
      app_version: getAppVersion(),
      session_id: session.id,
      ...EVENT_PARAMS_DEFAULTS,
      ...sanitizeParams(params)
    };
    eventParams.session_id = session.id;
    eventParams.engagement_time_msec = Number.isFinite(params.engagement_time_msec)
      ? params.engagement_time_msec
      : EVENT_PARAMS_DEFAULTS.engagement_time_msec;
    return { name: String(name).slice(0, 40), params: eventParams };
  }

  // Throws on network failure (no-cors fetch rejects only when the request cannot be made).
  async function postEvent(url, clientId, event, timestampMs) {
    if (typeof fetch !== "function") return;
    const payload = { client_id: clientId, events: [event] };
    if (Number.isFinite(timestampMs)) payload.timestamp_micros = Math.round(timestampMs * 1000);
    await fetch(url, { method: "POST", mode: "no-cors", body: JSON.stringify(payload) });
  }

  function freshQueue(value, now = Date.now()) {
    if (!Array.isArray(value)) return [];
    return value
      .filter((e) => e && typeof e.name === "string" && e.params && Number.isFinite(e.ts) && now - e.ts <= QUEUE_MAX_AGE_MS)
      .slice(-QUEUE_MAX_EVENTS);
  }

  async function readQueue() {
    try {
      const stored = await chrome.storage.local.get(QUEUE_KEY);
      return freshQueue(stored?.[QUEUE_KEY]);
    } catch {
      return [];
    }
  }

  async function enqueueEvent(event) {
    try {
      const queue = await readQueue();
      queue.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        name: event.name,
        params: event.params,
        ts: Date.now()
      });
      await chrome.storage.local.set({ [QUEUE_KEY]: queue.slice(-QUEUE_MAX_EVENTS) });
    } catch {
      // Queueing is best-effort.
    }
  }

  // Sends queued events oldest-first; an entry is removed only after its send succeeds.
  async function flushEventQueue() {
    if (flushing) return 0;
    flushing = true;
    let sent = 0;
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return 0;
      const url = getEndpointUrl();
      if (!url) return 0;
      const clientId = await getClientId();
      if (!clientId) return 0;
      while (true) {
        const queue = await readQueue();
        const head = queue[0];
        if (!head) break;
        try {
          await postEvent(url, clientId, { name: head.name, params: head.params }, head.ts);
        } catch {
          break;
        }
        const current = await readQueue();
        const rest = current.filter((e) => e.id !== head.id);
        await chrome.storage.local.set({ [QUEUE_KEY]: rest });
        sent++;
      }
    } catch {
      // Fail silently
    } finally {
      flushing = false;
    }
    return sent;
  }

  // options.queueIfOffline: keep the event and resend it once the network is back.
  async function trackEvent(name, params = {}, options = {}) {
    try {
      const url = getEndpointUrl();
      if (!url) return false;

      const clientId = await getClientId();
      if (!clientId) return false;

      const event = await buildEvent(name, params);
      const queueIfOffline = options?.queueIfOffline === true;

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        if (queueIfOffline) await enqueueEvent(event);
        return false;
      }

      try {
        await postEvent(url, clientId, event);
      } catch {
        // Wi-Fi up but internet down: navigator.onLine is still true here.
        if (queueIfOffline) await enqueueEvent(event);
        return false;
      }
      void flushEventQueue();
      return true;
    } catch {
      // Fail silently on network errors or fetch exceptions
      return false;
    }
  }

  const api = {
    trackEvent,
    flushEventQueue,
    getAppVersion,
    getClientId,
    getPlatformOS,
    getChromeVersion,
    getSession,
    EVENT_PARAMS_DEFAULTS,
    sanitizeParam,
    sanitizeParams,
    isUrlOrIp
  };

  if (typeof self !== "undefined") {
    self.WiFiHammerAnalytics = api;
    self.trackEvent = trackEvent;
    self.flushEventQueue = flushEventQueue;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WiFiHammerAnalytics = api;
    globalThis.trackEvent = trackEvent;
    globalThis.flushEventQueue = flushEventQueue;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
