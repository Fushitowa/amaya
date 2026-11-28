// Change feed, browser side. The API keeps one counter that moves on every write
// (api/src/utils/changeFeed.js). Each portal tab reads it every few seconds and tells the data
// contexts to refetch only when it moved, instead of every context re-downloading its whole list
// on its own timer.
//
// This module is pure (no browser globals, no API import), so its logic runs under node:test; the
// useChangeFeed hook wires it to apiRequest and window events.

export const DATA_CHANGED_EVENT = "amaya:data-changed";
export const CHANGE_FEED_INTERVAL_MS = 4000;
// The contexts still refetch on their own this often, for edits made outside the API (scripts,
// phpMyAdmin) that never move the counter.
export const SAFETY_NET_REFRESH_MS = 5 * 60 * 1000;
// While the counter cannot be read (API offline, or an older API without /api/changes), the feed
// asks for a refetch this often instead, the old polling pace, so lists never go stale silently.
export const FALLBACK_REFRESH_MS = 15 * 1000;

/**
 * Watch the server's { bootId, version } and call onChange(snapshot) whenever either moves.
 * The first snapshot only sets the baseline: the contexts load their own data when they mount.
 * If the counter keeps failing, onChange(null) fires at most once per fallbackMs.
 * Returns { tick, stop }; tick() checks once (and is what the timer calls).
 */
export function createChangeFeed({
  fetchSnapshot,
  onChange,
  intervalMs = CHANGE_FEED_INTERVAL_MS,
  fallbackMs = FALLBACK_REFRESH_MS,
  isHidden = () => false,
  now = () => Date.now(),
  schedule = (fn, ms) => setInterval(fn, ms),
  unschedule = (timer) => clearInterval(timer),
}) {
  let last = null;
  let inFlight = false;
  let stopped = false;
  let lastFallbackAt = now(); // the contexts just loaded, so the first fallback can wait

  async function tick() {
    if (stopped || inFlight || isHidden()) return;
    inFlight = true;
    try {
      const snapshot = await fetchSnapshot();
      if (stopped || !snapshot) return;
      const moved = last !== null && (snapshot.bootId !== last.bootId || snapshot.version !== last.version);
      // Advance only to a version seen BEFORE the refetch it triggers: a write that lands while the
      // contexts refetch moves the counter again, so the next tick catches it.
      last = { bootId: snapshot.bootId, version: snapshot.version };
      if (moved) onChange(snapshot);
    } catch {
      // Offline, signed out, a server hiccup or an API without the feed: keep the last snapshot and
      // try again next tick, but meanwhile refresh at the old polling pace.
      if (!stopped && now() - lastFallbackAt >= fallbackMs) {
        lastFallbackAt = now();
        onChange(null);
      }
    } finally {
      inFlight = false;
    }
  }

  const timer = schedule(tick, intervalMs);
  tick();

  return {
    tick,
    stop() {
      stopped = true;
      unschedule(timer);
    },
  };
}
