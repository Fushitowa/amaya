import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { staleShiftDays, staleShiftMessage } from "../src/utils/staleShift.js";

describe("Stale open-shift warning", () => {
  const now = new Date("2026-12-11T08:00:00Z"); // 4 PM Dec 11, Manila

  it("is quiet for a shift opened today in Manila", () => {
    assert.equal(staleShiftDays({ status: "open", openedAt: "2026-12-11T01:00:00Z" }, now), 0);
    assert.equal(staleShiftMessage({ status: "open", openedAt: "2026-12-11T01:00:00Z" }, now), "");
  });

  it("warns for a shift left open from an earlier day", () => {
    const session = { status: "open", openedAt: "2026-12-02T01:00:00Z" };
    assert.equal(staleShiftDays(session, now), 9);
    assert.match(staleShiftMessage(session, now), /9 days ago \(2026-12-02\)/);
  });

  it("uses the Manila day, not the UTC day, for a late-evening open", () => {
    // 11 PM Dec 10 Manila is 3 PM Dec 10 UTC; at 4 PM Dec 11 Manila it is one day old.
    const session = { status: "open", openedAt: "2026-12-10T15:00:00Z" };
    assert.equal(staleShiftDays(session, now), 1);
    assert.match(staleShiftMessage(session, now), /yesterday/);
  });

  it("ignores closed shifts and missing sessions", () => {
    assert.equal(staleShiftDays({ status: "closed", openedAt: "2026-12-02T01:00:00Z" }, now), 0);
    assert.equal(staleShiftDays(null, now), 0);
  });
});
