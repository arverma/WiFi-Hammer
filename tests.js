const fs = require("fs");
const vm = require("vm");

const source = fs.readFileSync("background.js", "utf8");
if (source.includes('"wake_failed"')) throw new Error("wake_failed typo is still present");
const installationEvents = [];
const context = {
  chrome: {
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener() {} },
      setUninstallURL: async () => {},
      getPlatformInfo: async () => ({ os: "mac" }),
      getBrowserInfo: async () => ({ browser: "Chrome", version: "131.0.6778.86" }),
      getManifest: () => ({ version: "1.0.8" })
    },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {} }
    }
  },
  console,
  setTimeout,
  clearTimeout,
  setImmediate,
  clearImmediate,
  Promise,
  Date,
  Number,
  Math,
  String,
  Array,
  Object,
  URL,
  URLSearchParams,
  AbortController,
  performance,
  WeakMap,
  Map,
  Set,
  Error,
  TypeError,
  DOMException,
  trackEvent: (name, params) => installationEvents.push({ name, params }),
  fetch: null  // Will be set by tests
};
vm.runInNewContext(`${source}\nthis.testPrune = pruneHistory; this.testFrequency = normalizeFrequency; this.testRange = rangeUrl; this.testHistoryKeys = { wake: WAKE_HISTORY_KEY, real: REAL_TEST_HISTORY_KEY }; this.testReadMeasuredBody = readMeasuredBody; this.testCategorizeWakeError = categorizeWakeError; this.testClassify = classifyWakeFailure; this.testBuildWakeFailureParams = buildWakeFailureParams; this.testFetchWithTimeout = fetchWithTimeout; this.testScrub = scrubErrorText; this.testBuildUninstallURL = buildUninstallURL; this.testSyncUninstallURL = syncUninstallURL; this.testHandleInstalled = handleInstalled; this.testProbeNetwork = probeNetwork; this.testFetchFastConfig = fetchFastConfig; this.testTagWakeError = tagWakeError; this.testGetWakeErrorTag = getWakeErrorTag; this.testShouldTriggerWatchdogHammer = shouldTriggerWatchdogHammer; this.testInstallKeys = { date: INSTALL_DATE_KEY, attempts: WAKE_ATTEMPTS_KEY, successes: WAKE_SUCCESSES_KEY };`, context);

context.testHandleInstalled({ reason: "install" });
context.testHandleInstalled({ reason: "update", previousVersion: "1.0.5" });
if (installationEvents.length !== 1 || installationEvents[0].name !== "extension_installed") {
  throw new Error("extension_installed was not limited to fresh installs");
}

const now = 1_000_000_000;
const retained = context.testPrune([
  [now - 31 * 86400000, 1, 1],
  [now - 86400000, 20, 5],
  ["invalid", 2, 2],
  [now + 1, 2, 2]
], now);
if (retained.length !== 1 || retained[0][1] !== 20) throw new Error("TTL pruning failed");
if (context.testFrequency(4) !== 30 || context.testFrequency(361) !== 30 || context.testFrequency(60) !== 60) {
  throw new Error("Frequency normalization failed");
}
const ranged = context.testRange("https://edge.example/speedtest?a=1", 26214400);
if (!ranged.includes("/speedtest/range/0-26214400?a=1")) throw new Error("Range URL construction failed");
if (context.testHistoryKeys.wake !== "wakeHistory" || context.testHistoryKeys.real !== "realTestHistory") {
  throw new Error("History keys are not separated");
}

if (context.testCategorizeWakeError(new Error("A wake-up is already running.")) !== "already_running") {
  throw new Error("Error categorization failed for already_running");
}
if (context.testCategorizeWakeError(new Error("Could not reach the network.")) !== "no_network") {
  throw new Error("Error categorization failed for no_network");
}
if (context.testCategorizeWakeError(new Error("Couldn't reach the speed test — check your connection.")) !== "speedtest_unreachable") {
  throw new Error("Error categorization failed for speedtest_unreachable");
}
if (context.testCategorizeWakeError(new Error("The operation timed out")) !== "timeout") {
  throw new Error("Error categorization failed for timeout");
}
if (context.testCategorizeWakeError(new Error("Could not wake Wi‑Fi this time.")) !== "other") {
  throw new Error("Error categorization failed for other");
}

// --- wake_failure error_type classification ---
(async () => {
  const assertEq = (actual, expected, label) => {
    if (actual !== expected) throw new Error(`wake_failure ${label}: expected ${expected}, got ${actual}`);
  };
  const classify = (e, o) => context.testClassify(e, o).errorType;
  assertEq(classify(new TypeError("Failed to fetch")), "fetch_network_error", "fetch_network_error");
  assertEq(classify(new Error("net::ERR_CERT_AUTHORITY_INVALID")), "dns_or_tls_error", "dns_or_tls_error");
  assertEq(classify(new Error("Got no data back from the network.")), "no_data_received", "no_data_received");
  assertEq(classify(new Error("Could not wake Wi‑Fi this time.")), "other", "other fallback");
  assertEq(classify(new Error("Could not wake Wi‑Fi this time."), { attemptsExhausted: true }), "max_attempts_reached", "max_attempts_reached");
  assertEq(classify(new Error("Couldn't reach the speed test"), { attemptsExhausted: true }), "max_attempts_reached", "max_attempts_reached wins over speedtest_unreachable");

  // http_error + status, via the real fetchWithTimeout
  context.fetch = async () => ({ ok: false, status: 503 });
  const httpErr = await context.testFetchWithTimeout("https://x.example/", {}).catch((e) => e);
  assertEq(httpErr.message, "Network failed (503).", "http message unchanged");
  const httpClass = context.testClassify(httpErr);
  assertEq(httpClass.errorType, "http_error", "http_error");
  assertEq(httpClass.httpStatus, 503, "http_status");

  // our own timeout stays "timeout"; a caller abort becomes "aborted"
  const abortingFetch = (_u, o) => new Promise((_, reject) => {
    o.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  context.fetch = abortingFetch;
  const timeoutErr = await context.testFetchWithTimeout("https://x.example/", {}, 5).catch((e) => e);
  assertEq(classify(timeoutErr), "timeout", "timeout");
  const caller = new AbortController();
  const pending = context.testFetchWithTimeout("https://x.example/", { signal: caller.signal }, 5000).catch((e) => e);
  caller.abort();
  assertEq(classify(await pending), "aborted", "aborted");

  // offline navigator check runs before speedtest_unreachable
  context.navigator = { onLine: false };
  assertEq(classify(new TypeError("Failed to fetch")), "offline", "offline");
  assertEq(classify(new Error("Couldn't reach the speed test")), "offline", "offline beats speedtest_unreachable");
  delete context.navigator;

  // params: always set, all types carry scrubbed name/msg, http_status only for http_error
  const p1 = context.testBuildWakeFailureParams({ trigger: "manual", classified: { errorType: "http_error", httpStatus: 500 }, error: new Error("Network failed (500)."), attemptCount: 3, timeToFailMs: 10 });
  assertEq(p1.http_status, 500, "params http_status");
  assertEq(p1.attempt_count, 3, "params attempt_count");
  assertEq(p1.error_name, "Error", "error_name present for http_error");
  if (!p1.error_msg || !p1.error_msg.includes("Network failed (500)")) throw new Error(`error_msg not set or incorrect: ${p1.error_msg}`);
  const p2 = context.testBuildWakeFailureParams({ trigger: "watchdog", classified: { errorType: "other" }, error: new Error("boom at https://a.b/c?token=zz from 192.168.1.5 via edge.nflxvideo.net"), attemptCount: 1 });
  assertEq(p2.error_name, "Error", "params error_name");
  if (/https?:|192\.168|token|nflxvideo/.test(p2.error_msg)) throw new Error(`error_msg not scrubbed: ${p2.error_msg}`);
  const noErrorParams = context.testBuildWakeFailureParams({ trigger: "manual" });
  assertEq(noErrorParams.error_type, "other", "error_type always set");
  assertEq(noErrorParams.error_name, "none", "error_name defaults to none without error");
  assertEq(noErrorParams.error_msg, "none", "error_msg defaults to none without error");
  const nullErrorParams = context.testBuildWakeFailureParams({ trigger: "auto", error: null });
  assertEq(nullErrorParams.error_name, "none", "error_name defaults to none for null error");
  assertEq(nullErrorParams.error_msg, "none", "error_msg defaults to none for null error");

  // Aggregate error classification: classify by most common underlying cause
  const aggErr1 = new Error("All targets failed");
  aggErr1.errors = [
    new TypeError("Failed to fetch"),
    new TypeError("Failed to fetch"),
    new Error("timeout")
  ];
  assertEq(classify(aggErr1), "fetch_network_error", "aggregate classified by most common underlying");

  // Aggregate error with http errors
  context.fetch = async () => ({ ok: false, status: 500 });
  const httpErr1 = await context.testFetchWithTimeout("https://x.example/", {}).catch((e) => e);
  const httpErr2 = await context.testFetchWithTimeout("https://y.example/", {}).catch((e) => e);
  const aggErr2 = new Error("All speed test targets failed");
  aggErr2.errors = [httpErr1, httpErr2];
  const agg2Class = context.testClassify(aggErr2);
  assertEq(agg2Class.errorType, "http_error", "aggregate with http errors -> http_error");
  assertEq(agg2Class.httpStatus, 500, "aggregate preserves http_status");

  // speedtest_unreachable only when no specific cause matches
  const genericSpeedtestErr = new Error("Couldn't reach the speed test — check your connection.");
  assertEq(classify(genericSpeedtestErr), "speedtest_unreachable", "generic speedtest error -> speedtest_unreachable");
  
  // but specific errors win even if message mentions speed test
  context.fetch = async () => ({ ok: false, status: 503 });
  const taggedHttpErr = await context.testFetchWithTimeout("https://fast.com/", {}).catch((e) => e);
  if (!taggedHttpErr.message.includes("503")) throw new Error("Expected 503 error");
  assertEq(context.testClassify(taggedHttpErr).errorType, "http_error", "tagged http_error beats speedtest message");

  // error_msg sanitization (max 100 chars, strip URLs/IPs)
  const longErr = new Error("x".repeat(200));
  const longParams = context.testBuildWakeFailureParams({ trigger: "manual", classified: { errorType: "other" }, error: longErr });
  if (longParams.error_msg.length > 100) throw new Error(`error_msg not truncated: length ${longParams.error_msg.length}`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

const analytics = require("./analytics.js");
if (analytics.EVENT_PARAMS_DEFAULTS.engagement_time_msec !== 100) {
  throw new Error("Analytics engagement default is not 100ms");
}
if (!analytics.isUrlOrIp("https://fast.com/app.js") || !analytics.isUrlOrIp("http://192.168.1.1/test") || !analytics.isUrlOrIp("10.0.0.1")) {
  throw new Error("isUrlOrIp failed to flag URLs or IPs");
}
if (analytics.isUrlOrIp("manual") || analytics.isUrlOrIp("timeout") || analytics.isUrlOrIp("1.0.5")) {
  throw new Error("isUrlOrIp falsely flagged valid event params");
}
if (JSON.parse(fs.readFileSync("manifest.json", "utf8")).version !== "1.0.11") {
  throw new Error("Manifest version is not 1.0.11");
}
const popupCss = fs.readFileSync("popup.css", "utf8");
if (!popupCss.includes("body.hammering:not(:hover)") || !popupCss.includes("body.hammering:not(:hover) .btn-speed-test[aria-busy=\"true\"] img")) {
  throw new Error("Hammering animation is not gated by popup hover state");
}

const sanitized = analytics.sanitizeParams({
  trigger: "manual",
  leak_url: "https://fast.com/secret",
  leak_ip: "192.168.0.1",
  duration_ms: 1250,
  active: true,
  null_val: null
});
if (sanitized.trigger !== "manual" || sanitized.leak_url || sanitized.leak_ip || sanitized.duration_ms !== 1250 || sanitized.active !== "true" || sanitized.null_val !== undefined) {
  throw new Error("sanitizeParams failed to strip URLs/IPs or properly sanitize values");
}

const testUninstallUrl = context.testBuildUninstallURL({
  baseUrl: "https://forms.gle/eXVFdDdEfMxhKnqp6",
  version: "1.0.8",
  os: "mac",
  daysInstalled: 3,
  attempts: 15,
  successes: 12
});
const mappedUninstallUrl = new URL(context.testBuildUninstallURL({
  baseUrl: "https://docs.google.com/forms/d/e/X/viewform",
  version: "1.0.8",
  os: "win",
  daysInstalled: 3,
  attempts: 15,
  successes: 12,
  paramMap: { version: "entry.111", os: "entry.222", days: "entry.333", attempts: "entry.444", successes: "entry.555" }
}));
const mq = mappedUninstallUrl.searchParams;
if (mq.get("entry.111") !== "1.0.8" || mq.get("entry.222") !== "win" || mq.get("entry.333") !== "3"
  || mq.get("entry.444") !== "15" || mq.get("entry.555") !== "12") {
  throw new Error("Uninstall URL did not use the form entry param map");
}
for (const k of ["v", "os", "days", "attempts", "successes"]) {
  if (mq.has(k)) throw new Error(`Mapped uninstall URL still has plain key ${k}`);
}
if (mq.get("usp") !== "pp_url") throw new Error("Uninstall URL missing usp=pp_url");
// partial map: missing entries fall back to the plain keys
const partialQ = new URL(context.testBuildUninstallURL({
  baseUrl: "https://docs.google.com/forms/d/e/X/viewform?usp=send_form",
  version: "1.0.8", os: "win", daysInstalled: 3, attempts: 15, successes: 12,
  paramMap: { days: "entry.333" }
})).searchParams;
if (partialQ.get("entry.333") !== "3" || partialQ.get("attempts") !== "15" || partialQ.get("successes") !== "12"
  || partialQ.get("v") !== "1.0.8" || partialQ.get("os") !== "win" || partialQ.get("usp") !== "pp_url") {
  throw new Error("Partial param map did not fall back to plain keys");
}
// trimming removes the mapped keys, oldest-priority first, and stays within the limit
const mappedLongBase = "https://docs.google.com/forms/d/e/X/viewform?pad=" + "a".repeat(960);
const trimmedUrl = context.testBuildUninstallURL({
  baseUrl: mappedLongBase, version: "1.0.8", os: "win", daysInstalled: 3, attempts: 15, successes: 12,
  paramMap: { version: "entry.111", os: "entry.222", days: "entry.333", attempts: "entry.444", successes: "entry.555" }
});
if (trimmedUrl.length > 1023) throw new Error("Trimmed uninstall URL exceeds the limit");
if (/entry\.(444|555)/.test(trimmedUrl)) throw new Error("Trimming did not drop the mapped attempts/successes keys");
const manifestJson = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
if (JSON.stringify(manifestJson.host_permissions) !== JSON.stringify(["https://*.fast.com/*", "https://*.nflxvideo.net/*"])
  || JSON.stringify(manifestJson.permissions) !== JSON.stringify(["alarms", "storage"])) {
  throw new Error("Manifest permissions changed unexpectedly");
}
const parsedUninstallUrl = new URL(testUninstallUrl);
if (parsedUninstallUrl.searchParams.get("v") !== "1.0.8") throw new Error("Uninstall URL version param mismatch");
if (parsedUninstallUrl.searchParams.get("os") !== "mac") throw new Error("Uninstall URL os param mismatch");
if (parsedUninstallUrl.searchParams.get("days") !== "3") throw new Error("Uninstall URL days param mismatch");
if (parsedUninstallUrl.searchParams.get("attempts") !== "15") throw new Error("Uninstall URL attempts param mismatch");
if (parsedUninstallUrl.searchParams.get("successes") !== "12") throw new Error("Uninstall URL successes param mismatch");
if (testUninstallUrl.length > 1023) throw new Error("Uninstall URL exceeds 1023 characters");

if (context.testBuildUninstallURL({ baseUrl: "" }) !== "") throw new Error("Expected empty string for empty URL");
if (context.testBuildUninstallURL({ baseUrl: "invalid://url" }) !== "") throw new Error("Expected empty string for non-http/https URL");

const longBase = "https://example.com/feedback?" + "a".repeat(1015);
const clampedUrl = context.testBuildUninstallURL({
  baseUrl: longBase,
  version: "1.0.5",
  os: "mac",
  daysInstalled: 5,
  attempts: 10,
  successes: 10
});
if (clampedUrl.length > 1023) throw new Error("Failed to clamp long URL under 1024 characters");

const popup = require("./popup.js");
const DAY_MS = 86_400_000;
(async () => {
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls < 3) throw new Error("Could not establish connection. Receiving end does not exist."); return { ok: true }; };
  const res = await popup.sendMessageWithRetry(flaky, {}, [1, 1, 1]);
  if (!res.ok || calls !== 3) throw new Error("sendMessageWithRetry did not retry a sleeping service worker");
  let other = 0;
  try { await popup.sendMessageWithRetry(async () => { other += 1; throw new Error("boom"); }, {}, [1, 1]); } catch {}
  if (other !== 1) throw new Error("sendMessageWithRetry retried a non-connection error");
})().catch((e) => { console.error(e); process.exitCode = 1; });
const testNow = 1_000_000_000_000;

if (popup.shouldShowRatingPrompt({ successes: 0, dismissedForever: false, lastPromptedAt: null, now: testNow })) {
  throw new Error("Rating prompt showed with 0 successes");
}
if (popup.shouldShowRatingPrompt({ successes: 2, dismissedForever: false, lastPromptedAt: null, now: testNow })) {
  throw new Error("Rating prompt showed with 2 successes");
}
if (!popup.shouldShowRatingPrompt({ successes: 3, dismissedForever: false, lastPromptedAt: null, now: testNow })) {
  throw new Error("Rating prompt failed to show with 3 successes");
}
if (!popup.shouldShowRatingPrompt({ successes: 10, dismissedForever: false, lastPromptedAt: null, now: testNow })) {
  throw new Error("Rating prompt failed to show with 10 successes");
}
if (popup.shouldShowRatingPrompt({ successes: 5, dismissedForever: true, lastPromptedAt: null, now: testNow })) {
  throw new Error("Rating prompt showed when dismissed forever");
}
if (popup.shouldShowRatingPrompt({ successes: 5, dismissedForever: false, lastPromptedAt: testNow - 13 * DAY_MS, now: testNow })) {
  throw new Error("Rating prompt showed within 14 days of last prompt");
}
if (!popup.shouldShowRatingPrompt({ successes: 5, dismissedForever: false, lastPromptedAt: testNow - 14 * DAY_MS, now: testNow })) {
  throw new Error("Rating prompt failed to re-show after 14 days");
}
if (popup.CWS_REVIEWS_URL !== "https://chromewebstore.google.com/detail/wifi-hammer/dbphaafiokokiaocpcnfakompafjoddj/reviews") {
  throw new Error("Rating URL mismatch");
}

async function assertDownloadCountsBytesBeforeBodyFinishes() {
  let arrayBufferCalled = false;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const response = {
    body: {
      getReader() {
        return {
          async read() {
            reads += 1;
            if (reads === 1) return { done: false, value: new Uint8Array(250_000) };
            await gate;
            return { done: true };
          }
        };
      }
    },
    arrayBuffer() {
      arrayBufferCalled = true;
      return Promise.resolve(new ArrayBuffer(26_214_400));
    }
  };
  let reported = 0;
  const pending = context.testReadMeasuredBody("download", response, 26_214_400, (byteLength) => {
    reported += byteLength;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (arrayBufferCalled) throw new Error("Download progress waited to buffer the whole response");
  if (reported !== 250_000) throw new Error(`Download bytes were not counted as they arrived (got ${reported})`);
  release();
  const total = await pending;
  if (total !== 250_000) throw new Error(`Download byte total mismatch (got ${total})`);
}

async function assertAnalyticsStorageAndSend() {
  const store = {};
  const mockContext = {
    chrome: {
      storage: {
        local: {
          get: async (key) => ({ [key]: store[key] }),
          set: async (items) => Object.assign(store, items)
        },
        session: {
          get: async (key) => ({ [key]: store[key] }),
          set: async (items) => Object.assign(store, items)
        }
      },
      runtime: {
        getPlatformInfo: async () => ({ os: "mac" }),
        getBrowserInfo: async () => ({ browser: "Chrome", version: "131.0.6778.86" }),
        getManifest: () => ({ version: "1.0.8" })
      }
    },
    crypto: {
      randomUUID: () => "test-uuid-1234"
    },
    navigator: { onLine: true },
    fetch: async () => ({ ok: true, status: 204 }),
    ANALYTICS_CONFIG: {
      MEASUREMENT_ID: "G-TEST12345",
      API_SECRET: "test-secret"
    }
  };
  mockContext.self = mockContext;
  mockContext.globalThis = mockContext;

  const analyticsSource = fs.readFileSync("analytics.js", "utf8");
  vm.runInNewContext(analyticsSource, mockContext);

  const clientId1 = await mockContext.WiFiHammerAnalytics.getClientId();
  if (clientId1 !== "test-uuid-1234") throw new Error("Client ID generation failed");
  if (store.ga_client_id !== "test-uuid-1234") throw new Error("Client ID was not stored in chrome.storage.local");

  const clientId2 = await mockContext.WiFiHammerAnalytics.getClientId();
  if (clientId2 !== "test-uuid-1234") throw new Error("Client ID was not cached/reused");

  const os = await mockContext.WiFiHammerAnalytics.getPlatformOS();
  if (os !== "mac") throw new Error("getPlatformOS failed");
  const chromeVersion = await mockContext.WiFiHammerAnalytics.getChromeVersion();
  if (chromeVersion !== "131.0.6778.86") throw new Error("getChromeVersion failed");

  mockContext.navigator.onLine = false;
  let fetchCalled = false;
  mockContext.fetch = async () => { fetchCalled = true; };
  const offlineResult = await mockContext.WiFiHammerAnalytics.trackEvent("test_event");
  if (offlineResult !== false || fetchCalled) throw new Error("trackEvent failed to silently no-op when offline");

  mockContext.navigator.onLine = true;
  mockContext.ANALYTICS_CONFIG.API_SECRET = "";
  const noSecretResult = await mockContext.WiFiHammerAnalytics.trackEvent("test_event");
  if (noSecretResult !== false || fetchCalled) throw new Error("trackEvent failed to silently no-op with blank API_SECRET");

  mockContext.ANALYTICS_CONFIG.API_SECRET = "valid_secret";
  let capturedPayload = null;
  let capturedUrl = null;
  let capturedOptions = null;
  mockContext.fetch = async (url, opts) => {
    capturedUrl = url;
    capturedOptions = opts;
    capturedPayload = JSON.parse(opts.body);
    return { ok: true, status: 204 };
  };
  const successResult = await mockContext.WiFiHammerAnalytics.trackEvent("hammer_clicked", {
    trigger: "manual",
    forbidden_url: "https://fast.com/leak"
  });
  if (!successResult) throw new Error("trackEvent failed to send when credentials are valid");
  if (!capturedUrl.includes("measurement_id=G-TEST12345") || !capturedUrl.includes("api_secret=valid_secret")) {
    throw new Error("URL query parameters missing measurement_id or api_secret");
  }
  if (capturedOptions.mode !== "no-cors") throw new Error("Analytics fetch mode changed from no-cors");
  if (!capturedPayload || capturedPayload.client_id !== "test-uuid-1234") {
    throw new Error("Payload missing client_id");
  }
  const event = capturedPayload.events[0];
  if (event.name !== "hammer_clicked") throw new Error("Event name mismatch");
  if (event.params.os !== "mac") throw new Error("OS was not attached to event params");
  if (event.params.chrome_version !== "131.0.6778.86") throw new Error("Chrome version was not attached to event params");
  if (!Number.isFinite(event.params.session_id)) throw new Error("Session ID was not attached to event params");
  if (event.params.engagement_time_msec !== 100) throw new Error("Default engagement time was not attached to event params");
  if (event.params.trigger !== "manual") throw new Error("Event param trigger mismatch");
  if (event.params.forbidden_url !== undefined) throw new Error("Forbidden URL was not stripped from event params");
  if (!store.ga_session || store.ga_session.id !== event.params.session_id) {
    throw new Error("Session ID was not stored in chrome.storage.session");
  }

  if (mockContext.fetch === undefined || !capturedPayload) throw new Error("Analytics request was not captured");

  // app_version on every event and not overridable by callers
  if (event.params.app_version !== "1.0.8") throw new Error("app_version missing from event params");
  await mockContext.WiFiHammerAnalytics.trackEvent("hammer_clicked", { app_version: "spoofed" });
  if (capturedPayload.events[0].params.app_version !== "1.0.8") throw new Error("app_version was overridable");

  // --- offline queue ---
  await new Promise((resolve) => setTimeout(resolve, 20)); // let fire-and-forget flushes settle
  const A = mockContext.WiFiHammerAnalytics;
  const sends = [];
  mockContext.fetch = async (_u, opts) => { sends.push(JSON.parse(opts.body)); return { ok: true }; };
  store.ga_event_queue = [];

  // offline + opted in: queued, nothing sent; not opted in: dropped
  mockContext.navigator.onLine = false;
  await A.trackEvent("wake_failure", { error_type: "offline" }, { queueIfOffline: true });
  await A.trackEvent("popup_opened");
  if (sends.length !== 0) throw new Error("Event was sent while offline");
  if (store.ga_event_queue.length !== 1 || store.ga_event_queue[0].name !== "wake_failure") {
    throw new Error("Only the opted-in event should be queued while offline");
  }
  if (store.ga_event_queue[0].params.app_version !== "1.0.8") throw new Error("Queued event lost app_version");

  // online but GA unreachable (Wi-Fi up, internet down): queued
  mockContext.navigator.onLine = true;
  mockContext.fetch = async () => { throw new TypeError("Failed to fetch"); };
  await A.trackEvent("wake_failure", { error_type: "http_error" }, { queueIfOffline: true });
  if (store.ga_event_queue.length !== 2) throw new Error("Event was not queued after a GA network failure");
  if ((await A.flushEventQueue()) !== 0 || store.ga_event_queue.length !== 2) {
    throw new Error("Failed flush must keep queued events");
  }

  // back online: flush oldest-first with backdated timestamps, queue cleared
  mockContext.fetch = async (_u, opts) => { sends.push(JSON.parse(opts.body)); return { ok: true }; };
  await new Promise((resolve) => setTimeout(resolve, 20));
  const flushed = await A.flushEventQueue();
  if (flushed !== 2) throw new Error(`Flush did not send both queued events (sent ${flushed}, queue ${JSON.stringify(store.ga_event_queue).slice(0,200)})`);
  if (store.ga_event_queue.length !== 0) throw new Error("Queue not cleared after flush");
  if (sends[0].events[0].params.error_type !== "offline" || sends[1].events[0].params.error_type !== "http_error") {
    throw new Error("Queued events were not flushed oldest-first");
  }
  if (!Number.isFinite(sends[0].timestamp_micros)) throw new Error("Queued event missing timestamp_micros");

  // cap and expiry
  store.ga_event_queue = [];
  mockContext.navigator.onLine = false;
  for (let i = 0; i < 25; i++) await A.trackEvent("wake_failure", { attempt_count: i }, { queueIfOffline: true });
  if (store.ga_event_queue.length !== 20 || store.ga_event_queue[0].params.attempt_count !== 5) {
    throw new Error("Queue cap of 20 (drop oldest) not enforced");
  }
  mockContext.navigator.onLine = true;
  store.ga_event_queue = [{ id: "old", name: "wake_failure", params: {}, ts: Date.now() - 49 * 60 * 60 * 1000 }];
  sends.length = 0;
  await A.flushEventQueue();
  if (sends.length !== 0) throw new Error("Expired queued event was sent");
}

async function assertWatchdogProbe() {
  let cancelled = false;
  context.fetch = async (url, options) => {
    if (url !== "https://fast.com/favicon.ico" || options.cache !== "no-store" || options.credentials !== "omit") {
      throw new Error("Watchdog probe request was not configured correctly");
    }
    return {
      ok: true,
      url,
      body: { cancel: async () => { cancelled = true; } }
    };
  };
  const probe = await context.testProbeNetwork();
  if (!probe.healthy || !Number.isFinite(probe.rttMs) || !cancelled) {
    throw new Error("Watchdog probe did not measure a successful response");
  }
  if (context.testShouldTriggerWatchdogHammer({ healthy: false, consecutiveFailures: 1 })) {
    throw new Error("Watchdog hammered after one failed probe");
  }
  if (!context.testShouldTriggerWatchdogHammer({ healthy: false, consecutiveFailures: 2 })) {
    throw new Error("Watchdog did not hammer after two failed probes");
  }
}

async function assertUninstallURLSync() {
  const store = {};
  let setUninstallURLCalledWith = null;
  const mockContext = {
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            if (Array.isArray(keys)) {
              const res = {};
              for (const k of keys) res[k] = store[k];
              return res;
            }
            return { [keys]: store[keys] };
          },
          set: async (items) => Object.assign(store, items)
        }
      },
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener() {} },
        setUninstallURL: async (u) => { setUninstallURLCalledWith = u; },
        getPlatformInfo: async () => ({ os: "mac" }),
        getManifest: () => ({ version: "1.0.8" })
      },
      alarms: { create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } }
    },
    ANALYTICS_CONFIG: {
      UNINSTALL_URL: "https://forms.gle/test-feedback"
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    AbortController,
    performance,
    Date
  };
  mockContext.self = mockContext;
  mockContext.globalThis = mockContext;

  const bgSource = fs.readFileSync("background.js", "utf8");
  vm.runInNewContext(`${bgSource}\nthis.testSync = syncUninstallURL; this.testIncrement = incrementWakeCounter;`, mockContext);

  await mockContext.testSync();
  if (typeof store.installedAt !== "number") throw new Error("installedAt was not set on sync");
  if (!setUninstallURLCalledWith || !setUninstallURLCalledWith.includes("https://forms.gle/test-feedback")) {
    throw new Error("setUninstallURL was not called with the configured URL");
  }
  const u1 = new URL(setUninstallURLCalledWith);
  if (u1.searchParams.get("v") !== "1.0.8") throw new Error("Version mismatch in setUninstallURL");
  if (u1.searchParams.get("attempts") !== "0") throw new Error("Initial attempts should be 0");
  if (u1.searchParams.get("successes") !== "0") throw new Error("Initial successes should be 0");

  await mockContext.testIncrement("totalWakeAttempts");
  await mockContext.testIncrement("totalWakeSuccesses");
  await mockContext.testSync();
  const u2 = new URL(setUninstallURLCalledWith);
  if (u2.searchParams.get("attempts") !== "1") throw new Error("Attempts counter not updated in setUninstallURL");
  if (u2.searchParams.get("successes") !== "1") throw new Error("Successes counter not updated in setUninstallURL");
}

const diagnostics = require("./diagnostics.js");

async function assertDiagnosticsLogger() {
  const store = {};
  global.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: store[key] }),
        set: async (items) => Object.assign(store, items)
      }
    }
  };

  await diagnostics.clearDiagnostics();
  if (store.diagnosticsLog && store.diagnosticsLog.length !== 0) {
    throw new Error("clearDiagnostics failed to empty store");
  }

  for (let i = 1; i <= 55; i++) {
    await diagnostics.logDiagnostic("test_source", `event_${i}`, { count: i });
  }

  const logs = await diagnostics.getDiagnostics();
  if (logs.length !== 50) {
    throw new Error(`Expected exactly 50 capped logs, got ${logs.length}`);
  }
  if (logs[0].event !== "event_6") {
    throw new Error(`Expected oldest event to be event_6, got ${logs[0].event}`);
  }
  if (logs[logs.length - 1].event !== "event_55") {
    throw new Error(`Expected newest event to be event_55, got ${logs[logs.length - 1].event}`);
  }

  const report = diagnostics.formatDiagnosticsReport(logs, { os: "win", arch: "x86-64", devicePixelRatio: 1.5, onLine: true });
  if (!report.includes("=== WiFi Hammer Diagnostic Report ===") || !report.includes("OS: win") || !report.includes("150%")) {
    throw new Error("Diagnostic report formatting failed");
  }

  delete global.chrome;
}

Promise.all([
  assertDownloadCountsBytesBeforeBodyFinishes(),
  assertAnalyticsStorageAndSend(),
  assertWatchdogProbe(),
  assertUninstallURLSync(),
  assertDiagnosticsLogger()
])
  .then(() => console.log("All tests passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

// Regression: connection drops while the router wakes, then returns. fetchFastConfig
// must ride it out instead of failing on the first unreachable attempt.
// Create a separate VM context with fake timers to avoid real delays.
(async () => {
  const fakeTimeState = { value: Date.now(), retryDelaysOnly: false };
  
  const fakeTimerContext = {
    ...context,
    setTimeout: (fn, ms) => {
      // Only advance time for small delays (retry delays), not for REQUEST_TIMEOUT_MS
      if (ms < 1000) {
        fakeTimeState.value += ms;
      }
      // Use setImmediate to make it async but immediate
      return setImmediate(fn);
    },
    clearTimeout: clearImmediate,
    Date: {
      ...Date,
      now: () => fakeTimeState.value
    }
  };
  
  // Load background.js with fake timers
  vm.runInNewContext(`${source}\nthis.testFetchFastConfig = fetchFastConfig;`, fakeTimerContext);
  
  let configCalls = 0;
  fakeTimerContext.fetch = async (url) => {
    const u = String(url);
    if (!u.includes("api.fast.com")) throw new Error("offline");
    configCalls += 1;
    if (configCalls < 4) throw new Error("offline");
    return { ok: true, json: async () => ({ targets: [{ url: "https://x/speedtest" }] }) };
  };
  const config = await fakeTimerContext.testFetchFastConfig({ recoveryWindowMs: 5000, retryDelayMs: 1 });
  if (configCalls !== 4 || config.targets.length !== 1) throw new Error("fetchFastConfig did not retry until recovery");

  // Test failure after window
  fakeTimeState.value = Date.now();
  fakeTimerContext.fetch = async () => { throw new Error("offline"); };
  let failed = false;
  try { await fakeTimerContext.testFetchFastConfig({ recoveryWindowMs: 20, retryDelayMs: 5 }); } catch (e) {
    failed = /speed test/.test(e.message);
  }
  if (!failed) throw new Error("fetchFastConfig should fail after the recovery window");
  
  console.log("recovery-retry tests passed");
})().catch((e) => { console.error(e); process.exit(1); });

// Test fetchFastConfig with NO options (defaults) to verify RECOVERY_WINDOW_MS/RECOVERY_RETRY_DELAY_MS resolve
(async () => {
  const fakeTimeState = { value: Date.now() };
  
  const fakeTimerContext = {
    ...context,
    setTimeout: (fn, ms) => {
      if (ms < 1000) {
        fakeTimeState.value += ms;
      }
      return setImmediate(fn);
    },
    clearTimeout: clearImmediate,
    Date: {
      ...Date,
      now: () => fakeTimeState.value
    }
  };
  
  vm.runInNewContext(`${source}\nthis.testFetchFastConfig = fetchFastConfig;`, fakeTimerContext);
  
  let configCalls = 0;
  fakeTimerContext.fetch = async (url) => {
    const u = String(url);
    if (!u.includes("api.fast.com")) throw new Error("offline");
    configCalls += 1;
    if (configCalls < 4) throw new Error("offline");
    return { ok: true, json: async () => ({ targets: [{ url: "https://x/speedtest" }] }) };
  };
  
  // Call with NO options - should use RECOVERY_WINDOW_MS and RECOVERY_RETRY_DELAY_MS defaults
  const config = await fakeTimerContext.testFetchFastConfig();
  if (configCalls !== 4 || config.targets.length !== 1) {
    throw new Error(`fetchFastConfig defaults test failed: configCalls=${configCalls}`);
  }
  
  console.log("recovery defaults test passed");
})().catch((e) => { console.error(e); process.exit(1); });

// Verify: error wrapped after retry window preserves underlying http error classification
// This test simulates what happens in fetchFastConfig when retries are exhausted
(async function testRetryWindowErrorClassification() {
  // Use fetchWithTimeout to create a real http_error with proper tags
  context.fetch = async () => ({ ok: false, status: 503 });
  const mockHttpError = await context.testFetchWithTimeout("https://api.fast.com/test", {}).catch(e => e);
  
  // Verify the original error is tagged correctly
  const origClass = context.testClassify(mockHttpError);
  if (origClass.errorType !== "http_error" || origClass.httpStatus !== 503) {
    throw new Error(`Original error not tagged correctly: ${origClass.errorType}/${origClass.httpStatus}`);
  }
  
  // Now simulate the wrapping that happens in fetchFastConfig's retry loop
  const wrappedError = new Error("Couldn't reach the speed test — check your connection.");
  const originalTag = context.testGetWakeErrorTag(mockHttpError);
  if (originalTag && Object.keys(originalTag).length > 0) {
    context.testTagWakeError(wrappedError, originalTag);
  }
  
  // Classification should detect http_error, not speedtest_unreachable
  const classification = context.testClassify(wrappedError);
  if (classification.errorType === "speedtest_unreachable") {
    throw new Error("Post-retry http error should not be classified as speedtest_unreachable");
  }
  if (classification.errorType !== "http_error" || classification.httpStatus !== 503) {
    throw new Error(`Expected http_error/503, got ${classification.errorType}/${classification.httpStatus}`);
  }
  
  console.log("recovery error classification test passed");
})().catch(e => { console.error(e); process.exit(1); });

// --- Cloudflare fallback, watchdog probe fallback, and privacy scrubbing tests ---
(async function testCloudflareFallbackSuite() {
  const hostOf = (url) => new URL(url).hostname;
  const createBgSandbox = (fakeTimeState) => {
    const events = [];
    const logs = [];
    const store = {};
    const immediates = new Set();
    const sandbox = {
      chrome: {
        runtime: {
          onInstalled: { addListener() {} },
          onStartup: { addListener() {} },
          onMessage: { addListener() {} },
          sendMessage: async () => {},
          setUninstallURL: async () => {},
          getPlatformInfo: async () => ({ os: "mac" }),
          getBrowserInfo: async () => ({ browser: "Chrome", version: "131.0.6778.86" }),
          getManifest: () => ({ version: "1.0.11" })
        },
        alarms: { create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
        storage: {
          local: {
            get: async (keys) => {
              if (Array.isArray(keys)) {
                const res = {};
                for (const k of keys) res[k] = store[k];
                return res;
              }
              return { [keys]: store[keys] };
            },
            set: async (items) => Object.assign(store, items)
          },
          session: { get: async () => ({}), set: async () => {} }
        }
      },
      console,
      setTimeout: fakeTimeState
        ? (fn, ms) => {
            if (ms === 50 || ms === 3000) {
              fakeTimeState.value += ms;
              const id = setImmediate(() => {
                immediates.delete(id);
                fn();
              });
              immediates.add(id);
              return id;
            }
            return setTimeout(fn, ms);
          }
        : setTimeout,
      clearTimeout: fakeTimeState
        ? (id) => {
            if (immediates.has(id)) {
              immediates.delete(id);
              clearImmediate(id);
            } else {
              clearTimeout(id);
            }
          }
        : clearTimeout,
      setImmediate,
      clearImmediate,
      Promise,
      Date: fakeTimeState ? { ...Date, now: () => fakeTimeState.value } : Date,
      Number,
      Math,
      String,
      Array,
      Object,
      Uint8Array,
      ArrayBuffer,
      URL,
      URLSearchParams,
      AbortController,
      performance,
      WeakMap,
      Map,
      Set,
      Error,
      TypeError,
      DOMException,
      trackEvent: (name, params, opts) => events.push({ name, params, opts }),
      logDiagnostic: (source, event, details, error) => logs.push({ source, event, details, error }),
      fetch: null
    };
    vm.runInNewContext(
      `${source}
      this.testMeasureConnection = measureConnection;
      this.testRunSpeedNudge = runSpeedNudge;
      this.testProbeNetwork = probeNetwork;
      this.testRunWatchdogCycle = runWatchdogCycle;
      this.testScrub = scrubErrorText;
      this.testBuildWakeFailureParams = buildWakeFailureParams;
      this.testClassify = classifyWakeFailure;
      this.testExtractValidFastTargets = extractValidFastTargets;`,
      sandbox
    );
    return { sandbox, events, logs, store };
  };

  // 1. Primary path: Fast.com healthy -> Cloudflare never called
  {
    const { sandbox } = createBgSandbox();
    const calledUrls = [];
    sandbox.fetch = async (url, opts = {}) => {
      const u = String(url);
      calledUrls.push(u);
      if (u === "https://fast.com/") return { ok: true, text: async () => '<script src="/app-1.js"></script>' };
      if (u === "https://fast.com/app-1.js") return { ok: true, text: async () => 'getTestOcasParams: { token: "tok123" }' };
      if (u.startsWith("https://api.fast.com/")) {
        return { ok: true, json: async () => ({ targets: [{ url: "https://edge.nflxvideo.net/speedtest?c=1", name: "fast-edge" }] }) };
      }
      if (hostOf(u) === "edge.nflxvideo.net") {
        const size = opts.method === "GET" ? 128_000 : 0;
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(size) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const res = await sandbox.testMeasureConnection({ fullTest: false, recoveryWindowMs: 0 });
    if (res.provider !== "primary") throw new Error(`Expected primary provider, got ${res.provider}`);
    if (calledUrls.some((u) => hostOf(u) === "speed.cloudflare.com")) throw new Error("Cloudflare should not be called when Fast.com succeeds");
  }

  // 2. Fallback on Fast.com API HTTP error (403)
  {
    const { sandbox, logs } = createBgSandbox();
    let cfUploadContentType = null;
    sandbox.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (["fast.com", "api.fast.com"].includes(hostOf(u))) return { ok: false, status: 403 };
      if (u.startsWith("https://speed.cloudflare.com/__down")) {
        const bytes = Number(new URL(u).searchParams.get("bytes") || 0);
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(bytes) };
      }
      if (u === "https://speed.cloudflare.com/__up") {
        cfUploadContentType = opts.headers?.["Content-Type"] || null;
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const res = await sandbox.testMeasureConnection({ fullTest: false, recoveryWindowMs: 0 });
    if (res.provider !== "fallback") throw new Error(`Expected fallback provider, got ${res.provider}`);
    if (/cloudflare/i.test(JSON.stringify([res, logs]))) throw new Error("Fallback provider name leaked into the result or diagnostics");
    if (!Number.isFinite(res.downloadMbps) || !Number.isFinite(res.uploadMbps) || res.downloadBytes !== 128_000 || res.uploadBytes !== 64_000) {
      throw new Error(`Unexpected Cloudflare probe measurement: ${JSON.stringify(res)}`);
    }
    if (cfUploadContentType !== "text/plain") {
      throw new Error(`Expected CORS-safelisted text/plain Content-Type on Cloudflare upload, got ${cfUploadContentType}`);
    }
    if (!logs.some((l) => l.event === "fallback_triggered" && l.details?.reason === "primary_config_failed")) {
      throw new Error("Expected fallback_triggered diagnostic log for primary_config_failed");
    }
  }

  // 3. Fallback on unexpected Fast.com response (empty/invalid targets or non-JSON)
  {
    const { sandbox, logs } = createBgSandbox();
    sandbox.fetch = async (url) => {
      const u = String(url);
      if (u === "https://fast.com/") return { ok: true, text: async () => "" };
      if (u.startsWith("https://api.fast.com/")) {
        return { ok: true, json: async () => ({ targets: [{ url: "not-a-valid-url" }] }) };
      }
      if (u.startsWith("https://speed.cloudflare.com/__down")) {
        const bytes = Number(new URL(u).searchParams.get("bytes") || 0);
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(bytes) };
      }
      if (u === "https://speed.cloudflare.com/__up") {
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const res = await sandbox.testMeasureConnection({ fullTest: false, recoveryWindowMs: 0 });
    if (res.provider !== "fallback") throw new Error("Expected fallback on invalid Fast.com targets");
    if (!logs.some((l) => l.event === "fallback_triggered" && l.details?.reason === "primary_invalid_targets")) {
      throw new Error("Expected fallback_triggered diagnostic log for primary_invalid_targets");
    }
  }

  // 4. Fallback on Fast.com edge endpoint failures (all 3 targets fail)
  {
    const { sandbox, logs } = createBgSandbox();
    let edgeCalls = 0;
    sandbox.fetch = async (url) => {
      const u = String(url);
      if (u === "https://fast.com/") return { ok: true, text: async () => "" };
      if (u.startsWith("https://api.fast.com/")) {
        return {
          ok: true,
          json: async () => ({
            targets: [
              { url: "https://e1.nflxvideo.net/speedtest" },
              { url: "https://e2.nflxvideo.net/speedtest" },
              { url: "https://e3.nflxvideo.net/speedtest" }
            ]
          })
        };
      }
      if (hostOf(u).endsWith(".nflxvideo.net")) {
        edgeCalls += 1;
        return { ok: false, status: 503 };
      }
      if (u.startsWith("https://speed.cloudflare.com/__down")) {
        const bytes = Number(new URL(u).searchParams.get("bytes") || 0);
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(bytes) };
      }
      if (u === "https://speed.cloudflare.com/__up") {
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const res = await sandbox.testMeasureConnection({ fullTest: false, recoveryWindowMs: 0 });
    if (edgeCalls !== 3) throw new Error(`Expected 3 Fast.com target attempts before fallback, got ${edgeCalls}`);
    if (res.provider !== "fallback") throw new Error("Expected Cloudflare fallback after all Fast.com targets failed");
    if (!logs.some((l) => l.event === "fallback_triggered" && l.details?.reason === "primary_targets_failed")) {
      throw new Error("Expected fallback_triggered diagnostic log for primary_targets_failed");
    }
  }

  // 5. Router wake-up: both fail initially, Fast.com recovers on attempt 3 -> Fast.com stays primary
  {
    const fakeTime = { value: Date.now() };
    const { sandbox } = createBgSandbox(fakeTime);
    let fastApiCalls = 0;
    sandbox.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u === "https://fast.com/") throw new TypeError("Failed to fetch");
      if (u.startsWith("https://api.fast.com/")) {
        fastApiCalls += 1;
        if (fastApiCalls < 3) throw new TypeError("Failed to fetch");
        return { ok: true, json: async () => ({ targets: [{ url: "https://edge.nflxvideo.net/speedtest" }] }) };
      }
      if (hostOf(u) === "edge.nflxvideo.net") {
        const size = opts.method === "GET" ? 128_000 : 0;
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(size) };
      }
      if (hostOf(u) === "speed.cloudflare.com") throw new TypeError("Failed to fetch");
      throw new Error(`Unexpected URL: ${u}`);
    };
    const res = await sandbox.testMeasureConnection({ fullTest: false, recoveryWindowMs: 5000, retryDelayMs: 50 });
    if (fastApiCalls !== 3 || res.provider !== "primary") {
      throw new Error(`Expected Fast.com recovery on attempt 3 as primary, got calls=${fastApiCalls}, provider=${res.provider}`);
    }
  }

  // 6. Both Fast.com and Cloudflare stay down -> bounded recovery window, clean wake_failure telemetry
  {
    const fakeTime = { value: Date.now() };
    const { sandbox, events } = createBgSandbox(fakeTime);
    sandbox.fetch = async () => { throw new TypeError("Failed to fetch"); };
    let caught = null;
    try {
      await sandbox.testRunSpeedNudge({ fullTest: false, trigger: "auto" });
    } catch (e) {
      caught = e;
    }
    if (!caught) throw new Error("Expected runSpeedNudge to fail when both providers are unreachable");
    if (/fast\.com|cloudflare/i.test(caught.message)) {
      throw new Error(`User-facing error must not expose provider branding: ${caught.message}`);
    }
    const failEvent = events.find((e) => e.name === "wake_failure");
    if (!failEvent || failEvent.params.error_type !== "fetch_network_error" || failEvent.params.fallback_used !== true) {
      throw new Error(`Unexpected wake_failure event: ${JSON.stringify(failEvent)}`);
    }
  }

  // 7. Captive portal redirect on Cloudflare latency check stops immediately with captive_portal
  {
    const fakeTime = { value: Date.now() };
    const { sandbox } = createBgSandbox(fakeTime);
    let cfCalls = 0;
    sandbox.fetch = async (url) => {
      const u = String(url);
      if (["fast.com", "api.fast.com"].includes(hostOf(u))) throw new TypeError("Failed to fetch");
      if (hostOf(u) === "speed.cloudflare.com") {
        cfCalls += 1;
        return { ok: true, url: "https://portal.hotel.local/login", arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const err = await sandbox.testMeasureConnection({ fullTest: false, recoveryWindowMs: 5000, retryDelayMs: 50 }).catch((e) => e);
    if (cfCalls !== 1) throw new Error(`Captive portal should stop retries immediately, got ${cfCalls} calls`);
    if (sandbox.testClassify(err).errorType !== "captive_portal") {
      throw new Error(`Expected captive_portal classification, got ${sandbox.testClassify(err).errorType}`);
    }
  }

  // 8. Watchdog probeNetwork + runWatchdogCycle fallback_used tracking
  {
    // Primary ok -> fallback_used: false
    const { sandbox: s1, events: e1 } = createBgSandbox();
    s1.fetch = async (url) => {
      if (url === "https://fast.com/favicon.ico") {
        return { ok: true, url, body: { cancel: async () => {} } };
      }
      throw new Error(`Unexpected probe URL: ${url}`);
    };
    const p1 = await s1.testProbeNetwork();
    if (!p1.healthy || p1.fallbackUsed !== false) {
      throw new Error(`Expected primary probe fallbackUsed=false, got ${JSON.stringify(p1)}`);
    }
    await s1.testRunWatchdogCycle();
    const probeEvt1 = e1.find((e) => e.name === "network_probe");
    if (!probeEvt1 || probeEvt1.params.result !== "ok" || probeEvt1.params.fallback_used !== false) {
      throw new Error(`Expected network_probe fallback_used=false, got ${JSON.stringify(probeEvt1)}`);
    }

    // Fallback ok -> fallback_used: true
    const { sandbox, logs, events } = createBgSandbox();
    sandbox.fetch = async (url) => {
      if (url === "https://fast.com/favicon.ico") return { ok: false, status: 503 };
      if (url === "https://speed.cloudflare.com/__down?bytes=0") {
        return { ok: true, url, body: { cancel: async () => {} } };
      }
      throw new Error(`Unexpected probe URL: ${url}`);
    };
    const probe = await sandbox.testProbeNetwork();
    if (!probe.healthy || !Number.isFinite(probe.rttMs) || probe.fallbackUsed !== true) {
      throw new Error(`Expected healthy probe via Cloudflare fallback with fallbackUsed=true, got ${JSON.stringify(probe)}`);
    }
    if (!logs.some((l) => l.event === "probe_fallback")) {
      throw new Error("Expected probe_fallback diagnostic log");
    }
    await sandbox.testRunWatchdogCycle();
    const probeEvtFallback = events.find((e) => e.name === "network_probe");
    if (!probeEvtFallback || probeEvtFallback.params.result !== "ok" || probeEvtFallback.params.fallback_used !== true) {
      throw new Error(`Expected network_probe fallback_used=true, got ${JSON.stringify(probeEvtFallback)}`);
    }

    // Both failed -> fallback_used: true
    const { sandbox: sBoth, events: eBoth } = createBgSandbox();
    sBoth.fetch = async () => { throw new TypeError("Failed to fetch"); };
    const pBoth = await sBoth.testProbeNetwork();
    if (pBoth.healthy || pBoth.fallbackUsed !== true) {
      throw new Error(`Expected dual-failed probe fallbackUsed=true, got ${JSON.stringify(pBoth)}`);
    }
    await sBoth.testRunWatchdogCycle();
    const probeEvtBoth = eBoth.find((e) => e.name === "network_probe");
    if (!probeEvtBoth || probeEvtBoth.params.result !== "fail" || probeEvtBoth.params.fallback_used !== true) {
      throw new Error(`Expected dual-failed network_probe fallback_used=true, got ${JSON.stringify(probeEvtBoth)}`);
    }

    // Fast.com captive portal should NOT fall back -> fallback_used: false
    const { sandbox: sCap, events: eCap } = createBgSandbox();
    let cfProbeCalled = false;
    sCap.fetch = async (url) => {
      if (url === "https://fast.com/favicon.ico") {
        return { ok: true, url: "https://captive.local/login", body: { cancel: async () => {} } };
      }
      cfProbeCalled = true;
      return { ok: true, url, body: { cancel: async () => {} } };
    };
    const captiveProbe = await sCap.testProbeNetwork();
    if (captiveProbe.healthy || captiveProbe.errorType !== "captive_portal" || captiveProbe.fallbackUsed !== false || cfProbeCalled) {
      throw new Error(`Captive portal probe should fail immediately without fallback: ${JSON.stringify(captiveProbe)}`);
    }
    await sCap.testRunWatchdogCycle();
    const probeEvtCap = eCap.find((e) => e.name === "network_probe");
    if (!probeEvtCap || probeEvtCap.params.result !== "fail" || probeEvtCap.params.fallback_used !== false) {
      throw new Error(`Expected captive portal network_probe fallback_used=false, got ${JSON.stringify(probeEvtCap)}`);
    }
  }

  // 8b. wake_success GA4 event reports fallback_used (primary vs. fallback)
  {
    const { sandbox: sPrim, events: ePrim } = createBgSandbox();
    sPrim.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u === "https://fast.com/") return { ok: true, text: async () => "" };
      if (hostOf(u) === "api.fast.com") {
        return { ok: true, json: async () => ({ targets: [{ url: "https://edge.nflxvideo.net/speedtest?c=1" }] }) };
      }
      if (hostOf(u) === "edge.nflxvideo.net") {
        const size = opts.method === "GET" ? 128_000 : 0;
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(size) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    await sPrim.testRunSpeedNudge({ fullTest: false, trigger: "auto" });
    const primEvt = ePrim.find((e) => e.name === "wake_success");
    if (!primEvt || primEvt.params.fallback_used !== false || "wake_provider" in primEvt.params) {
      throw new Error(`Expected primary wake_success fallback_used=false, got ${JSON.stringify(primEvt)}`);
    }

    const { sandbox: sFb, events: eFb } = createBgSandbox();
    sFb.fetch = async (url) => {
      const u = String(url);
      if (["fast.com", "api.fast.com"].includes(hostOf(u))) return { ok: false, status: 403 };
      if (u.startsWith("https://speed.cloudflare.com/__down")) {
        const bytes = Number(new URL(u).searchParams.get("bytes") || 0);
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(bytes) };
      }
      if (u === "https://speed.cloudflare.com/__up") {
        return { ok: true, url: u, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    await sFb.testRunSpeedNudge({ fullTest: false, trigger: "auto" });
    const fbEvt = eFb.find((e) => e.name === "wake_success");
    if (!fbEvt || fbEvt.params.fallback_used !== true || "wake_provider" in fbEvt.params) {
      throw new Error(`Expected fallback wake_success fallback_used=true, got ${JSON.stringify(fbEvt)}`);
    }
  }

  // 9. Privacy scrubbing & UI branding checks
  {
    const { sandbox } = createBgSandbox();
    const scrubbed = sandbox.testScrub("error from speed.cloudflare.com/test", 100);
    if (/cloudflare/i.test(scrubbed)) throw new Error(`scrubErrorText failed to scrub cloudflare: ${scrubbed}`);
    if (!analytics.isUrlOrIp("speed.cloudflare.com") || !analytics.isUrlOrIp("cloudflare")) {
      throw new Error("analytics.isUrlOrIp failed to flag cloudflare");
    }
    const popupHtml = fs.readFileSync("popup.html", "utf8");
    const popupJs = fs.readFileSync("popup.js", "utf8");
    if (/fast\.com|cloudflare/i.test(popupHtml) || /fast\.com|cloudflare/i.test(popupJs)) {
      throw new Error("User-facing popup UI must not contain Fast.com or Cloudflare branding");
    }
    if (!popupJs.includes("response.skipped") || !popupJs.includes("A wake-up is already running, please wait")) {
      throw new Error("popup.js must handle skipped overlapping wake responses");
    }
  }

  // 10. Overlapping wake emits wake_skipped (not wake_failure) and returns skipped
  {
    const { sandbox, events, logs } = createBgSandbox();
    let releaseFetch;
    const gate = new Promise((resolve) => { releaseFetch = resolve; });
    // Hold measurementInFlight by hanging the in-flight wake on a deferred fetch.
    sandbox.fetch = async (url) => {
      const u = String(url);
      if (u === "https://fast.com/" || u.includes("fast.com")) {
        await gate;
        return { ok: true, text: async () => "" };
      }
      await gate;
      throw new Error(`Unexpected URL while testing overlap: ${u}`);
    };
    const first = sandbox.testRunSpeedNudge({ fullTest: true, trigger: "manual" });
    // Yield so the first wake sets measurementInFlight before the overlap call.
    await new Promise((r) => setImmediate(r));
    const overlap = await sandbox.testRunSpeedNudge({ fullTest: true, trigger: "manual" });
    if (!overlap?.skipped || overlap.reason !== "already_running") {
      throw new Error(`Expected skipped already_running, got ${JSON.stringify(overlap)}`);
    }
    const skipEvt = events.find((e) => e.name === "wake_skipped");
    if (!skipEvt || skipEvt.params.trigger !== "manual" || skipEvt.params.reason !== "already_running") {
      throw new Error(`Expected wake_skipped event, got ${JSON.stringify(skipEvt)}`);
    }
    if (events.some((e) => e.name === "wake_failure" && e.params?.error_type === "already_running")) {
      throw new Error("Overlap must not emit wake_failure for already_running");
    }
    if (!logs.some((l) => l.event === "wake_skipped" && l.details?.reason === "already_running")) {
      throw new Error("Expected wake_skipped diagnostic log");
    }
    releaseFetch();
    await first.catch(() => {});
  }

  console.log("cloudflare fallback tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
