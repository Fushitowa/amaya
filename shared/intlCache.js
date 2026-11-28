// Cached Intl formatters, shared by the API and both web apps.
//
// Building an Intl.DateTimeFormat or Intl.NumberFormat costs about 40-90 µs (ICU pattern
// generation); formatting with one that already exists costs 1-2 µs. A formatter depends only on
// its (locale, options) and never changes, so one shared instance per option set is safe, and the
// app only uses a small, fixed set of option objects. Each helper is a drop-in replacement:
//
//   new Intl.DateTimeFormat(locale, options)   ->  dateTimeFormat(locale, options)
//   new Intl.NumberFormat(locale, options)     ->  numberFormat(locale, options)
//   number.toLocaleString(locale, options)     ->  numberFormat(locale, options).format(number)
//   date.toLocaleDateString(locale, options)   ->  localeDateString(date, locale, options)
//   date.toLocaleTimeString(locale, options)   ->  localeTimeString(date, locale, options)
//   date.toLocaleString(locale, options)       ->  localeString(date, locale, options)

const dateTimeFormats = new Map();
const numberFormats = new Map();

const DATE_FIELDS = ["weekday", "year", "month", "day"];
const TIME_FIELDS = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"];

function cacheKey(kind, locale, options) {
  const localeKey = Array.isArray(locale) ? locale.join(",") : String(locale);
  return `${kind}|${localeKey}|${JSON.stringify(options)}`;
}

// Date#toLocaleDateString / #toLocaleTimeString / #toLocaleString add default fields when the
// options name none of the right kind, and refuse a style of the other kind (ECMA-402
// ToDateTimeOptions). Reproduce both, so a cached formatter behaves exactly like the call it replaces.
function withLocaleDefaults(kind, options) {
  if (kind === "date" && options.timeStyle !== undefined) {
    throw new TypeError("toLocaleDateString does not accept timeStyle.");
  }
  if (kind === "time" && options.dateStyle !== undefined) {
    throw new TypeError("toLocaleTimeString does not accept dateStyle.");
  }
  if (options.dateStyle !== undefined || options.timeStyle !== undefined) return options;
  const has = (fields) => fields.some((field) => options[field] !== undefined);
  const needsDefaults = kind === "date" ? !has(DATE_FIELDS)
    : kind === "time" ? !has(TIME_FIELDS)
      : !has(DATE_FIELDS) && !has(TIME_FIELDS);
  if (!needsDefaults) return options;
  return {
    ...options,
    ...(kind !== "time" ? { year: "numeric", month: "numeric", day: "numeric" } : {}),
    ...(kind !== "date" ? { hour: "numeric", minute: "numeric", second: "numeric" } : {}),
  };
}

// kind "intl" passes the options through untouched: the Intl constructor applies its own defaults.
function cachedDateTimeFormat(kind, locale, options) {
  const opts = options ?? {};
  const key = cacheKey(kind, locale, opts);
  let formatter = dateTimeFormats.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, kind === "intl" ? opts : withLocaleDefaults(kind, opts));
    dateTimeFormats.set(key, formatter);
  }
  return formatter;
}

/** Drop-in for `new Intl.DateTimeFormat(locale, options)`. */
export function dateTimeFormat(locale, options) {
  return cachedDateTimeFormat("intl", locale, options);
}

/** Drop-in for `new Intl.NumberFormat(locale, options)`; `.format(n)` matches `n.toLocaleString(locale, options)`. */
export function numberFormat(locale, options) {
  const opts = options ?? {};
  const key = cacheKey("number", locale, opts);
  let formatter = numberFormats.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, opts);
    numberFormats.set(key, formatter);
  }
  return formatter;
}

// Like the Date methods, an invalid date prints "Invalid Date" instead of throwing.
function formatDate(kind, date, locale, options) {
  const time = date instanceof Date ? date.getTime() : new Date(date).getTime();
  if (Number.isNaN(time)) return "Invalid Date";
  return cachedDateTimeFormat(kind, locale, options).format(time);
}

/** Same text as `date.toLocaleDateString(locale, options)`. */
export function localeDateString(date, locale, options) {
  return formatDate("date", date, locale, options);
}

/** Same text as `date.toLocaleTimeString(locale, options)`. */
export function localeTimeString(date, locale, options) {
  return formatDate("time", date, locale, options);
}

/** Same text as `date.toLocaleString(locale, options)`. */
export function localeString(date, locale, options) {
  return formatDate("any", date, locale, options);
}
