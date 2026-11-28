import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatManilaDate,
  formatManilaDateTime,
  formatManilaTime,
  getManilaDateString,
  manilaDayNumber,
} from "../shared/manilaDate.js";

// Reference implementations: what these helpers did before they shared cached formatters.
const referenceDateString = (date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Manila date helpers (shared/manilaDate.js)", () => {
  it("getManilaDateString matches a fresh Intl formatter, including at Manila midnight", () => {
    const rand = mulberry32(7);
    const from = Date.UTC(1991, 0, 1);
    const to = Date.UTC(2045, 0, 1);
    for (let i = 0; i < 5000; i += 1) {
      const date = new Date(from + Math.floor(rand() * (to - from)));
      assert.equal(getManilaDateString(date), referenceDateString(date));
    }
    assert.equal(getManilaDateString(new Date("2026-11-23T15:59:59.999Z")), "2026-11-23");
    assert.equal(getManilaDateString(new Date("2026-11-23T16:00:00.000Z")), "2026-11-24");
    assert.equal(getManilaDateString("2026-11-23T16:00:00.000Z"), "2026-11-24");
    assert.equal(getManilaDateString("not a date"), "");
  });

  it("manilaDayNumber agrees with the Manila date string on every sampled instant (fixed UTC+8)", () => {
    const rand = mulberry32(11);
    const from = Date.UTC(1991, 0, 1);
    const to = Date.UTC(2045, 0, 1);
    let previous = null;
    for (let i = 0; i < 5000; i += 1) {
      const ms = from + Math.floor(rand() * (to - from));
      const [y, m, d] = referenceDateString(new Date(ms)).split("-").map(Number);
      assert.equal(manilaDayNumber(ms), Math.floor(Date.UTC(y, m - 1, d) / 86_400_000), new Date(ms).toISOString());
      if (previous) {
        const sameDay = referenceDateString(new Date(ms)) === referenceDateString(new Date(previous));
        assert.equal(manilaDayNumber(ms) === manilaDayNumber(previous), sameDay);
      }
      previous = ms;
    }
  });

  it("manilaDayNumber flips exactly at Manila midnight and accepts Dates, epoch ms and ISO strings", () => {
    const before = manilaDayNumber(new Date("2026-11-23T15:59:59.999Z"));
    const after = manilaDayNumber("2026-11-23T16:00:00.000Z");
    assert.equal(after - before, 1);
    assert.equal(manilaDayNumber(Date.parse("2026-11-23T16:00:00.000Z")), after);
    assert.ok(Number.isNaN(manilaDayNumber("not a date")));
    assert.ok(Number.isNaN(manilaDayNumber(Number.NaN)));
  });

  it("formatManilaDate / Time / DateTime print what the toLocale*String calls printed", () => {
    const zone = { timeZone: "Asia/Manila" };
    for (const iso of ["2026-11-23T05:07:00.000Z", "2026-01-01T15:59:00.000Z", "2026-07-04T16:00:00.000Z"]) {
      const date = new Date(iso);
      assert.equal(formatManilaDate(iso), date.toLocaleDateString("en-US", { ...zone, month: "short", day: "numeric", year: "numeric" }));
      assert.equal(formatManilaDate(iso, { month: "long" }), date.toLocaleDateString("en-US", { ...zone, month: "long" }));
      assert.equal(formatManilaTime(iso), date.toLocaleTimeString("en-US", { ...zone, hour: "numeric", minute: "2-digit" }));
      assert.equal(formatManilaTime(iso, { hour: "numeric" }), date.toLocaleTimeString("en-US", { ...zone, hour: "numeric" }));
      assert.equal(
        formatManilaDateTime(iso),
        date.toLocaleString("en-US", { ...zone, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }),
      );
    }
    assert.equal(formatManilaDate(""), "—");
    assert.equal(formatManilaTime("not a date"), "—");
    assert.equal(formatManilaDateTime(null, undefined, "n/a"), "n/a");
    assert.equal(formatManilaDate(0), new Date(0).toLocaleDateString("en-US", { ...zone, month: "short", day: "numeric", year: "numeric" }));
  });
});
