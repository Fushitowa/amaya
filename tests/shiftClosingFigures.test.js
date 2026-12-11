import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { figuresFromLedgerBalances, isLateClose, stockValueAsOf } from "../api/src/utils/shiftClosingFigures.js";
import { staleShiftDays, staleShiftMessage } from "../src/utils/staleShift.js";

describe("Late shift close keeps its own day's figures", () => {
  it("only a later Manila day counts as a late close", () => {
    assert.equal(isLateClose("2026-12-02", "2026-12-11"), true);
    assert.equal(isLateClose("2026-12-11", "2026-12-11"), false);
    assert.equal(isLateClose("", "2026-12-11"), false);
  });

  it("walks stock back through the movements recorded after that day", () => {
    const items = [
      { id: 1, quantity: 20, unit_cost: 2.5 }, // 20 now, 12 were used since: 32 then
      { id: 2, quantity: 0, unit_cost: 10 }, // 5 were added since: -5 clamps to 0
      { id: 3, quantity: 4, unit_cost: 1 }, // no later movements
    ];
    const later = new Map([[1, -12], [2, 5]]);
    assert.equal(stockValueAsOf(items, later), 84); // 32*2.5 + 0 + 4
  });

  it("adds up cash accounts and treats the contra equipment account as negative", () => {
    const balances = new Map([["1010", 1005], ["1020", 90], ["1510", 5000], ["1520", -250]]);
    assert.deepEqual(figuresFromLedgerBalances(balances), { liquid: 1095, equipment: 4750 });
    assert.deepEqual(figuresFromLedgerBalances(new Map()), { liquid: 0, equipment: 0 });
  });
});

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
