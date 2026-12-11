import { getManilaDateString } from "../../shared/manilaDate.js";

/**
 * How many Manila calendar days ago an open register shift was opened (0 = opened today).
 * A shift that is still open after its own day was forgotten: it should be counted and closed.
 */
export function staleShiftDays(session, now = new Date()) {
  if (!session || session.status === "closed" || !session.openedAt) return 0;
  const openedDay = getManilaDateString(new Date(session.openedAt));
  const today = getManilaDateString(now);
  if (!openedDay || !today || openedDay >= today) return 0;
  const ms = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${openedDay}T00:00:00Z`);
  return Math.max(1, Math.round(ms / 86_400_000));
}

export function staleShiftMessage(session, now = new Date()) {
  const days = staleShiftDays(session, now);
  if (!days) return "";
  const openedDay = getManilaDateString(new Date(session.openedAt));
  const when = days === 1 ? "yesterday" : `${days} days ago`;
  return `This shift was opened ${when} (${openedDay}) and is still open. Count the drawer and close it now so its figures stay on its own day.`;
}
