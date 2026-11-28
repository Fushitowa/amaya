import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dateTimeFormat,
  localeDateString,
  localeString,
  localeTimeString,
  numberFormat,
} from "../shared/intlCache.js";

// The cached helpers must print exactly what the per-call Intl / toLocale*String code they replaced
// printed, on this runtime, for every option set the app uses (and the tricky default cases).

const INSTANTS = [
  "2026-11-23T05:07:09.000Z",
  "2026-11-23T15:59:59.999Z", // 23:59:59.999 in Manila
  "2026-11-23T16:00:00.000Z", // 00:00 the next day in Manila
  "2026-01-01T00:00:00.000Z",
  "2025-12-31T16:00:00.000Z",
  "2024-02-29T12:00:00.000Z",
].map((iso) => new Date(iso));

const NUMBERS = [0, -0, 1, -1, 0.5, 1.005, 2.675, 12.345, -12.345, 1234.5, 98765.4321, 1e7, -0.004, Number.NaN, Infinity, -Infinity];

describe("Cached Intl formatters (shared/intlCache.js)", () => {
  it("numberFormat(...).format(n) matches n.toLocaleString(...) for every option set the app uses", () => {
    const optionSets = [
      ["en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }],
      ["en-PH", { maximumFractionDigits: 1 }],
      ["en-PH", { minimumFractionDigits: 2 }],
      ["en-US", { maximumFractionDigits: 3 }],
      [undefined, { maximumFractionDigits: 6 }],
    ];
    for (const [locale, options] of optionSets) {
      for (const n of NUMBERS) {
        assert.equal(numberFormat(locale, options).format(n), n.toLocaleString(locale, options), `${locale} ${JSON.stringify(options)} ${n}`);
      }
    }
  });

  it("dateTimeFormat(...) matches new Intl.DateTimeFormat(...), including the constructor's own defaults", () => {
    const optionSets = [
      ["en-CA", { timeZone: "Asia/Manila" }], // no fields: the constructor defaults to the date only
      ["en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }],
      ["en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit" }],
      ["en-PH", { month: "long", year: "numeric", timeZone: "Asia/Manila" }],
      ["en-PH", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }],
      ["en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }],
      ["en-GB", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", hour12: false }],
      ["en-US", { timeZone: "UTC", month: "short", day: "numeric" }],
      ["en-GB", { timeZone: "Asia/Manila", year: "2-digit", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }],
    ];
    for (const [locale, options] of optionSets) {
      for (const date of INSTANTS) {
        assert.equal(dateTimeFormat(locale, options).format(date), new Intl.DateTimeFormat(locale, options).format(date), `${locale} ${JSON.stringify(options)}`);
        assert.deepEqual(dateTimeFormat(locale, options).formatToParts(date), new Intl.DateTimeFormat(locale, options).formatToParts(date));
      }
    }
  });

  it("localeDateString / localeTimeString / localeString match the Date methods, defaults included", () => {
    const optionSets = [
      undefined,
      {},
      { timeZone: "Asia/Manila" },
      { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" },
      { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit" },
      { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" },
      { timeZone: "Asia/Manila", weekday: "long", month: "short", day: "numeric" },
      { timeZone: "Asia/Manila", weekday: "short" },
      { timeZone: "Asia/Manila", hour: "numeric" },
      { timeZone: "Asia/Manila", month: "long" },
      { timeZone: "Asia/Manila", second: "2-digit" },
      { timeZone: "Asia/Manila", hour12: false },
      { timeZone: "Asia/Manila", dateStyle: "medium" },
      { timeZone: "UTC", month: "short" },
      { month: "long", year: "numeric", timeZone: "UTC" },
    ];
    const pairs = [
      [localeDateString, "toLocaleDateString"],
      [localeTimeString, "toLocaleTimeString"],
      [localeString, "toLocaleString"],
    ];
    for (const options of optionSets) {
      for (const [helper, method] of pairs) {
        for (const locale of ["en-US", "en-PH"]) {
          let expected;
          try {
            expected = INSTANTS.map((date) => date[method](locale, options));
          } catch (error) {
            // A style of the wrong kind throws in the Date method; the helper must throw too.
            assert.throws(() => helper(INSTANTS[0], locale, options), { name: error.name });
            continue;
          }
          assert.deepEqual(INSTANTS.map((date) => helper(date, locale, options)), expected, `${method} ${locale} ${JSON.stringify(options)}`);
        }
      }
    }
  });

  it("returns 'Invalid Date' for an invalid date, like the Date methods (Intl's format() would throw)", () => {
    const invalid = new Date("not a date");
    assert.equal(localeDateString(invalid, "en-US", { month: "short" }), invalid.toLocaleDateString("en-US", { month: "short" }));
    assert.equal(localeTimeString(invalid, "en-US", { hour: "numeric" }), "Invalid Date");
    assert.equal(localeString(invalid, "en-US", {}), "Invalid Date");
  });

  it("reuses one formatter per (locale, options) instead of building a new one each call", () => {
    const first = dateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric" });
    const again = dateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric" });
    assert.equal(first, again);
    assert.equal(numberFormat("en-PH", { maximumFractionDigits: 1 }), numberFormat("en-PH", { maximumFractionDigits: 1 }));
    assert.notEqual(numberFormat("en-PH", { maximumFractionDigits: 1 }), numberFormat("en-PH", { maximumFractionDigits: 2 }));
  });
});
