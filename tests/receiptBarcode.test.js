import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CODE128_PATTERNS, QUIET_ZONE_MODULES, code128Values, encodeCode128 } from "../src/utils/code128.js";

// Reads the bars back the way a scanner would: widths -> 6-width symbols -> values -> text.
function decode({ bars, totalWidth }) {
  const widths = [];
  for (let i = 0; i < bars.length; i += 1) {
    widths.push(bars[i].width);
    const next = bars[i + 1];
    if (next) widths.push(next.x - (bars[i].x + bars[i].width));
    else assert.equal(totalWidth - QUIET_ZONE_MODULES, bars[i].x + bars[i].width, "quiet zone after the last bar");
  }
  const symbols = [];
  for (let i = 0; i + 6 <= widths.length - 7; i += 6) {
    const value = CODE128_PATTERNS.indexOf(widths.slice(i, i + 6).join(""));
    assert.ok(value >= 0, "every symbol must be a valid Code 128 pattern");
    symbols.push(value);
  }
  assert.equal(widths.slice(-7).join(""), "2331112", "barcode must end with the stop pattern");
  const [start, ...rest] = symbols;
  const checksum = rest.pop();
  assert.equal(start, 104, "barcode must start with Start B");
  const expected = rest.reduce((sum, v, i) => sum + v * (i + 1), start) % 103;
  assert.equal(checksum, expected, "checksum must match");
  return rest.map((v) => String.fromCharCode(v + 32)).join("");
}

describe("Receipt barcode (Code 128 set B)", () => {
  it("has 106 distinct symbol patterns (values 0-105; stop is separate), each 11 modules wide", () => {
    assert.equal(CODE128_PATTERNS.length, 106);
    assert.equal(CODE128_PATTERNS[104], "211214", "Start B");
    assert.equal(new Set(CODE128_PATTERNS).size, 106);
    for (const pattern of CODE128_PATTERNS) {
      assert.equal([...pattern].reduce((sum, w) => sum + Number(w), 0), 11, pattern);
    }
  });

  it("encodes a real order number so it scans back to the same text", () => {
    const orderNumber = "AM-261122171104-816052";
    const encoded = encodeCode128(orderNumber);
    assert.ok(encoded);
    assert.equal(decode(encoded), orderNumber);
    assert.equal(encoded.totalWidth, 11 * (orderNumber.length + 3) + 2 + QUIET_ZONE_MODULES * 2);
  });

  it("computes the weighted modulo-103 checksum", () => {
    // Start B (104) + "A" (33*1) + "1" (17*2) = 171 -> 171 % 103 = 68
    assert.deepEqual(code128Values("A1"), [104, 33, 17, 68]);
  });

  it("returns null for text it cannot encode instead of drawing a wrong barcode", () => {
    assert.equal(encodeCode128(""), null);
    assert.equal(encodeCode128("Ñ-01"), null);
  });
});
