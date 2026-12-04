# WiFi Hammer Recovery & Retry Behavior

## fetchFastConfig Retry Logic

When fetching the speed test configuration, WiFi Hammer retries transient failures within a 90-second recovery window (`RECOVERY_WINDOW_MS = 90000`), with 3-second delays between attempts (`RECOVERY_RETRY_DELAY_MS = 3000`).

This handles the common case where a router wake-up temporarily drops the network link for 30-60 seconds before the connection recovers.

### Behavior

1. **Transient failures recover**: If fast.com API calls fail initially but succeed within the 90s window, the wake succeeds
2. **Error classification preserved**: After the retry window expires, the final error is wrapped with "Couldn't reach the speed test" but preserves the underlying error classification (http_error, dns_or_tls_error, fetch_network_error, etc.) via error tags
3. **Attempts logged**: The number of retry attempts is logged to diagnostics

### Integration Test

The full recovery-retry integration test (verifying retry timing, success after transient drops, and final failure after window expires) cannot run in the Node.js VM test context due to async/setTimeout limitations.

**Manual verification**: Deploy to a test environment, trigger a wake during a simulated network drop, and verify:
- Config fetch retries continue for up to 90 seconds
- Wake succeeds if network recovers within window
- Final error after window preserves underlying classification (not generic "speedtest_unreachable")

**Automated unit test** (`tests.js`): Verifies error tag preservation through the wrapping logic using `testRetryWindowErrorClassification`.

### MAX_TARGET_ATTEMPTS

Speed test target attempts: `MAX_TARGET_ATTEMPTS = 3` (consistent with main branch).
