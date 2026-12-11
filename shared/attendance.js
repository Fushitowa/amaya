/**
 * Staff attendance counting rules (pure, no database).
 *
 * A "mark" is { date: 'YYYY-MM-DD', status, otHours }. A day with no mark is "not marked yet".
 * Counting:
 *   daysWorked = present + 0.5 x half days
 *   notMarked  = past or present days inside the person's job dates that have no mark
 *                (future days and days outside the job dates are never "missing")
 */

export const ATTENDANCE_STATUSES = ["present", "half_day", "absent", "day_off"];
export const MAX_OT_HOURS_PER_DAY = 16;

const DAY_MS = 86_400_000;

function toDayNumber(dateString) {
  const [y, m, d] = String(dateString).split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

function fromDayNumber(number) {
  return new Date(number * DAY_MS).toISOString().slice(0, 10);
}

/** Every date from `from` to `to`, inclusive. Empty when the range is backwards. */
export function eachDate(from, to) {
  if (!from || !to || from > to) return [];
  const dates = [];
  for (let day = toDayNumber(from); day <= toDayNumber(to); day += 1) dates.push(fromDayNumber(day));
  return dates;
}

/**
 * The dates in [from, to] that can be marked for a person: not in the future (`today`) and inside
 * their job dates (`startDate` to `endDate`, endDate may be null).
 */
export function markableRange({ from, to, today, startDate, endDate }) {
  const first = startDate && startDate > from ? startDate : from;
  let last = to < today ? to : today;
  if (endDate && endDate < last) last = endDate;
  return first > last ? null : { from: first, to: last };
}

/** Why a date cannot be marked, or null when it can. */
export function whyNotMarkable(date, { today, startDate, endDate }) {
  if (date > today) return "You can only mark today or past days.";
  if (startDate && date < startDate) return "That day is before this person's start date.";
  if (endDate && date > endDate) return "That day is after this person's last day.";
  return null;
}

export function summarizeAttendance(marks, from, to, { today, startDate = null, endDate = null } = {}) {
  const summary = { present: 0, halfDays: 0, absent: 0, dayOff: 0, notMarked: 0, daysWorked: 0, otHours: 0 };
  const byDate = new Map();
  for (const mark of marks || []) {
    if (mark.date >= from && mark.date <= to) byDate.set(mark.date, mark);
  }
  for (const mark of byDate.values()) {
    if (mark.status === "present") summary.present += 1;
    else if (mark.status === "half_day") summary.halfDays += 1;
    else if (mark.status === "absent") summary.absent += 1;
    else if (mark.status === "day_off") summary.dayOff += 1;
    else continue;
    if (mark.status === "present" || mark.status === "half_day") summary.otHours += Number(mark.otHours) || 0;
  }
  const range = markableRange({ from, to, today: today || to, startDate, endDate });
  if (range) {
    for (const date of eachDate(range.from, range.to)) {
      if (!byDate.has(date)) summary.notMarked += 1;
    }
  }
  summary.daysWorked = summary.present + summary.halfDays * 0.5;
  summary.otHours = Math.round(summary.otHours * 100) / 100;
  return summary;
}

/** "From attendance: 3 present, 1 half day, 1 absent" (empty parts are left out). */
export function describeAttendance(summary) {
  const parts = [];
  if (summary.present) parts.push(`${summary.present} present`);
  if (summary.halfDays) parts.push(`${summary.halfDays} half day${summary.halfDays === 1 ? "" : "s"}`);
  if (summary.absent) parts.push(`${summary.absent} absent`);
  if (summary.dayOff) parts.push(`${summary.dayOff} day off`);
  if (summary.notMarked) parts.push(`${summary.notMarked} not marked`);
  return `From attendance: ${parts.length ? parts.join(", ") : "nothing marked yet"}`;
}
