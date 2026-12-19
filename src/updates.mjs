/**
 * Opt-in, zero-dependency update checker (default OFF).
 * Sends no telemetry, instance IDs, or usage data. Fails silently when offline.
 *
 * Environment variables:
 *   SUBSWITCH_UPDATE_CHECK=true|false  (default: false)
 *   SUBSWITCH_UPDATE_URL=<url>         (optional JSON endpoint returning { version } or GitHub Releases { tag_name })
 */

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * Compare two semver-like strings (e.g. "2.1.0" vs "v2.2.0").
 * Returns true if candidate is strictly newer than current.
 */
export function isNewerVersion(candidate, current) {
  const parse = (v) => String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .slice(0, 3)
    .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

/**
 * Create a periodic, opt-in update checker backed by Node's built-in fetch.
 */
export function createUpdateChecker({
  currentVersion,
  enabled = false,
  url = '',
  fetchImpl = fetch,
}) {
  const isEnabled = Boolean(enabled) && Boolean(String(url || '').trim());
  const state = {
    enabled: isEnabled,
    currentVersion: String(currentVersion || '0.0.0'),
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: null,
    checkedAt: null,
  };

  async function checkOnce() {
    if (!isEnabled) return state;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': `subswitch/${state.currentVersion}` },
        signal: ctrl.signal,
      });
      if (!res || !res.ok) return state;
      const data = await res.json();
      const rawLatest = data?.version || data?.tag_name || '';
      const cleanLatest = String(rawLatest).trim().replace(/^v/i, '');
      if (cleanLatest) {
        state.latestVersion = cleanLatest;
        state.updateAvailable = isNewerVersion(cleanLatest, state.currentVersion);
        state.releaseUrl = typeof data?.html_url === 'string'
          ? data.html_url
          : (typeof data?.releaseUrl === 'string' ? data.releaseUrl : null);
      }
      state.checkedAt = new Date().toISOString();
    } catch {
      // Fail silently when offline or unreachable
    } finally {
      clearTimeout(timer);
    }
    return state;
  }

  let intervalHandle = null;
  if (isEnabled) {
    void checkOnce();
    intervalHandle = setInterval(() => { void checkOnce(); }, CHECK_INTERVAL_MS);
    if (typeof intervalHandle.unref === 'function') intervalHandle.unref();
  }

  return {
    checkOnce,
    getStatus: () => ({ ...state }),
    stop: () => {
      if (intervalHandle) clearInterval(intervalHandle);
    },
  };
}
