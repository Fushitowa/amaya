import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, CalendarCheck, ChevronDown, Lock, Menu, RefreshCw, X } from "lucide-react";
import Sidebar from "../../components/Sidebar.jsx";
import { useSidebar } from "../../context/useSidebar.jsx";
import { apiRequest } from "../../utils/api.js";
import { cutoffFor } from "../../../shared/payrollComputation.js";
import { eachDate, whyNotMarkable } from "../../../shared/attendance.js";
import { dateTimeFormat } from "../../../shared/intlCache.js";
import "../../assets/css/admin/AdminReport.css";
import "../../assets/css/admin/FinancialManagement.css";
import "../../assets/css/admin/ExpenseCategoryPage.css";
import "../../assets/css/admin/StaffRoster.css";
import "../../assets/css/admin/StaffJournal.css";
import "../../assets/css/admin/AttendanceJournal.css";
import "../../assets/css/sidebar.css";
import "../../assets/css/sidebar-collapse.css";

const today = () => dateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());

const STATUS_OPTIONS = [
  { value: "present", label: "present", glyph: "✓" },
  { value: "half_day", label: "half day", glyph: "½" },
  { value: "absent", label: "absent", glyph: "✗" },
  { value: "day_off", label: "day off", glyph: "off" },
];
const GLYPH = Object.fromEntries(STATUS_OPTIONS.map((option) => [option.value, option.glyph]));
const LABEL = Object.fromEntries(STATUS_OPTIONS.map((option) => [option.value, option.label]));

const utcDate = (value) => {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const shiftDate = (value, days) => {
  const date = utcDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const WEEKDAY = ["S", "M", "T", "W", "T", "F", "S"];
const weekdayOf = (value) => utcDate(value).getUTCDay();
const niceDate = (value, withYear = true) =>
  dateTimeFormat("en-PH", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC" }).format(utcDate(value));
const longDate = (value) =>
  dateTimeFormat("en-PH", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(utcDate(value));

const TAPES = ["#cfe2c0", "#f5dc8c", "#f5c9a6", "#eebdc2", "#d9cdee"];
const tapeFor = (label) => TAPES[[...String(label)].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % TAPES.length];
const TILTS = [-0.5, 0.4, -0.3, 0.5];
const TEARS = ["a", "b", "c"];

// Days laid out as weeks (Sunday first), padded so the 1st lands under the right weekday.
function weeksOf(days) {
  const cells = [...Array(weekdayOf(days[0])).fill(null), ...days];
  while (cells.length % 7) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const hoursText = (value) => `${Number(value)} ${Number(value) === 1 ? "hr" : "hrs"}`;

// A rest day for the schedule: Sunday for 313 (Mon–Sat), Saturday and Sunday for 261 (Mon–Fri).
function isRestDay(date, dailyDivisor) {
  const weekday = weekdayOf(date);
  if (dailyDivisor === 365) return false;
  if (dailyDivisor === 261) return weekday === 0 || weekday === 6;
  return weekday === 0;
}

export default function AdminAttendance() {
  const { sidebarCollapsed, toggleSidebar } = useSidebar();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const todayDate = today();
  const [cutoff, setCutoff] = useState(() => cutoffFor(todayDate));
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(null); // { employee, date }
  const [openIds, setOpenIds] = useState(() => new Set()); // people whose calendar is showing
  const toggleOpen = (id) => setOpenIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setData(await apiRequest(`/payroll/attendance?from=${cutoff.periodStart}&to=${cutoff.periodEnd}`));
    } catch (loadError) {
      setError(loadError?.message || "Could not load attendance.");
    } finally {
      setLoading(false);
    }
  }, [cutoff.periodStart, cutoff.periodEnd]);

  useEffect(() => {
    const timer = window.setTimeout(load, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const days = useMemo(() => eachDate(cutoff.periodStart, cutoff.periodEnd), [cutoff]);
  const nextCutoff = useMemo(() => cutoffFor(shiftDate(cutoff.periodEnd, 1)), [cutoff]);
  const previousCutoff = useMemo(() => cutoffFor(shiftDate(cutoff.periodStart, -1)), [cutoff]);
  const canGoLater = nextCutoff.periodStart <= todayDate;
  const employees = useMemo(() => data?.employees || [], [data]);
  const locked = Boolean(data?.locked);
  const serverToday = data?.today || todayDate;

  const rulesFor = (employee) => ({ today: serverToday, startDate: employee.startDate, endDate: employee.endDate });
  const markOf = (employee, date) => employee.marks.find((mark) => mark.date === date);

  const totalNotMarked = employees.reduce((sum, employee) => sum + employee.summary.notMarked, 0);
  const totalDays = employees.reduce((sum, employee) => sum + employee.summary.daysWorked, 0);

  const save = async (marks, message) => {
    setBusy(true);
    setError("");
    try {
      await apiRequest("/payroll/attendance", { method: "PUT", body: JSON.stringify({ marks }) });
      setNotice(message);
      setEditing(null);
      await load();
    } catch (saveError) {
      setError(saveError?.message || "Could not save attendance.");
    } finally {
      setBusy(false);
    }
  };

  const clearDay = async (employee, date) => {
    setBusy(true);
    setError("");
    try {
      await apiRequest(`/payroll/attendance/${employee.id}/${date}`, { method: "DELETE" });
      setNotice(`${employee.name}, ${niceDate(date, false)} is blank again.`);
      setEditing(null);
      await load();
    } catch (clearError) {
      setError(clearError?.message || "Could not clear that day.");
    } finally {
      setBusy(false);
    }
  };

  const todayBlanks = employees.filter((employee) => !whyNotMarkable(serverToday, rulesFor(employee)) && !markOf(employee, serverToday));
  const markEveryonePresent = () =>
    save(todayBlanks.map((employee) => ({ employeeId: employee.id, date: serverToday, status: "present" })), `${plural(todayBlanks.length, "person")} marked present today.`);

  const restDayMarks = employees.flatMap((employee) =>
    days
      .filter((date) => !whyNotMarkable(date, rulesFor(employee)) && !markOf(employee, date) && isRestDay(date, employee.dailyDivisor))
      .map((date) => ({ employeeId: employee.id, date, status: "day_off" })),
  );
  const markRestDays = () => save(restDayMarks, `${plural(restDayMarks.length, "rest day")} marked as day off.`);

  const cutoffLabel = `${niceDate(cutoff.periodStart, false)} to ${niceDate(cutoff.periodEnd)}`;
  const isCurrent = cutoff.periodStart === cutoffFor(serverToday).periodStart;

  return (
    <div className={`admin-report-page expense-category-page staff-roster-page attendance-page${sidebarCollapsed ? " sidebar-collapsed" : ""}${mobileNavOpen ? " mobile-nav-open" : ""}`}>
      {mobileNavOpen && <button type="button" className="report-mobile-backdrop" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation" />}
      <Sidebar role="admin" activeTab="attendance" sidebarCollapsed={mobileNavOpen ? false : sidebarCollapsed} onToggle={() => (mobileNavOpen ? setMobileNavOpen(false) : toggleSidebar())} />
      <main className="admin-report-main">
        <header className="admin-report-topbar sj-topbar">
          <div className="admin-report-topbar-title">
            <div className="report-topbar-title-row">
              <button type="button" className="report-mobile-menu-btn" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation menu"><Menu size={21} aria-hidden="true" /></button>
              <span className="admin-report-section-label"><i className="topbar-label-pin" aria-hidden="true" /> ADMIN PORTAL</span>
            </div>
            <h1>Expenses and Payroll</h1>
          </div>
        </header>
        <div className="ec-content">
          <div className="ec-card sj-card at-card">
            <Link className="sj-crumb" to="/admin"><ArrowLeft size={15} aria-hidden="true" /> Dashboard</Link>
            <header className="sj-title">
              <div className="sj-icon-wrap" aria-hidden="true"><div className="sj-icon"><CalendarCheck size={28} strokeWidth={1.7} /></div></div>
              <div className="sj-title-copy">
                <h2>Attendance</h2>
                <div className="sj-meta">
                  <p className="sj-sub">Mark who worked each day. Payroll reads Days and overtime from here, so a day you leave blank counts as 0.</p>
                  <div className="sj-notes">
                    <p className="sj-live">
                      {loading && !data ? "opening the sheet…" : employees.length === 0 ? "nobody was employed in this cut-off" : (
                        <><i>{totalDays}</i> {totalDays === 1 ? "day" : "days"} worked in total{totalNotMarked > 0 ? <>, <b className="at-open">{plural(totalNotMarked, "day")} still not marked</b></> : ", every day is marked"}</>
                      )}
                    </p>
                  </div>
                </div>
              </div>
              <div className="sj-actions">
                <button type="button" className="sj-tbtn" onClick={markRestDays} disabled={busy || locked || restDayMarks.length === 0} title="Fills blank rest days (Sunday, or Saturday and Sunday for a 5-day week) with day off">Mark rest days off</button>
                <button type="button" className="sj-tbtn is-main" onClick={markEveryonePresent} disabled={busy || locked || todayBlanks.length === 0}>Mark everyone present today</button>
              </div>
            </header>

            <div className="at-cutoff" role="group" aria-label="Cut-off">
              <button type="button" className="at-step" onClick={() => setCutoff(previousCutoff)} aria-label={`Earlier cut-off, ${niceDate(previousCutoff.periodStart, false)} to ${niceDate(previousCutoff.periodEnd)}`}>‹ earlier</button>
              <p className="at-cutoff-name">{cutoffLabel}{isCurrent && <span className="at-stamp">this cut-off</span>}</p>
              <button type="button" className="at-step" disabled={!canGoLater} onClick={() => setCutoff(nextCutoff)} aria-label="Later cut-off">later ›</button>
              <button type="button" className="sj-tbtn at-refresh" onClick={load} disabled={loading}><RefreshCw size={16} aria-hidden="true" /> Refresh</button>
            </div>

            {locked && (
              <p className="at-lock" role="status">
                <Lock size={16} aria-hidden="true" /> Payroll for {data.lockedRuns.map((run) => `${niceDate(run.periodStart, false)} to ${niceDate(run.periodEnd)}`).join(" and ")} is already {data.lockedRuns[0].status}. This sheet is locked. Void that payroll run first to change a day.
              </p>
            )}
            {error && <div className="sj-alert" role="alert"><span>{error}</span></div>}
            {notice && !error && <div className="sj-notice" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice("")} aria-label="Dismiss"><X size={15} /></button></div>}

            <div className="at-layout">
              <section className="at-staff" aria-label={`Attendance, ${cutoffLabel}`}>
                {employees.length === 0 && !loading && (
                  <p className="at-empty">No one on the staff list was employed in this cut-off. <Link to="/admin/expenses-payroll/staff">Add someone in Staff</Link> or pick another cut-off.</p>
                )}
                {employees.map((employee, index) => {
                  const { summary } = employee;
                  const marked = employee.marks.length;
                  const markable = marked + summary.notMarked;
                  const percent = markable ? Math.round((marked / markable) * 100) : 100;
                  const isOpen = openIds.has(employee.id);
                  return (
                    <article key={employee.id} className={`at-scrap is-tear-${TEARS[index % 3]}${isOpen ? " is-open" : ""}`} style={{ "--tilt": `${TILTS[index % 4]}deg`, "--tape": tapeFor(employee.position) }}>
                      <span className="at-scrap-tape" aria-hidden="true">{employee.position}</span>
                      <header className="at-scrap-head" onClick={() => toggleOpen(employee.id)}>
                        <div>
                          <h3>
                            <button type="button" className="at-toggle" aria-expanded={isOpen} aria-controls={`at-cal-${employee.id}`}>
                              {employee.name}
                              <ChevronDown size={20} className="at-chevron" aria-hidden="true" />
                            </button>
                          </h3>
                          <p className="at-gauge-label">{markable ? `${marked} of ${plural(markable, "day")} marked` : "nothing to mark yet"}</p>
                          <div className={`at-gauge${summary.notMarked ? "" : " is-full"}`} role="img" aria-label={`${percent} percent of days marked`}><i style={{ width: `${percent}%` }} /></div>
                          <p className="at-hint">{isOpen ? "tap to close the calendar" : "tap to open the calendar"}</p>
                        </div>
                        <p className="at-worked"><b>{summary.daysWorked}</b><span>{summary.daysWorked === 1 ? "day" : "days"} worked</span></p>
                      </header>
                      {(summary.otHours > 0 || summary.notMarked > 0) && (
                        <p className="at-scrap-notes">
                          {summary.otHours > 0 && <span className="at-note-ot">{hoursText(summary.otHours)} overtime</span>}
                          {summary.notMarked > 0 && <span className="at-note-open">{plural(summary.notMarked, "day")} not marked</span>}
                        </p>
                      )}
                      <div className="at-cal" id={`at-cal-${employee.id}`} hidden={!isOpen} role="grid" aria-label={`${employee.name}, ${cutoffLabel}`}>
                        <div className="at-cal-head" role="row">{WEEKDAY.map((letter, i) => <span key={i} role="columnheader">{letter}</span>)}</div>
                        {weeksOf(days).map((week, w) => (
                          <div key={w} className="at-week" role="row">
                            {week.map((date, i) => {
                              if (!date) return <span key={i} className="at-pad" role="gridcell" aria-hidden="true" />;
                              const mark = markOf(employee, date);
                              const reason = whyNotMarkable(date, rulesFor(employee));
                              const describe = `${employee.name}, ${longDate(date)}: ${mark ? LABEL[mark.status] : reason || "not marked"}`;
                              const classes = `at-day${date === serverToday ? " is-today" : ""}${weekdayOf(date) === 0 ? " is-sunday" : ""}`;
                              return reason ? (
                                <span key={date} className={`${classes} is-off-limits`} role="gridcell" title={reason} aria-label={describe}><em>{Number(date.slice(8, 10))}</em></span>
                              ) : (
                                <button
                                  key={date}
                                  type="button"
                                  role="gridcell"
                                  className={`${classes} at-mark${mark ? ` is-${mark.status}` : " is-blank"}`}
                                  disabled={locked && !mark}
                                  onClick={() => setEditing({ employee, date })}
                                  aria-label={describe}
                                  title={mark?.note || describe}
                                >
                                  <em>{Number(date.slice(8, 10))}</em>
                                  <strong>{mark ? GLYPH[mark.status] : ""}</strong>
                                  {mark?.otHours > 0 && <sup className="at-ot">+{mark.otHours}</sup>}
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </article>
                  );
                })}
              </section>

              <aside className="at-notes" aria-label="Summary and key">
                <div className="at-sticky is-butter">
                  <span className="at-pin" aria-hidden="true" />
                  <h3>This cut-off</h3>
                  <dl>
                    <div><dt>staff</dt><dd>{employees.length}</dd></div>
                    <div><dt>days worked</dt><dd>{totalDays}</dd></div>
                    <div><dt>overtime hrs</dt><dd>{employees.reduce((sum, e) => sum + e.summary.otHours, 0)}</dd></div>
                    <div className={totalNotMarked ? "is-open" : ""}><dt>not marked</dt><dd>{totalNotMarked}</dd></div>
                  </dl>
                  <p>{totalNotMarked ? "Blank days count as 0 in payroll." : "Everything is marked. Payroll is ready."}</p>
                </div>
                <div className="at-sticky is-peach">
                  <span className="at-pin" aria-hidden="true" />
                  <h3>How to read it</h3>
                  <ul className="at-key">
                    {STATUS_OPTIONS.map((option) => <li key={option.value}><b className={`at-glyph is-${option.value}`}>{option.glyph}</b> {option.label}</li>)}
                    <li><b className="at-glyph is-blank" /> not marked (counts 0)</li>
                    <li><sup className="at-ot">+2</sup> overtime hours</li>
                    <li><b className="at-glyph is-hatch" /> can&apos;t be marked</li>
                  </ul>
                  <p>Tap any day to write it.</p>
                </div>
              </aside>
            </div>
          </div>
        </div>
      </main>
      {editing && (
        <MarkDialog
          key={`${editing.employee.id}:${editing.date}`}
          employee={editing.employee}
          date={editing.date}
          existing={markOf(editing.employee, editing.date)}
          locked={locked}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(mark) => save([{ employeeId: editing.employee.id, date: editing.date, ...mark }], `${editing.employee.name}, ${niceDate(editing.date, false)}: ${LABEL[mark.status]}.`)}
          onClear={() => clearDay(editing.employee, editing.date)}
        />
      )}
    </div>
  );
}

function MarkDialog({ employee, date, existing, locked, busy, onClose, onSave, onClear }) {
  const [status, setStatus] = useState(existing?.status || "present");
  const [otHours, setOtHours] = useState(existing?.otHours ? String(existing.otHours) : "");
  const [note, setNote] = useState(existing?.note || "");
  const canOt = status === "present" || status === "half_day";

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = (event) => {
    event.preventDefault();
    onSave({ status, otHours: canOt && otHours !== "" ? Number(otHours) : 0, note: note.trim() });
  };

  return (
    <div className="at-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <form className="at-dialog" role="dialog" aria-modal="true" aria-label={`Mark ${employee.name}, ${longDate(date)}`} onSubmit={submit}>
        <span className="at-tape" aria-hidden="true" />
        <button type="button" className="at-close" onClick={onClose} aria-label="Close"><X size={16} aria-hidden="true" /></button>
        <p className="at-dialog-date">{longDate(date)}</p>
        <h3>{employee.name}</h3>
        <p className="at-dialog-pos">{employee.position}</p>

        <div className="at-choice" role="radiogroup" aria-label="How did the day go?">
          {STATUS_OPTIONS.map((option) => (
            <button key={option.value} type="button" role="radio" aria-checked={status === option.value} disabled={locked} onClick={() => setStatus(option.value)}>{option.label}</button>
          ))}
        </div>

        <div className="at-blank">
          <label htmlFor="at-ot">overtime</label>
          <input id="at-ot" type="number" inputMode="decimal" min="0" max="16" step="0.25" value={canOt ? otHours : ""} disabled={!canOt || locked} placeholder="0" onChange={(event) => setOtHours(event.target.value)} />
          <span>hrs past 8</span>
        </div>
        <div className="at-blank">
          <label htmlFor="at-note">note</label>
          <input id="at-note" type="text" maxLength={160} value={note} disabled={locked} placeholder="optional" onChange={(event) => setNote(event.target.value)} />
        </div>

        <div className="at-dialog-actions">
          {existing && !locked && <button type="button" className="at-link" onClick={onClear} disabled={busy}>clear this day</button>}
          <button type="button" className="sj-tbtn" onClick={onClose}>Cancel</button>
          <button type="submit" className="sj-tbtn is-main" disabled={busy || locked}>Save day</button>
        </div>
      </form>
    </div>
  );
}
