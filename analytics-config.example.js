// ============================================================
// WiFi Hammer — Analytics & Feedback Configuration
// ============================================================
// 1. Copy this file to analytics-config.js  (never commit that copy)
//    cp analytics-config.example.js analytics-config.js
//
// 2. Fill in your values:
//
//    MEASUREMENT_ID — found in GA4 → Admin → Data Streams → Stream details
//    API_SECRET     — GA4 → Admin → Data Streams → Stream details
//                     → "Measurement Protocol API secrets" → Create
//    UNINSTALL_URL  — URL of your uninstall/feedback form (e.g. Google Form)
//                   Use the full docs.google.com/forms/.../viewform address:
//                   forms.gle short links drop the prefill params.
//    UNINSTALL_PARAM_MAP (optional) — Google Forms ignore plain ?v=&os= params.
//                     Add "App version" and "OS" short-answer questions to the
//                     form, then use Form → Get pre-filled link to find their
//                     entry.NNN ids and list them below.
//
// analytics-config.js is git-ignored; it is only used locally during
// development and is bundled into the extension zip by `make package`.
// ============================================================

const ANALYTICS_CONFIG = {
  MEASUREMENT_ID: "G-XXXXXXXXXX",
  API_SECRET: "YOUR_API_SECRET_HERE",
  UNINSTALL_URL: "https://forms.gle/YOUR_FORM_ID",
  UNINSTALL_PARAM_MAP: {
    // version: "entry.1111111111",
    // os: "entry.2222222222",
    // days: "entry.3333333333",
    // attempts: "entry.4444444444",
    // successes: "entry.5555555555"
  }
};

if (typeof self !== "undefined") {
  self.ANALYTICS_CONFIG = ANALYTICS_CONFIG;
}
if (typeof globalThis !== "undefined") {
  globalThis.ANALYTICS_CONFIG = ANALYTICS_CONFIG;
}

