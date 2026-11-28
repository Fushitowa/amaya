import { dateTimeFormat, localeDateString, localeString, localeTimeString } from "./intlCache.js";

export const MANILA_TIMEZONE = "Asia/Manila";

// One shared formatter: building an Intl.DateTimeFormat on every call cost ~90 µs (see intlCache.js).
const MANILA_DAY = dateTimeFormat("en-CA", {
  timeZone: MANILA_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Format a Date or timestamp as `YYYY-MM-DD` in Asia/Manila time.
 */
export function getManilaDateString(date = new Date()) {
  const target = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(target.getTime())) return "";
  return MANILA_DAY.format(target);
}

// Asia/Manila is UTC+8 with no daylight saving (the tz database agrees for every year from 1991 to
// 2045), the same fixed offset the database session uses. So an instant's Manila calendar day is
// floor((epoch ms + 8 h) / 24 h), and two instants share a Manila date exactly when these match.
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Manila calendar-day number of a Date, epoch ms or date string; NaN when it is not a valid date. */
export function manilaDayNumber(value = Date.now()) {
  const time = value instanceof Date ? value.getTime() : typeof value === "number" ? value : new Date(value).getTime();
  return Number.isFinite(time) ? Math.floor((time + MANILA_OFFSET_MS) / DAY_MS) : Number.NaN;
}

export function getManilaTodayDateStr(date = new Date()) {
  return getManilaDateString(date);
}

/**
 * Validate calendar-accurate `YYYY-MM-DD` strings (rejects out-of-range days like `2026-02-30`).
 */
export function isValidIsoDateOnly(value) {
  const match = String(value || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function formatDbDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return getManilaDateString(value) || null;
  }
  return String(value).slice(0, 10);
}

export function formatManilaDate(
  value,
  options = { month: "short", day: "numeric", year: "numeric" },
  fallback = "—",
) {
  if (!value && value !== 0) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return localeDateString(parsed, "en-US", {
    timeZone: MANILA_TIMEZONE,
    ...options,
  });
}

export function formatManilaTime(
  value,
  options = { hour: "numeric", minute: "2-digit" },
  fallback = "—",
) {
  if (!value && value !== 0) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return localeTimeString(parsed, "en-US", {
    timeZone: MANILA_TIMEZONE,
    ...options,
  });
}

export function formatManilaDateTime(
  value,
  options = { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" },
  fallback = "—",
) {
  if (!value && value !== 0) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return localeString(parsed, "en-US", {
    timeZone: MANILA_TIMEZONE,
    ...options,
  });
}
