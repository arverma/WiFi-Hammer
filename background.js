const ALARM_NAME = "speed-nudge";
const WAKE_HISTORY_KEY = "wakeHistory";
const REAL_TEST_HISTORY_KEY = "realTestHistory";
const MONITORING_KEY = "monitoringEnabled";
const FREQUENCY_KEY = "frequencyMinutes";
const STATUS_KEY = "monitorStatus";
const PROBE_FAILURES_KEY = "watchdogConsecutiveFailures";
const INSTALL_DATE_KEY = "installedAt";
const WAKE_ATTEMPTS_KEY = "totalWakeAttempts";
const WAKE_SUCCESSES_KEY = "totalWakeSuccesses";
const MAX_UNINSTALL_URL_LENGTH = 1023;
const DEFAULT_FREQUENCY_MINUTES = 30;
const MIN_FREQUENCY_MINUTES = 5;
const MAX_FREQUENCY_MINUTES = 360;
const FAST_HOME_URL = "https://fast.com/";
const PROBE_URL = "https://fast.com/favicon.ico";
const CONFIG_ENDPOINT = "https://api.fast.com/netflix/speedtest/v2";
const FAST_FALLBACK_TOKEN = "YXNkZmFzZGxmbnNkYWZoYXNkZmhrYWxm";
const CLOUDFLARE_DOWN_URL = "https://speed.cloudflare.com/__down";
const CLOUDFLARE_UP_URL = "https://speed.cloudflare.com/__up";
const CLOUDFLARE_PROBE_URL = `${CLOUDFLARE_DOWN_URL}?bytes=0`;
const CLOUDFLARE_TARGET = Object.freeze({
  provider: "cloudflare",
  name: "fallback", // shown in the Diagnostics panel, so no vendor name
  url: CLOUDFLARE_DOWN_URL
});
const RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours — rolling window
const REQUEST_TIMEOUT_MS = 10_000;
const FAST_SCRAPE_TIMEOUT_MS = 5_000;
// A router wake-up drops the link for ~30-60s, so keep retrying the speed-test
// config instead of reporting "unreachable" while the connection is coming back.
const RECOVERY_WINDOW_MS = 90_000;
const PROBE_RECOVERY_WINDOW_MS = 20_000;
const RECOVERY_RETRY_DELAY_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_RTT_THRESHOLD_MS = 3_000;
const PROBE_FAILURE_THRESHOLD = 2;
const MIN_CONNECTIONS = 1;
const MAX_CONNECTIONS = 8;
const MIN_TEST_SECONDS = 5;
const MAX_TEST_SECONDS = 10;
const DOWNLOAD_CHUNK_BYTES = 26_214_400;
const UPLOAD_CHUNK_BYTES = 2_621_440;
const PROBE_DOWNLOAD_BYTES = 128_000;
const PROBE_UPLOAD_BYTES = 64_000;
const MAX_TARGET_ATTEMPTS = 3;
let measurementInFlight = false;
// Per-run context so wake_failure can report how far the wake got. Only one
// run can be in flight (measurementInFlight), so module state is safe.
const wakeRun = { attempts: 0, exhausted: false, fallbackUsed: false };
// Out-of-band tags on thrown errors; keeps every user-visible message unchanged.
const wakeErrorTags = new WeakMap();

if (typeof importScripts === "function") {
  try {
    importScripts("analytics-config.js", "analytics.js", "diagnostics.js");
  } catch (err) {
    console.warn("WiFi Hammer analytics/diagnostics failed to load:", err);
  }
}

function sendAnalyticsEvent(name, params, options) {
  if (typeof trackEvent === "function") {
    void trackEvent(name, params, options);
  }
}

function flushQueuedAnalytics() {
  if (typeof flushEventQueue === "function") {
    void flushEventQueue();
  }
}

// wake_failure is the event that most often happens while the internet is down,
// so it is the only one queued for a later resend.
const QUEUED_EVENT_OPTIONS = { queueIfOffline: true };

if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("online", flushQueuedAnalytics);
}

function logBackgroundDiagnostic(event, details = null, error = null) {
  if (typeof logDiagnostic === "function") {
    void logDiagnostic("background", event, details, error);
  }
}

function tagWakeError(error, tag) {
  if (error !== null && typeof error === "object") {
    wakeErrorTags.set(error, { ...wakeErrorTags.get(error), ...tag });
  }
  return error;
}

function getWakeErrorTag(error) {
  return (error !== null && typeof error === "object" && wakeErrorTags.get(error)) || {};
}

// Strips anything that could identify a user or network before it goes to GA.
function scrubErrorText(value, maxLength) {
  return String(value ?? "")
    .replace(/\?\S*/g, "")
    .replace(/https?:\/\/\S*/gi, "[url]")
    .replace(/[^\s@]+@[^\s@]+/g, "[email]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
    .replace(/\b(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}\b/gi, "[ip]")
    .replace(/\b[\w-]*(?:fast\.com|netflix|nflxvideo|cloudflare)[\w.-]*/gi, "[host]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

// Returns { errorType, httpStatus? }. First three groups are the legacy values
// and keep their original match rules; everything after only splits what used to be "other".
function classifyWakeFailure(error, { attemptsExhausted = false } = {}) {
  const msg = (error instanceof Error ? error.message : String(error || "")).toLowerCase();
  const name = (error && typeof error === "object" && typeof error.name === "string") ? error.name : "";
  const tag = getWakeErrorTag(error);

  // For aggregate errors, classify by the most common underlying cause
  if (error && typeof error === "object" && Array.isArray(error.errors) && error.errors.length > 0) {
    const classifications = error.errors.map((e) => classifyWakeFailure(e, { attemptsExhausted }));
    const counts = {};
    for (const c of classifications) {
      const key = c.errorType;
      counts[key] = (counts[key] || 0) + 1;
    }
    let maxCount = 0;
    let mostCommon = null;
    for (const [errorType, count] of Object.entries(counts)) {
      if (count > maxCount) {
        maxCount = count;
        mostCommon = classifications.find((c) => c.errorType === errorType);
      }
    }
    if (mostCommon) return mostCommon;
  }

  if (msg.includes("reach the network") || msg.includes("offline")) return { errorType: "no_network" };
  if (tag.kind === "aborted") return { errorType: "aborted" }; // aborted by a caller, not our timeout
  if (msg.includes("abort") || msg.includes("timeout") || msg.includes("timed out")) return { errorType: "timeout" };

  if (typeof navigator !== "undefined" && navigator.onLine === false) return { errorType: "offline" };
  if (tag.kind === "http_error") return { errorType: "http_error", httpStatus: tag.status };
  if (tag.kind === "captive_portal") return { errorType: "captive_portal" };
  if (/err_name_not_resolved|err_cert|err_ssl|ssl|tls|certificate|\bdns\b|getaddrinfo/.test(msg)) {
    return { errorType: "dns_or_tls_error" };
  }
  if (name === "TypeError" || /failed to fetch|networkerror|load failed|network error/.test(msg)) {
    return { errorType: "fetch_network_error" };
  }
  if (msg.includes("already running")) return { errorType: "already_running" };
  if (msg.includes("no data back")) return { errorType: "no_data_received" };
  if (attemptsExhausted) return { errorType: "max_attempts_reached" };
  
  // Check for speedtest_unreachable last, after all specific checks
  if (msg.includes("speed test") || msg.includes("fast.com")) return { errorType: "speedtest_unreachable" };
  
  return { errorType: "other" };
}

function categorizeWakeError(error) {
  return classifyWakeFailure(error).errorType;
}

// Single place that shapes wake_failure params, so error_type is always set.
function buildWakeFailureParams({ trigger, classified, error, attemptCount, timeToFailMs, fallbackUsed }) {
  const errorType = classified?.errorType || "other";
  const params = {
    trigger,
    error_type: errorType,
    attempt_count: Number.isFinite(attemptCount) ? attemptCount : 0
  };
  if (Number.isFinite(timeToFailMs)) params.time_to_fail_ms = timeToFailMs;
  if (typeof fallbackUsed === "boolean") params.fallback_used = fallbackUsed;
  if (errorType === "http_error" && Number.isFinite(classified.httpStatus)) {
    params.http_status = classified.httpStatus;
  }
  
  // Always include error_name and error_msg for all error types
  const hasError = error !== null && error !== undefined;
  const rawName = !hasError
    ? "none"
    : (typeof error === "object" && error.name ? error.name : typeof error);
  params.error_name = scrubErrorText(rawName, 40) || "unknown";
  params.error_msg = scrubErrorText(error instanceof Error ? error.message : error, 100) || "none";
  
  return params;
}

function getUninstallConfigUrl() {
  const config = (typeof self !== "undefined" && self.ANALYTICS_CONFIG)
    ? self.ANALYTICS_CONFIG
    : (typeof globalThis !== "undefined" && globalThis.ANALYTICS_CONFIG)
      ? globalThis.ANALYTICS_CONFIG
      : null;
  return config?.UNINSTALL_URL || config?.FEEDBACK_FORM_URL || "";
}

function getUninstallParamMap() {
  const config = (typeof self !== "undefined" && self.ANALYTICS_CONFIG)
    ? self.ANALYTICS_CONFIG
    : (typeof globalThis !== "undefined" && globalThis.ANALYTICS_CONFIG)
      ? globalThis.ANALYTICS_CONFIG
      : null;
  return config?.UNINSTALL_PARAM_MAP || {};
}

// paramMap lets a Google Form receive values: its prefill keys are "entry.<id>", not "v"/"os"/"days"/etc.
function buildUninstallURL({ baseUrl, version, os, daysInstalled, attempts, successes, paramMap = getUninstallParamMap() }) {
  if (!baseUrl || typeof baseUrl !== "string") return "";
  const trimmed = baseUrl.trim();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return "";

  try {
    const url = new URL(trimmed);
    const versionKey = paramMap?.version || "v";
    const osKey = paramMap?.os || "os";
    const daysKey = paramMap?.days || "days";
    const attemptsKey = paramMap?.attempts || "attempts";
    const successesKey = paramMap?.successes || "successes";
    url.searchParams.set("usp", "pp_url"); // marks a Google Forms prefilled link
    if (version) url.searchParams.set(versionKey, String(version).slice(0, 20));
    if (os) url.searchParams.set(osKey, String(os).slice(0, 20));
    if (Number.isFinite(daysInstalled)) url.searchParams.set(daysKey, String(Math.max(0, Math.floor(daysInstalled))));
    if (Number.isFinite(attempts)) url.searchParams.set(attemptsKey, String(Math.max(0, Math.floor(attempts))));
    if (Number.isFinite(successes)) url.searchParams.set(successesKey, String(Math.max(0, Math.floor(successes))));

    let finalUrl = url.toString();
    if (finalUrl.length <= MAX_UNINSTALL_URL_LENGTH) {
      return finalUrl;
    }

    const nonEssentialParams = [attemptsKey, successesKey, daysKey, osKey, versionKey];
    for (const p of nonEssentialParams) {
      url.searchParams.delete(p);
      finalUrl = url.toString();
      if (finalUrl.length <= MAX_UNINSTALL_URL_LENGTH) {
        return finalUrl;
      }
    }
    return finalUrl.slice(0, MAX_UNINSTALL_URL_LENGTH);
  } catch {
    return "";
  }
}

async function incrementWakeCounter(key) {
  try {
    const stored = await chrome.storage.local.get(key);
    const current = typeof stored[key] === "number" ? stored[key] : 0;
    await chrome.storage.local.set({ [key]: current + 1 });
  } catch {
    // Fail silently
  }
}

async function syncUninstallURL() {
  if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.setUninstallURL !== "function") {
    return;
  }
  try {
    const baseUrl = getUninstallConfigUrl();
    if (!baseUrl) {
      await chrome.runtime.setUninstallURL("");
      return;
    }

    const stored = await chrome.storage.local.get([INSTALL_DATE_KEY, WAKE_ATTEMPTS_KEY, WAKE_SUCCESSES_KEY]);
    let installedAt = stored[INSTALL_DATE_KEY];
    if (!installedAt || typeof installedAt !== "number") {
      installedAt = Date.now();
      await chrome.storage.local.set({ [INSTALL_DATE_KEY]: installedAt });
    }

    const attempts = typeof stored[WAKE_ATTEMPTS_KEY] === "number" ? stored[WAKE_ATTEMPTS_KEY] : 0;
    const successes = typeof stored[WAKE_SUCCESSES_KEY] === "number" ? stored[WAKE_SUCCESSES_KEY] : 0;
    const daysInstalled = Math.max(0, Math.floor((Date.now() - installedAt) / (1000 * 60 * 60 * 24)));

    let os = "unknown";
    if (typeof chrome.runtime.getPlatformInfo === "function") {
      try {
        const info = await chrome.runtime.getPlatformInfo();
        if (info?.os) os = info.os;
      } catch {
        // ignore
      }
    }

    const manifest = typeof chrome.runtime.getManifest === "function" ? chrome.runtime.getManifest() : null;
    const version = manifest?.version || "unknown";

    const uninstallUrl = buildUninstallURL({
      baseUrl,
      version,
      os,
      daysInstalled,
      attempts,
      successes
    });

    await chrome.runtime.setUninstallURL(uninstallUrl);
  } catch {
    // Fail silently
  }
}

function handleInstalled(details) {
  void ensureAlarm();
  void syncUninstallURL();
  if (details?.reason !== "install") return;

  const manifest = (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getManifest === "function")
    ? chrome.runtime.getManifest()
    : { version: "unknown" };
  sendAnalyticsEvent("extension_installed", {
    reason: details?.reason || "install",
    version: manifest?.version || "unknown",
    previous_version: details?.previousVersion || ""
  });
}

chrome.runtime.onInstalled.addListener(handleInstalled);

chrome.runtime.onStartup.addListener(() => {
  flushQueuedAnalytics();
  void ensureAlarm();
  void syncUninstallURL();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "setMonitoring") {
    void setMonitoring(Boolean(message.enabled))
      .then(() => sendResponse({ ok: true, enabled: Boolean(message.enabled) }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "runNow") {
    void runSpeedNudge({ fullTest: true })
      .then((result) => sendResponse(result?.skipped
        ? { ok: true, skipped: true, reason: result.reason }
        : { ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "getMonitoringState") {
    void getMonitoringState()
      .then((state) => sendResponse({ ok: true, ...state }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "setFrequency") {
    void setFrequency(message.minutes)
      .then((minutes) => sendResponse({ ok: true, minutes }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    flushQueuedAnalytics();
    void runWatchdogCycle().catch((error) => {
      logBackgroundDiagnostic("alarm_handler_error", null, error);
      console.warn("WiFi Hammer alarm handler failed:", error);
    });
  }
});

async function ensureAlarm() {
  const stored = await chrome.storage.local.get([MONITORING_KEY, FREQUENCY_KEY]);
  await chrome.storage.local.set({
    [FREQUENCY_KEY]: normalizeFrequency(stored[FREQUENCY_KEY])
  });
  await setMonitoring(stored[MONITORING_KEY] !== false);
}

async function setMonitoring(enabled) {
  await chrome.storage.local.set({ [MONITORING_KEY]: enabled });
  if (enabled) {
    const frequency = await getFrequency();
    await chrome.alarms.create(ALARM_NAME, {
      delayInMinutes: 1,
      periodInMinutes: frequency
    });
  } else {
    await chrome.alarms.clear(ALARM_NAME);
    await chrome.storage.local.set({ [PROBE_FAILURES_KEY]: 0 });
  }
}

async function getMonitoringState() {
  const stored = await chrome.storage.local.get([MONITORING_KEY, FREQUENCY_KEY, STATUS_KEY]);
  return {
    enabled: stored[MONITORING_KEY] !== false,
    minutes: normalizeFrequency(stored[FREQUENCY_KEY]),
    status: stored[STATUS_KEY] || null
  };
}

async function getFrequency() {
  const stored = await chrome.storage.local.get(FREQUENCY_KEY);
  return normalizeFrequency(stored[FREQUENCY_KEY]);
}

async function setFrequency(value) {
  const minutes = normalizeFrequency(value);
  if (Number(value) !== minutes || minutes < MIN_FREQUENCY_MINUTES || minutes > MAX_FREQUENCY_MINUTES) {
    throw new Error("Pick a time from 5 minutes to 6 hours.");
  }
  await chrome.storage.local.set({ [FREQUENCY_KEY]: minutes });
  if (await getMonitoringState().then((state) => state.enabled)) {
    await setMonitoring(true);
  }
  return minutes;
}

function shouldTriggerWatchdogHammer({ healthy, consecutiveFailures }) {
  return !healthy && consecutiveFailures >= PROBE_FAILURE_THRESHOLD;
}

function isFastHost(hostname) {
  return hostname === "fast.com" || hostname.endsWith(".fast.com");
}

function isCloudflareHost(hostname) {
  return hostname === "speed.cloudflare.com";
}

async function probeUrl(url, hostMatches) {
  const startedAt = performance.now();
  const response = await fetchWithTimeout(url, {
    cache: "no-store",
    credentials: "omit"
  }, PROBE_TIMEOUT_MS);
  const rttMs = Math.round(performance.now() - startedAt);
  const responseUrl = new URL(response.url || url);
  if (!hostMatches(responseUrl.hostname)) {
    throw tagWakeError(new Error("Network probe was redirected."), { kind: "captive_portal" });
  }
  await response.body?.cancel?.();
  return { healthy: rttMs <= PROBE_RTT_THRESHOLD_MS, rttMs };
}

async function probeNetwork() {
  const startedAt = performance.now();
  try {
    return { ...(await probeUrl(PROBE_URL, isFastHost)), fallbackUsed: false };
  } catch (primaryError) {
    if (getWakeErrorTag(primaryError).kind === "captive_portal") {
      return {
        healthy: false,
        rttMs: Math.round(performance.now() - startedAt),
        errorType: categorizeWakeError(primaryError),
        fallbackUsed: false
      };
    }
    logBackgroundDiagnostic("probe_fallback", {
      errorType: categorizeWakeError(primaryError)
    }, primaryError);
    const fallbackStartedAt = performance.now();
    try {
      return { ...(await probeUrl(CLOUDFLARE_PROBE_URL, isCloudflareHost)), fallbackUsed: true };
    } catch (fallbackError) {
      return {
        healthy: false,
        rttMs: Math.round(performance.now() - fallbackStartedAt),
        errorType: categorizeWakeError(fallbackError),
        fallbackUsed: true
      };
    }
  }
}

async function runWatchdogCycle() {
  const state = await getMonitoringState();
  if (!state.enabled) return;

  const probe = await probeNetwork();
  const stored = await chrome.storage.local.get([PROBE_FAILURES_KEY, STATUS_KEY]);
  const previousFailures = Number.isFinite(stored[PROBE_FAILURES_KEY]) ? stored[PROBE_FAILURES_KEY] : 0;
  const consecutiveFailures = probe.healthy ? 0 : previousFailures + 1;
  const now = Date.now();
  const previousStatus = stored[STATUS_KEY] || {};
  await chrome.storage.local.set({
    [PROBE_FAILURES_KEY]: consecutiveFailures,
    [STATUS_KEY]: {
      ...previousStatus,
      lastCheckAt: now,
      lastProbeAt: now,
      lastProbeResult: probe.healthy ? "ok" : "fail",
      lastProbeRttMs: probe.rttMs
    }
  });

  const probeParams = {
    result: probe.healthy ? "ok" : "fail",
    failure_count: consecutiveFailures,
    threshold_ms: PROBE_RTT_THRESHOLD_MS,
    interval_minutes: state.minutes,
    fallback_used: Boolean(probe.fallbackUsed)
  };
  if (Number.isFinite(probe.rttMs)) probeParams.rtt_ms = probe.rttMs;
  if (probe.errorType) probeParams.error_type = probe.errorType;
  logBackgroundDiagnostic("network_probe", probeParams);
  sendAnalyticsEvent("network_probe", probeParams);

  if (!shouldTriggerWatchdogHammer({ healthy: probe.healthy, consecutiveFailures })) return;

  const triggerParams = {
    reason: "consecutive_probe_failures",
    consecutive_failures: consecutiveFailures,
    threshold_ms: PROBE_RTT_THRESHOLD_MS,
    interval_minutes: state.minutes
  };
  if (Number.isFinite(probe.rttMs)) triggerParams.rtt_ms = probe.rttMs;
  sendAnalyticsEvent("auto_hammer_triggered", triggerParams);
  sendAnalyticsEvent("auto_hammer_pulse", {
    mode: "watchdog",
    reason: "consecutive_probe_failures",
    consecutive_failures: consecutiveFailures
  });
  await chrome.storage.local.set({ [PROBE_FAILURES_KEY]: 0 });
  await runSpeedNudge({ fullTest: true, trigger: "watchdog" });
}

async function runSpeedNudge({ fullTest = false, trigger } = {}) {
  const wakeTrigger = trigger || (fullTest ? "manual" : "auto");
  if (measurementInFlight) {
    // Overlap is a skip, not a failure: the running wake already covers this one.
    // Returns before the attempt counter so skips never inflate attempts.
    logBackgroundDiagnostic("wake_skipped", { mode: wakeTrigger, reason: "already_running" });
    sendAnalyticsEvent("wake_skipped", {
      trigger: wakeTrigger,
      reason: "already_running"
    }, QUEUED_EVENT_OPTIONS);
    return { skipped: true, reason: "already_running" };
  }
  measurementInFlight = true;
  wakeRun.attempts = 0;
  wakeRun.exhausted = false;
  wakeRun.fallbackUsed = false;
  const startedAt = Date.now();
  logBackgroundDiagnostic("wake_start", { mode: wakeTrigger });
  await incrementWakeCounter(WAKE_ATTEMPTS_KEY);
  try {
    const test = await measureConnection({ fullTest });
    if (!Number.isFinite(test.downloadMbps) || !Number.isFinite(test.uploadMbps)) {
      throw new Error("Could not wake Wi‑Fi this time.");
    }

    await incrementWakeCounter(WAKE_SUCCESSES_KEY);
    await syncUninstallURL();

    const now = Date.now();
    const historyKey = trigger === "watchdog"
      ? WAKE_HISTORY_KEY
      : (fullTest ? REAL_TEST_HISTORY_KEY : WAKE_HISTORY_KEY);
    const stored = await chrome.storage.local.get([historyKey, STATUS_KEY]);
    const history = pruneHistory(stored[historyKey], now);
    history.push([now, roundMbps(test.downloadMbps), roundMbps(test.uploadMbps)]);
    const previous = stored[STATUS_KEY] || {};
    const beforeDownload = Number.isFinite(previous.downloadMbps) ? previous.downloadMbps : null;
    const beforeUpload = Number.isFinite(previous.uploadMbps) ? previous.uploadMbps : null;
    const timeToRecoverMs = Math.max(0, now - startedAt);
    const wakeProvider = test.provider || "primary";
    logBackgroundDiagnostic("wake_success", {
      mode: wakeTrigger,
      provider: wakeProvider,
      downloadMbps: roundMbps(test.downloadMbps),
      uploadMbps: roundMbps(test.uploadMbps),
      timeToRecoverMs,
      server: test.server
    });
    sendAnalyticsEvent("wake_success", {
      trigger: wakeTrigger,
      fallback_used: wakeProvider === "fallback",
      time_to_recover_ms: timeToRecoverMs,
      before_download_mbps: beforeDownload,
      after_download_mbps: roundMbps(test.downloadMbps),
      before_upload_mbps: beforeUpload,
      after_upload_mbps: roundMbps(test.uploadMbps)
    });
    await chrome.storage.local.set({
      [historyKey]: history,
      [STATUS_KEY]: {
        lastAttemptAt: startedAt,
        lastSuccessAt: now,
        lastError: null,
        lastCheckAt: fullTest ? previous.lastCheckAt || null : now,
        lastHammerAt: fullTest ? now : previous.lastHammerAt || null,
        downloadMbps: roundMbps(test.downloadMbps),
        uploadMbps: roundMbps(test.uploadMbps),
        unloadedLatencyMs: test.unloadedLatencyMs,
        loadedLatencyMs: test.loadedLatencyMs,
        downloadBytes: test.downloadBytes,
        uploadBytes: test.uploadBytes,
        server: test.server,
        mode: test.mode
      }
    });
    return history.at(-1);
  } catch (error) {
    const timeToFailMs = Math.max(0, Date.now() - startedAt);
    const classified = classifyWakeFailure(error, { attemptsExhausted: wakeRun.exhausted });
    logBackgroundDiagnostic("wake_failure", {
      mode: wakeTrigger,
      errorType: classified.errorType,
      timeToFailMs,
      fallbackAttempted: wakeRun.fallbackUsed
    }, error);
    sendAnalyticsEvent("wake_failure", buildWakeFailureParams({
      trigger: wakeTrigger,
      classified,
      error,
      attemptCount: wakeRun.attempts,
      timeToFailMs,
      fallbackUsed: wakeRun.fallbackUsed
    }), QUEUED_EVENT_OPTIONS);
    console.warn("WiFi Hammer speed nudge failed:", error);
    const previous = await chrome.storage.local.get(STATUS_KEY);
    const prior = previous[STATUS_KEY] || {};
    await chrome.storage.local.set({
      [STATUS_KEY]: {
        lastAttemptAt: startedAt,
        lastSuccessAt: prior.lastSuccessAt || null,
        lastCheckAt: prior.lastCheckAt || null,
        lastHammerAt: prior.lastHammerAt || null,
        lastError: error instanceof Error ? error.message : "Wake-up failed."
      }
    });
    await syncUninstallURL();
    throw error;
  } finally {
    measurementInFlight = false;
  }
}

function extractValidFastTargets(config) {
  if (!config || typeof config !== "object" || !Array.isArray(config.targets)) {
    return [];
  }
  return config.targets.filter((target) => {
    if (!target || typeof target.url !== "string") return false;
    try {
      const parsed = new URL(target.url);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  });
}

function remainingTimeoutMs(deadline, maxMs = REQUEST_TIMEOUT_MS) {
  if (!Number.isFinite(deadline)) return maxMs;
  return Math.max(1000, Math.min(maxMs, deadline - Date.now()));
}

async function tryCloudflareFallback({ fullTest, reason, primaryError, timeoutMs }) {
  wakeRun.fallbackUsed = true;
  wakeRun.attempts++;
  logBackgroundDiagnostic("fallback_triggered", {
    reason,
    errorType: primaryError ? categorizeWakeError(primaryError) : null
  }, primaryError || null);
  return measureTarget(CLOUDFLARE_TARGET, [CLOUDFLARE_TARGET], fullTest, timeoutMs);
}

async function measureConnection({
  fullTest = false,
  recoveryWindowMs = fullTest ? RECOVERY_WINDOW_MS : PROBE_RECOVERY_WINDOW_MS,
  retryDelayMs = RECOVERY_RETRY_DELAY_MS
} = {}) {
  const hasWindow = recoveryWindowMs > 0;
  const deadline = hasWindow ? Date.now() + recoveryWindowMs : Infinity;
  const scrapeTimeoutMs = hasWindow
    ? Math.min(FAST_SCRAPE_TIMEOUT_MS, Math.max(1000, Math.floor(recoveryWindowMs / 4)))
    : FAST_SCRAPE_TIMEOUT_MS;
  const fastToken = await resolveFastToken(scrapeTimeoutMs);
  let lastError;
  let cycle = 0;

  while (true) {
    cycle += 1;
    let targets = [];
    let configError = null;
    try {
      const configTimeoutMs = cycle === 1 && hasWindow
        ? Math.min(REQUEST_TIMEOUT_MS, Math.max(1000, Math.floor(recoveryWindowMs / 2)))
        : remainingTimeoutMs(deadline, REQUEST_TIMEOUT_MS);
      const config = await fetchFastConfig({
        recoveryWindowMs: 0,
        retryDelayMs,
        requestTimeoutMs: configTimeoutMs,
        token: fastToken
      });
      targets = extractValidFastTargets(config);
      if (targets.length === 0) {
        configError = new Error("Could not reach the network.");
      }
    } catch (error) {
      configError = error;
    }

    if (targets.length > 0) {
      let targetError;
      for (const target of targets.slice(0, MAX_TARGET_ATTEMPTS)) {
        wakeRun.attempts++;
        try {
          return await measureTarget(target, targets, fullTest);
        } catch (error) {
          targetError = error;
        }
      }

      try {
        return await tryCloudflareFallback({
          fullTest,
          reason: "primary_targets_failed",
          primaryError: targetError,
          timeoutMs: REQUEST_TIMEOUT_MS
        });
      } catch (fallbackError) {
        wakeRun.exhausted = true;
        throw fallbackError || targetError || new Error("Network wake-up failed.");
      }
    }

    try {
      return await tryCloudflareFallback({
        fullTest,
        reason: configError?.message === "Could not reach the network." ? "primary_invalid_targets" : "primary_config_failed",
        primaryError: configError,
        timeoutMs: remainingTimeoutMs(deadline, REQUEST_TIMEOUT_MS)
      });
    } catch (fallbackError) {
      lastError = fallbackError;
      const fallbackType = categorizeWakeError(fallbackError);
      if (fallbackType === "aborted" || fallbackType === "no_data_received" || fallbackType === "captive_portal") {
        throw fallbackError;
      }
      if (!hasWindow || Date.now() + retryDelayMs >= deadline) {
        throw lastError || configError || new Error("Couldn't reach the speed test — check your connection.");
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

function buildTargetRequest(type, target, bytes) {
  if (target?.provider === "cloudflare") {
    if (type === "latency") {
      return {
        url: CLOUDFLARE_PROBE_URL,
        options: {
          method: "GET",
          cache: "no-store",
          credentials: "omit"
        }
      };
    }
    if (type === "upload") {
      // text/plain is CORS-safelisted, avoiding an OPTIONS preflight on /__up.
      return {
        url: CLOUDFLARE_UP_URL,
        options: {
          method: "POST",
          body: new Uint8Array(bytes),
          cache: "no-store",
          credentials: "omit",
          headers: { "Content-Type": "text/plain" }
        }
      };
    }
    return {
      url: `${CLOUDFLARE_DOWN_URL}?bytes=${bytes}`,
      options: {
        method: "GET",
        cache: "no-store",
        credentials: "omit"
      }
    };
  }

  return {
    url: rangeUrl(target.url, type === "latency" ? 0 : bytes),
    options: {
      method: type === "download" ? "GET" : "POST",
      body: type === "download" ? undefined : new Uint8Array(type === "latency" ? 0 : bytes),
      cache: "no-store",
      credentials: "omit",
      headers: type === "download" ? {} : { "Content-Type": "application/octet-stream" }
    }
  };
}

async function measureTarget(target, targets, fullTest, timeoutMs = REQUEST_TIMEOUT_MS) {
  const provider = target?.provider === "cloudflare" ? "fallback" : "primary";
  const unloadedLatencyMs = await measureLatency(target, timeoutMs);
  if (!fullTest) {
    const download = await transferProbe("download", target, PROBE_DOWNLOAD_BYTES, timeoutMs);
    const upload = await transferProbe("upload", target, PROBE_UPLOAD_BYTES, timeoutMs);
    return {
      downloadMbps: download.mbps,
      uploadMbps: upload.mbps,
      unloadedLatencyMs,
      loadedLatencyMs: null,
      downloadBytes: download.bytes,
      uploadBytes: upload.bytes,
      server: target.name || target.url,
      provider,
      mode: "probe"
    };
  }
  const download = await measurePhase("download", target, targets, DOWNLOAD_CHUNK_BYTES);
  const [upload, loadedLatencyMs] = await Promise.all([
    measurePhase("upload", target, targets, UPLOAD_CHUNK_BYTES),
    measureLatency(target)
  ]);
  return {
    downloadMbps: download.mbps,
    uploadMbps: upload.mbps,
    unloadedLatencyMs,
    loadedLatencyMs,
    downloadBytes: download.bytes,
    uploadBytes: upload.bytes,
    server: target.name || target.url,
    provider,
    mode: "full"
  };
}

async function transferProbe(type, target, bytes, timeoutMs = REQUEST_TIMEOUT_MS) {
  const started = performance.now();
  const { url, options } = buildTargetRequest(type, target, bytes);
  const response = await fetchWithTimeout(url, options, timeoutMs);
  const data = await response.arrayBuffer();
  const measuredBytes = type === "upload" ? bytes : data.byteLength;
  if (measuredBytes <= 0) throw new Error("Got no data back from the network.");
  return {
    bytes: measuredBytes,
    mbps: (measuredBytes * 8) / Math.max((performance.now() - started) / 1000, 0.001) / 1_000_000
  };
}

async function measureLatency(target, timeoutMs = REQUEST_TIMEOUT_MS) {
  const started = performance.now();
  const { url, options } = buildTargetRequest("latency", target, 0);
  const response = await fetchWithTimeout(url, options, timeoutMs);
  if (target?.provider === "cloudflare" && response.url && !isCloudflareHost(new URL(response.url).hostname)) {
    throw tagWakeError(new Error("Network probe was redirected."), { kind: "captive_portal" });
  }
  await response.arrayBuffer();
  return Math.round(performance.now() - started);
}

async function measurePhase(type, primaryTarget, targets, chunkBytes) {
  const started = performance.now();
  const stopAt = started + MAX_TEST_SECONDS * 1000;
  const bytesByConnection = Array(MAX_CONNECTIONS).fill(0);
  const controllers = new Set();
  let nextTargetIndex = 0;

  const worker = async (workerIndex) => {
    while (performance.now() < stopAt) {
      const target = targets[(nextTargetIndex++) % Math.min(targets.length, 5)] || primaryTarget;
      const controller = new AbortController();
      controllers.add(controller);
      try {
        const { url, options } = buildTargetRequest(type, target, chunkBytes);
        const response = await fetchWithTimeout(url, {
          ...options,
          signal: controller.signal
        });
        await readMeasuredBody(type, response, chunkBytes, (byteLength) => {
          bytesByConnection[workerIndex] += byteLength;
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        logBackgroundDiagnostic("worker_conn_reset", { workerIndex, type }, error);
        break;
      } finally {
        controllers.delete(controller);
      }
    }
  };

  const workers = Array.from({ length: MAX_CONNECTIONS }, (_, index) => worker(index));
  
  let elapsed = 0;
  while (elapsed < MAX_TEST_SECONDS) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    elapsed++;
    const currentBytes = bytesByConnection.reduce((sum, value) => sum + value, 0);
    const currentElapsed = Math.max((performance.now() - started) / 1000, 0.001);
    const currentMbps = (currentBytes * 8) / currentElapsed / 1_000_000;
    
    chrome.runtime.sendMessage({
      type: "speedTestProgress",
      phase: type,
      elapsedSeconds: elapsed,
      totalSeconds: MAX_TEST_SECONDS,
      mbps: currentMbps,
      bytes: currentBytes
    }).catch(() => {}); // ignore errors if popup closed
  }

  controllers.forEach((controller) => controller.abort());
  await Promise.allSettled(workers);

  const elapsedSeconds = Math.max((performance.now() - started) / 1000, MIN_TEST_SECONDS);
  const bytes = bytesByConnection.reduce((sum, value) => sum + value, 0);
  if (bytes <= 0) throw new Error("Got no data back from the network.");
  return { mbps: (bytes * 8) / elapsedSeconds / 1_000_000, bytes };
}

async function readMeasuredBody(type, response, chunkBytes, onBytes) {
  if (type === "upload") {
    await response.arrayBuffer();
    onBytes(chunkBytes);
    return chunkBytes;
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    const data = await response.arrayBuffer();
    onBytes(data.byteLength);
    return data.byteLength;
  }

  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const byteLength = value?.byteLength || 0;
    if (byteLength <= 0) continue;
    total += byteLength;
    onBytes(byteLength);
  }
  return total;
}

async function resolveFastToken(timeoutMs = FAST_SCRAPE_TIMEOUT_MS) {
  try {
    const homeResponse = await fetchWithTimeout(FAST_HOME_URL, {
      cache: "no-store",
      credentials: "omit"
    }, timeoutMs);
    const homeHtml = await homeResponse.text();
    const scriptMatch = homeHtml.match(/<script[^>]+src\s*=\s*["'](\/app-[^"']+\.js)["']/i)
      || homeHtml.match(/(\/app-[^"'<>]+\.js)/i);
    if (scriptMatch) {
      const scriptResponse = await fetchWithTimeout(new URL(scriptMatch[1], FAST_HOME_URL), {
        cache: "no-store",
        credentials: "omit"
      }, timeoutMs);
      const script = await scriptResponse.text();
      const tokenMatch = script.match(/getTestOcasParams\s*:\s*\{[^}]*?token\s*:\s*["']([^"']+)["']/);
      if (tokenMatch) {
        return tokenMatch[1];
      }
    }
  } catch (err) {
    logBackgroundDiagnostic("fast_scrape_failed", { note: "Falling back to default token" }, err);
  }

  logBackgroundDiagnostic("fast_token_fallback", { token: FAST_FALLBACK_TOKEN });
  return FAST_FALLBACK_TOKEN;
}

async function fetchFastConfig({
  recoveryWindowMs = RECOVERY_WINDOW_MS,
  retryDelayMs = RECOVERY_RETRY_DELAY_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  token
} = {}) {
  const resolvedToken = token || await resolveFastToken(Math.min(FAST_SCRAPE_TIMEOUT_MS, requestTimeoutMs));

  const configUrl = appendQuery(CONFIG_ENDPOINT, {
    https: "true",
    token: resolvedToken,
    urlCount: 5
  });
  const deadline = Date.now() + recoveryWindowMs;
  let attempts = 0;
  while (true) {
    attempts += 1;
    try {
      return await fetchJson(configUrl, requestTimeoutMs);
    } catch (err) {
      if (Date.now() + retryDelayMs >= deadline) {
        logBackgroundDiagnostic("fast_config_failed", {
          note: "Speed test endpoint unreachable",
          attempts
        }, err);
        const wrappedError = new Error("Couldn't reach the speed test — check your connection.");
        const originalTag = getWakeErrorTag(err);
        if (originalTag && Object.keys(originalTag).length > 0) {
          tagWakeError(wrappedError, originalTag);
        }
        throw wrappedError;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

async function fetchJson(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const response = await fetchWithTimeout(url, {
    cache: "no-store",
    credentials: "omit"
  }, timeoutMs);
  return response.json();
}

async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const externalSignal = options.signal;
  const abortFromCaller = () => controller.abort();
  externalSignal?.addEventListener("abort", abortFromCaller, { once: true });
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    if (!response.ok) {
      throw tagWakeError(new Error(`Network failed (${response.status}).`), {
        kind: "http_error",
        status: response.status
      });
    }
    return response;
  } catch (error) {
    if (error?.name === "AbortError" && !timedOut) tagWakeError(error, { kind: "aborted" });
    throw error;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", abortFromCaller);
  }
}

function appendQuery(url, params) {
  const query = new URLSearchParams(params);
  return `${url}${url.includes("?") ? "&" : "?"}${query}`;
}

function rangeUrl(url, bytes) {
  const parsed = new URL(url);
  parsed.pathname = parsed.pathname.replace("/speedtest", `/speedtest/range/0-${bytes}`);
  return parsed.toString();
}

function pruneHistory(value, now) {
  if (!Array.isArray(value)) return [];
  const cutoff = now - RETENTION_MS;
  return value.filter(
    (point) =>
      Array.isArray(point) &&
      point.length === 3 &&
      Number.isFinite(point[0]) &&
      Number.isFinite(point[1]) &&
      Number.isFinite(point[2]) &&
      point[0] >= cutoff &&
      point[0] <= now
  );
}

function roundMbps(value) {
  return Math.round(value * 100) / 100;
}

function normalizeFrequency(value) {
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= MIN_FREQUENCY_MINUTES && minutes <= MAX_FREQUENCY_MINUTES
    ? minutes
    : DEFAULT_FREQUENCY_MINUTES;
}
