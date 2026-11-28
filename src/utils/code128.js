// Code 128 (set B) barcode encoder for receipts. Turns an order number into bar widths that a
// normal handheld scanner reads back as the same text. No library needed.

// Bar/space widths for symbol values 0-106. Each normal symbol is 11 modules wide.
const PATTERNS = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232",
];
const START_B = 104;
const STOP = "2331112";
export const QUIET_ZONE_MODULES = 10;

export { PATTERNS as CODE128_PATTERNS };

/** Symbol values for `text` in set B, with start code and checksum (stop not included). */
export function code128Values(text) {
  const values = [START_B];
  for (const char of String(text)) {
    const code = char.charCodeAt(0);
    if (code < 32 || code > 127) {
      throw new Error(`Code 128 set B cannot encode "${char}".`);
    }
    values.push(code - 32);
  }
  const checksum = values.reduce((sum, value, index) => sum + value * (index === 0 ? 1 : index), 0) % 103;
  values.push(checksum);
  return values;
}

/**
 * Bars for `text` as { x, width } in modules, plus the total width including quiet zones.
 * Returns null when the text cannot be encoded, so the receipt can fall back to plain text.
 */
export function encodeCode128(text) {
  if (!text) return null;
  let values;
  try {
    values = code128Values(text);
  } catch {
    return null;
  }
  const widths = values.map((value) => PATTERNS[value]).join("") + STOP;
  const bars = [];
  let x = QUIET_ZONE_MODULES;
  for (let index = 0; index < widths.length; index += 1) {
    const width = Number(widths[index]);
    if (index % 2 === 0) bars.push({ x, width });
    x += width;
  }
  return { bars, totalWidth: x + QUIET_ZONE_MODULES };
}
