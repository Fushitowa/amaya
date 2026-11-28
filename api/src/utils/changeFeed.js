import { randomUUID } from "node:crypto";

// Change feed: one in-memory counter that moves whenever the API writes anything.
//
// The portal used to re-download its order, menu, inventory and notification lists every 12-30 s
// in every open tab, mostly to learn that nothing had changed (about 695 KB per orders poll). Now
// each tab asks GET /api/changes every few seconds: two numbers, no SQL beyond the auth check, and
// refetches its lists only when the counter moved.
//
// bootId changes every time the API starts, so a restarted server can never match a version a
// browser remembers from before. The counter lives in this process: correct for the store's single
// API process; a second process would need a shared counter (a one-row table or Redis).
const bootId = randomUUID();
let version = 0;

export function markChanged() {
  version += 1;
}

export function changeSnapshot() {
  return { bootId, version };
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Every finished write request moves the counter, whatever its status. Deliberately coarse: an
// extra refetch is harmless, while a missed one would leave a terminal showing stale data. That
// covers a handler that commits and then fails while building its response, and no route has to
// remember to call markChanged(). Handlers commit before they respond, and 'finish' fires after
// the response is sent, so a terminal that sees the new version always reads committed data.
export function markChangedOnWrite(request, response, next) {
  if (!READ_METHODS.has(request.method)) {
    response.on("finish", markChanged);
  }
  next();
}
