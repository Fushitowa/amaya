import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, LockKeyhole, Menu, Plus, RefreshCw, UnlockKeyhole, Users, X } from "lucide-react";
import Sidebar from "../../components/Sidebar.jsx";
import NetIncomePinModal from "../../components/NetIncomePinModal.jsx";
import { useSidebar } from "../../context/useSidebar.jsx";
import { useNetIncomePin } from "../../hooks/useNetIncomePin.js";
import { apiRequest } from "../../utils/api.js";
import "../../assets/css/admin/AdminReport.css";
import "../../assets/css/admin/FinancialManagement.css";
import "../../assets/css/admin/ExpenseCategoryPage.css";
import "../../assets/css/admin/StaffRoster.css";
import "../../assets/css/admin/StaffJournal.css";
import "../../assets/css/sidebar.css";
import "../../assets/css/sidebar-collapse.css";
import { dateTimeFormat, numberFormat } from "../../../shared/intlCache.js";

const EMPLOYMENT_LABELS = { regular: "Regular", probationary: "Probationary", part_time: "Part-time", contractual: "Contractual" };
const BASIS_LABELS = { monthly: "Monthly (Salary)", daily: "Daily (Wages)", hourly: "Hourly (Wages)" };
const PER = { monthly: "month", daily: "day", hourly: "hour" };
const DIVISORS = [
  { value: 313, label: "313 — works 6 days a week" },
  { value: 261, label: "261 — works 5 days a week" },
  { value: 365, label: "365 — paid every day, incl. rest days" },
];
const ID_FIELDS = [
  { key: "sss", label: "SSS number", hint: "10 digits" },
  { key: "philhealth", label: "PhilHealth number", hint: "12 digits" },
  { key: "pagibig", label: "Pag-IBIG MID number", hint: "12 digits" },
  { key: "tin", label: "TIN", hint: "9 or 12 digits" },
];

const today = () => dateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());

function peso(value) {
  return `₱${numberFormat("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value || 0))}`;
}

function niceDate(value) {
  if (!value) return "—";
  const [y, m, d] = value.split("-").map(Number);
  return dateTimeFormat("en-PH", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
}

const dayNumber = (value) => {
  const [y, m, d] = value.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
};

// "3 yrs 9 mos" between the start date and the last day (or today for people still here).
function tenureText(startDate, endDate) {
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const [ey, em, ed] = (endDate || today()).split("-").map(Number);
  const months = Math.max(0, (ey - sy) * 12 + (em - sm) - (ed < sd ? 1 : 0));
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const parts = [];
  if (years) parts.push(`${years} yr${years > 1 ? "s" : ""}`);
  if (rest) parts.push(`${rest} mo${rest > 1 ? "s" : ""}`);
  return parts.join(" ") || "New this month";
}

// Tape colour per position, picked from the name so a position always gets the same colour.
const TAPES = ["#cfe2c0", "#f5dc8c", "#f5c9a6", "#eebdc2", "#d9cdee"];
const tapeFor = (label) => TAPES[[...label].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % TAPES.length];

// A wobbly pencil line. The seed is the employee id, so each person keeps the same stroke on every redraw.
function pencilPath(seed) {
  let a = (Math.imul(seed || 1, 2654435761) >>> 0);
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const steps = 36;
  let d = "";
  for (let i = 0; i <= steps; i += 1) {
    const x = (i / steps) * 1000;
    const y = 12 + Math.sin(i * 0.7 + seed) * 1.1 + (random() - 0.5) * 2.4;
    d += `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)} `;
  }
  return d;
}

const emptyForm = () => ({
  fullName: "",
  position: "",
  employmentStatus: "probationary",
  payBasis: "monthly",
  dailyDivisor: 313,
  startDate: today(),
  rate: "",
  userId: "",
  governmentIds: { sss: "", philhealth: "", pagibig: "", tin: "" },
  clearIds: {},
});

function Modal({ title, onClose, children, wide = false }) {
  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="sr-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={`sr-modal${wide ? " is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="sr-modal-head">
          <h3>{title}</h3>
          <button type="button" className="sr-icon-btn" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </header>
        {children}
      </div>
    </div>
  );
}

export default function AdminStaff() {
  const { sidebarCollapsed, toggleSidebar } = useSidebar();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const pin = useNetIncomePin();
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [statusTab, setStatusTab] = useState("active");
  const [showArchived, setShowArchived] = useState(false);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState(null); // { kind: "add" | "edit" | "rate" | "resign", employee }
  const [openId, setOpenId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ status: statusTab });
      if (showArchived) params.set("includeArchived", "1");
      const result = await apiRequest(`/payroll/employees?${params}`, { headers: pin.financialHeaders });
      setItems(Array.isArray(result?.items) ? result.items : []);
    } catch (loadError) {
      setError(loadError?.message || "Could not load the staff list.");
    } finally {
      setLoading(false);
    }
  }, [statusTab, showArchived, pin.financialHeaders]);

  useEffect(() => {
    const timer = window.setTimeout(() => load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle ? items.filter((item) => `${item.fullName} ${item.position} ${item.linkedUser?.name || ""}`.toLowerCase().includes(needle)) : items),
    [items, needle],
  );

  // People sit under their position, longest-serving group first. The tenure ruler spans the first start year to this year.
  const groups = useMemo(() => {
    const byPosition = new Map();
    visible.forEach((employee) => {
      const label = (employee.position || "").trim() || "Other";
      const key = label.toLowerCase();
      if (!byPosition.has(key)) byPosition.set(key, { label, people: [] });
      byPosition.get(key).people.push(employee);
    });
    const byStart = (a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0);
    return [...byPosition.values()].map((group) => ({ ...group, people: [...group.people].sort(byStart) })).sort((a, b) => byStart(a.people[0], b.people[0]));
  }, [visible]);

  const nowYear = Number(today().slice(0, 4));
  const firstYear = Math.min(nowYear - 1, ...items.filter((item) => item.startDate).map((item) => Number(item.startDate.slice(0, 4))));
  const years = Array.from({ length: nowYear - firstYear + 1 }, (_, index) => firstYear + index);
  const axisStart = dayNumber(`${firstYear}-01-01`);
  const axisEnd = dayNumber(`${nowYear + 1}-01-01`);
  const along = (value) => Math.max(0, Math.min(100, ((dayNumber(value) - axisStart) / (axisEnd - axisStart)) * 100));

  const team = items.filter((item) => item.status === "active");
  const longest = team.reduce((best, item) => (!best || item.startDate < best.startDate ? item : best), null);
  const ratesHidden = items.some((item) => item.ratesLocked);
  const monthlyPay = team.reduce((sum, item) => {
    if (item.currentRate == null) return sum;
    if (item.payBasis === "monthly") return sum + Number(item.currentRate);
    if (item.payBasis === "daily") return sum + (Number(item.currentRate) * Number(item.dailyDivisor || 313)) / 12;
    return sum;
  }, 0);
  const hasHourly = team.some((item) => item.payBasis === "hourly");

  const done = (message) => {
    setDialog(null);
    setNotice(message);
    load();
  };

  const runAction = async (path, message) => {
    setError("");
    try {
      await apiRequest(path, { method: "POST", body: JSON.stringify({}) });
      done(message);
    } catch (actionError) {
      setError(actionError?.message || "That action did not go through.");
    }
  };

  return (
    <div className={`admin-report-page expense-category-page staff-roster-page${sidebarCollapsed ? " sidebar-collapsed" : ""}${mobileNavOpen ? " mobile-nav-open" : ""}`}>
      {mobileNavOpen && <button type="button" className="report-mobile-backdrop" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation" />}
      <Sidebar role="admin" activeTab="expensesPayroll" sidebarCollapsed={mobileNavOpen ? false : sidebarCollapsed} onToggle={() => (mobileNavOpen ? setMobileNavOpen(false) : toggleSidebar())} />
      <main className="admin-report-main">
        <header className="admin-report-topbar sj-topbar"><div className="admin-report-topbar-title"><div className="report-topbar-title-row"><button type="button" className="report-mobile-menu-btn" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation menu"><Menu size={21} aria-hidden="true" /></button><span className="admin-report-section-label"><i className="topbar-label-pin" aria-hidden="true" /> ADMIN PORTAL</span></div><h1>Expenses and Payroll</h1></div></header>
        <div className="ec-content">
          <div className="ec-card sj-card">
            <Link className="sj-crumb" to="/admin/expenses-payroll"><ArrowLeft size={15} aria-hidden="true" /> Budget Overview</Link>
            <header className="sj-title">
              <div className="sj-icon-wrap" aria-hidden="true"><div className="sj-icon"><Users size={28} strokeWidth={1.7} /></div></div>
              <div className="sj-title-copy">
                <h2>Staff</h2>
                <div className="sj-meta">
                <p className="sj-sub">Everyone you pay, with their pay basis and rate. The owner is not listed here. Money the owner takes out is Owner&apos;s Drawings, not salary.</p>
                <div className="sj-notes">
                <p className="sj-live">
                  {loading && !items.length ? "loading the roster…" : items.length === 0 ? "nobody on the roster yet" : team.length > 0 ? (
                    <><i>{team.length}</i> {team.length === 1 ? "person is" : "people are"} on the team now{longest && <>, the longest for <i>{tenureText(longest.startDate)}</i></>}</>
                  ) : (
                    <><i>{items.length}</i> on record, none on the team now</>
                  )}
                </p>
                {team.length > 0 && (
                  <p className="sj-live is-pay">{ratesHidden ? "the monthly pay estimate is hidden with the rates" : <>about <i>{peso(monthlyPay)}</i> a month from monthly and daily rates{hasHourly ? ", hourly staff not counted" : ""}</>}</p>
                )}
                </div>
                </div>
              </div>
              <div className="sj-actions">
                {pin.unlocked ? (
                  <button type="button" className="sj-tbtn" onClick={pin.lock}><UnlockKeyhole size={16} aria-hidden="true" /> Hide pay rates</button>
                ) : (
                  <button type="button" className="sj-tbtn" onClick={() => pin.setModalOpen(true)}><LockKeyhole size={16} aria-hidden="true" /> Show pay rates</button>
                )}
                <button type="button" className="sj-tbtn is-main" onClick={() => setDialog({ kind: "add" })}><Plus size={16} aria-hidden="true" /> Add Employee</button>
              </div>
            </header>

            <div className="sj-tabs" role="tablist" aria-label="Employee status">
              {[["active", "Active"], ["resigned", "Resigned"], ["all", "All"]].map(([value, label]) => (
                <button key={value} type="button" role="tab" className="sj-tab" aria-selected={statusTab === value} onClick={() => setStatusTab(value)}>{label}</button>
              ))}
            </div>

            <div className="sj-filters">
              <div className="sj-blank"><label htmlFor="sj-search">looking for</label><input id="sj-search" type="search" placeholder="name, position or login" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" /></div>
              <div className="sj-blank">
                <span className="sj-lbl">archived</span>
                <div className="sj-choice" role="group" aria-label="Archived employees">
                  <button type="button" aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>hidden</button>
                  <button type="button" aria-pressed={showArchived} onClick={() => setShowArchived(true)}>shown</button>
                </div>
              </div>
              <button type="button" className="sj-tbtn sj-refresh" onClick={load}><RefreshCw size={16} aria-hidden="true" /> Refresh</button>
            </div>

            {error && <div className="sj-alert" role="alert">{error}</div>}
            {notice && !error && <div className="sj-notice" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice("")} aria-label="Dismiss"><X size={15} /></button></div>}

            <div className="sj-roster">
              {loading && !items.length && <div className="sj-empty"><div className="sj-empty-scrap"><div className="sj-empty-paper"><h3>Loading staff…</h3></div></div></div>}
              {!loading && !visible.length && (
                <div className="sj-empty">
                  <div className="sj-empty-scrap"><div className="sj-empty-paper">
                    <h3>{items.length ? `No one called “${query.trim()}”` : statusTab === "resigned" ? "No resigned employees" : statusTab === "active" ? "No one on the roster yet" : "No employees yet"}</h3>
                    <p>{items.length ? "Check the spelling, or clear the search to see everyone." : statusTab === "resigned" ? "People you mark as resigned will show up here with their last day." : "Add your first employee to start payroll. Their pay basis and start date go on the form."}</p>
                    {!items.length && statusTab !== "resigned" && (
                      <>
                        <div className="sj-empty-blanks" aria-hidden="true"><div><span>name</span><i /></div><div><span>position</span><i /></div><div><span>started</span><i /></div></div>
                        <button type="button" className="sj-tbtn is-main" onClick={() => setDialog({ kind: "add" })}><Plus size={16} aria-hidden="true" /> Add Employee</button>
                      </>
                    )}
                  </div></div>
                </div>
              )}
              {visible.length > 0 && (
                <>
                  <div className="sj-cols" role="presentation">
                    <span>Name</span>
                    <span className="sj-years" style={{ "--n": years.length }}>{years.map((year) => <span key={year}>{year}</span>)}</span>
                    <span>Pay basis</span>
                    <span className="sj-r">Rate</span>
                  </div>
                  {groups.map((group) => (
                    <section className="sj-group" key={group.label} aria-label={group.label}>
                      <div className="sj-pos"><span className="sj-tape" style={{ background: tapeFor(group.label) }}>{group.label}</span><small>{group.people.length} {group.people.length === 1 ? "person" : "people"}</small></div>
                      <div className="sj-group-paper">
                        {group.people.map((employee) => {
                          const isOpen = openId === employee.id;
                          const from = along(employee.startDate);
                          const to = employee.endDate ? along(employee.endDate) : along(today());
                          const kind = employee.isArchived ? " is-arch" : employee.status === "resigned" ? " is-gone" : "";
                          const toggle = () => setOpenId(isOpen ? null : employee.id);
                          return (
                            <Fragment key={employee.id}>
                              <div className={`sj-person${kind}${isOpen ? " is-open" : ""}`} onClick={(event) => { if (!event.target.closest("button")) toggle(); }}>
                                <div className="sj-who">
                                  <button type="button" className="sj-name" aria-expanded={isOpen} aria-controls={`sj-entry-${employee.id}`} onClick={toggle}>{employee.fullName}</button>
                                  {employee.isArchived ? <span className="sj-stamp is-arch">archived</span> : employee.status === "resigned" && <span className="sj-stamp is-gone">resigned</span>}
                                  <small>Started {niceDate(employee.startDate)}</small>
                                </div>
                                <div className="sj-line" style={{ "--n": years.length }} role="img" aria-label={`${employee.fullName}: ${tenureText(employee.startDate, employee.endDate)} on the team`}>
                                  <svg className={`sj-stroke${kind}`} viewBox="0 0 1000 24" preserveAspectRatio="none" style={{ left: `${from}%`, width: `${Math.max(0, to - from)}%` }} aria-hidden="true"><path pathLength="1" d={pencilPath(Number(employee.id) || 1)} /></svg>
                                  <i className={`sj-dot${kind}`} style={{ left: `${from}%` }} />
                                  {employee.endDate && <svg className="sj-x" style={{ left: `${to}%` }} viewBox="0 0 12 12" aria-hidden="true"><path d="m1 1 10 10M11 1 1 11" /></svg>}
                                  <span className="sj-tenure" style={{ left: `${Math.min(from + 1.4, 66)}%` }}>{tenureText(employee.startDate, employee.endDate)}</span>
                                </div>
                                <div className="sj-basis">{BASIS_LABELS[employee.payBasis]}</div>
                                <div className="sj-rate">
                                  {employee.ratesLocked ? (
                                    <button type="button" className="sj-ink" onClick={() => pin.setModalOpen(true)} title="Enter the Owner PIN to see pay rates" aria-label={`Pay rate for ${employee.fullName} is hidden. Enter the Owner PIN to show it.`} />
                                  ) : employee.currentRate == null ? "—" : (
                                    <>{peso(employee.currentRate)} <small>/ {PER[employee.payBasis]}</small></>
                                  )}
                                </div>
                              </div>
                              {isOpen && (
                                <div className="sj-entry" id={`sj-entry-${employee.id}`}>
                                  <div className="sj-entry-paper">
                                    <div className="sj-fields">
                                      <div className="sj-field"><span className="sj-lbl">full name</span><span className="sj-val">{employee.fullName}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">position</span><span className="sj-val">{employee.position}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">employment</span><span className="sj-val">{EMPLOYMENT_LABELS[employee.employmentStatus] || "—"}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">POS login</span><span className="sj-val">{employee.linkedUser ? employee.linkedUser.name : "None"}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">pay basis</span><span className="sj-val">{BASIS_LABELS[employee.payBasis]}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">rate</span><span className="sj-val">{employee.ratesLocked ? <button type="button" className="sj-ink" onClick={() => pin.setModalOpen(true)} aria-label="Pay rate is hidden. Enter the Owner PIN to show it." /> : employee.currentRate == null ? "—" : `${peso(employee.currentRate)} per ${PER[employee.payBasis]}`}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">{employee.endDate ? "started and left" : "started"}</span><span className="sj-val">{niceDate(employee.startDate)}{employee.endDate ? ` to ${niceDate(employee.endDate)}` : ""}</span></div>
                                      <div className="sj-field"><span className="sj-lbl">paid days per year</span><span className="sj-val">{employee.dailyDivisor || "—"}</span></div>
                                      <div className="sj-ids">
                                        {ID_FIELDS.map(({ key, label }) => (
                                          <div className="sj-field" key={key}><span className="sj-lbl">{label}</span><span className="sj-val">{employee.governmentIds?.[key] || "Not on file"}</span></div>
                                        ))}
                                      </div>
                                    </div>
                                    <div className="sj-entry-actions">
                                      <button type="button" className="sj-tbtn is-main" onClick={() => setDialog({ kind: "edit", employee })}>Edit details</button>
                                      {employee.status === "active" && <button type="button" className="sj-link" onClick={() => setDialog({ kind: "rate", employee })}>change rate and see history</button>}
                                      {employee.status === "active" && <button type="button" className="sj-link" onClick={() => setDialog({ kind: "resign", employee })}>mark as resigned</button>}
                                      {employee.status === "resigned" && <button type="button" className="sj-link" onClick={() => runAction(`/payroll/employees/${employee.id}/reactivate`, `${employee.fullName} is active again.`)}>reactivate</button>}
                                      <span className="sj-spacer" />
                                      {employee.status === "resigned" && !employee.isArchived && <button type="button" className="sj-link is-warn" onClick={() => runAction(`/payroll/employees/${employee.id}/archive`, `${employee.fullName} archived. Their payroll history is kept.`)}>archive</button>}
                                      {employee.isArchived && <button type="button" className="sj-link" onClick={() => runAction(`/payroll/employees/${employee.id}/unarchive`, `${employee.fullName} is back on the list.`)}>restore</button>}
                                    </div>
                                  </div>
                                </div>
                              )}
                            </Fragment>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </>
              )}
            </div>

            <footer className="sj-foot">
              <span className="sj-key" aria-label="Key">
                <span><svg viewBox="0 0 38 10" aria-hidden="true"><path d="M1 6 Q10 3 19 6 T37 5" stroke="#5a3b1e" /></svg>on the team now</span>
                <span><svg viewBox="0 0 38 10" aria-hidden="true"><path d="M1 6 Q10 3 19 6 T31 5" stroke="#a99a8c" /><path d="M33 1l5 8M38 1l-5 8" stroke="#b4452f" strokeWidth="2.2" /></svg>resigned, the X is the last day</span>
                <span><svg viewBox="0 0 38 10" aria-hidden="true"><path d="M1 6 Q10 3 19 6 T37 5" stroke="#a99a8c" strokeWidth="2.2" strokeDasharray="5 7" /></svg>archived</span>
              </span>
              <span>{visible.length} {visible.length === 1 ? "employee" : "employees"} shown. Government ID numbers are stored encrypted and shown with only the last 4 digits.</span>
            </footer>
          </div>
        </div>
      </main>

      {(dialog?.kind === "add" || dialog?.kind === "edit") && (
        <EmployeeForm employee={dialog.employee} onClose={() => setDialog(null)} onSaved={done} />
      )}
      {dialog?.kind === "rate" && (
        <RateDialog employeeId={dialog.employee.id} pin={pin} onClose={() => setDialog(null)} onSaved={done} />
      )}
      {dialog?.kind === "resign" && (
        <ResignDialog employee={dialog.employee} onClose={() => setDialog(null)} onSaved={done} />
      )}
      <NetIncomePinModal
        open={pin.modalOpen}
        hasPin={pin.hasPin}
        onClose={() => pin.setModalOpen(false)}
        onUnlocked={(accessToken) => pin.unlock(accessToken)}
        purpose="Pay Rates"
      />
    </div>
  );
}

function EmployeeForm({ employee, onClose, onSaved }) {
  const editing = Boolean(employee);
  const [form, setForm] = useState(() => (editing ? {
    ...emptyForm(),
    fullName: employee.fullName,
    position: employee.position,
    employmentStatus: employee.employmentStatus,
    payBasis: employee.payBasis,
    dailyDivisor: employee.dailyDivisor,
    startDate: employee.startDate,
    userId: employee.linkedUser ? String(employee.linkedUser.id) : "",
  } : emptyForm()));
  const [logins, setLogins] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    apiRequest(`/payroll/linkable-users${editing ? `?employeeId=${employee.id}` : ""}`)
      .then((result) => { if (active) setLogins(result?.items || []); })
      .catch(() => {});
    return () => { active = false; };
  }, [editing, employee]);

  const set = (key) => (event) => setForm((prev) => ({ ...prev, [key]: event.target.value }));
  const setId = (key) => (event) => setForm((prev) => ({ ...prev, governmentIds: { ...prev.governmentIds, [key]: event.target.value } }));

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    const governmentIds = {};
    for (const { key } of ID_FIELDS) {
      const typed = form.governmentIds[key].trim();
      if (typed) governmentIds[key] = typed;
      else if (form.clearIds[key]) governmentIds[key] = "";
    }
    const body = {
      fullName: form.fullName,
      position: form.position,
      employmentStatus: form.employmentStatus,
      dailyDivisor: Number(form.dailyDivisor),
      startDate: form.startDate,
      userId: form.userId ? Number(form.userId) : null,
      governmentIds,
    };
    if (!editing) {
      body.payBasis = form.payBasis;
      body.rate = Number(form.rate);
    }
    try {
      if (editing) {
        await apiRequest(`/payroll/employees/${employee.id}`, { method: "PATCH", body: JSON.stringify(body) });
        onSaved(`${form.fullName} updated.`);
      } else {
        await apiRequest("/payroll/employees", { method: "POST", body: JSON.stringify(body) });
        onSaved(`${form.fullName} added to the staff list.`);
      }
    } catch (saveError) {
      setError(saveError?.message || "Could not save this employee.");
      setSaving(false);
    }
  };

  return (
    <Modal title={editing ? `Edit ${employee.fullName}` : "Add Employee"} onClose={onClose} wide>
      <form className="sr-form" onSubmit={submit}>
        <fieldset>
          <legend>Who</legend>
          <label>Full name<input required maxLength={120} value={form.fullName} onChange={set("fullName")} autoFocus /></label>
          <label>Position<input required maxLength={80} placeholder="e.g. Barista, Kitchen crew" value={form.position} onChange={set("position")} /></label>
          <label>Employment status
            <select value={form.employmentStatus} onChange={set("employmentStatus")}>
              {Object.entries(EMPLOYMENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>Start date<input type="date" required value={form.startDate} onChange={set("startDate")} /></label>
          <label className="sr-span-2">POS login (optional)
            <select value={form.userId} onChange={set("userId")}>
              <option value="">No login — kitchen crew and others can still be paid</option>
              {logins.map((login) => <option key={login.id} value={login.id}>{login.name}</option>)}
            </select>
            <small>Linking a login lets payroll fill in days worked from closed cashier shifts.</small>
          </label>
        </fieldset>

        <fieldset>
          <legend>Pay</legend>
          {editing ? (
            <p className="sr-help sr-span-2">Pay basis: <strong>{BASIS_LABELS[form.payBasis]}</strong>. To change the rate or basis, use <em>Change rate</em> so the old rate stays in the history.</p>
          ) : (
            <>
              <label>Pay basis
                <select value={form.payBasis} onChange={set("payBasis")}>
                  {Object.entries(BASIS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <label>Starting rate (₱ per {PER[form.payBasis]})<input type="number" min="0.01" step="0.01" required value={form.rate} onChange={set("rate")} /></label>
            </>
          )}
          <label className="sr-span-2">Paid days per year
            <select value={form.dailyDivisor} onChange={set("dailyDivisor")}>
              {DIVISORS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            <small>Used to turn a monthly rate into a daily rate (monthly × 12 ÷ days) for absences and overtime.</small>
          </label>
        </fieldset>

        <fieldset>
          <legend>Government IDs <span>(optional, stored encrypted)</span></legend>
          {ID_FIELDS.map(({ key, label, hint }) => {
            const saved = editing ? employee.governmentIds?.[key] : null;
            return (
              <label key={key}>{label}
                <input inputMode="numeric" autoComplete="off" placeholder={saved ? `${saved} — type to replace` : hint} value={form.governmentIds[key]} onChange={setId(key)} />
                {saved && (
                  <span className="sr-inline-check">
                    <input type="checkbox" checked={Boolean(form.clearIds[key])} onChange={(event) => setForm((prev) => ({ ...prev, clearIds: { ...prev.clearIds, [key]: event.target.checked } }))} /> Remove saved number
                  </span>
                )}
              </label>
            );
          })}
        </fieldset>

        {error && <div className="sr-alert" role="alert">{error}</div>}
        <div className="sr-form-actions">
          <button type="button" className="ec-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="ec-btn ec-btn-solid" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Add Employee"}</button>
        </div>
      </form>
    </Modal>
  );
}

function RateDialog({ employeeId, pin, onClose, onSaved }) {
  const [employee, setEmployee] = useState(null);
  const [form, setForm] = useState({ rate: "", payBasis: "", effectiveFrom: today(), note: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    apiRequest(`/payroll/employees/${employeeId}`, { headers: pin.financialHeaders })
      .then((result) => {
        if (!active) return;
        setEmployee(result.employee);
        setForm((prev) => ({ ...prev, payBasis: prev.payBasis || result.employee.payBasis }));
      })
      .catch((loadError) => { if (active) setError(loadError?.message || "Could not load this employee."); });
    return () => { active = false; };
  }, [employeeId, pin.financialHeaders]);

  const set = (key) => (event) => setForm((prev) => ({ ...prev, [key]: event.target.value }));

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await apiRequest(`/payroll/employees/${employeeId}/rates`, {
        method: "POST",
        body: JSON.stringify({ rate: Number(form.rate), payBasis: form.payBasis, effectiveFrom: form.effectiveFrom, note: form.note }),
      });
      onSaved(`New rate saved for ${employee?.fullName || "the employee"}.`);
    } catch (saveError) {
      setError(saveError?.message || "Could not save the new rate.");
      setSaving(false);
    }
  };

  return (
    <Modal title={employee ? `Pay rate — ${employee.fullName}` : "Pay rate"} onClose={onClose} wide>
      <form className="sr-form" onSubmit={submit}>
        <fieldset>
          <legend>New rate</legend>
          <label>Pay basis
            <select value={form.payBasis} onChange={set("payBasis")}>
              {Object.entries(BASIS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>Rate (₱ per {PER[form.payBasis] || "period"})<input type="number" min="0.01" step="0.01" required value={form.rate} onChange={set("rate")} autoFocus /></label>
          <label>Takes effect on<input type="date" required value={form.effectiveFrom} onChange={set("effectiveFrom")} /></label>
          <label>Reason (optional)<input maxLength={160} placeholder="e.g. Regularization, annual increase" value={form.note} onChange={set("note")} /></label>
        </fieldset>
        <section className="sr-history">
          <h4>Rate history</h4>
          {!employee ? <p className="sr-help">Loading…</p> : employee.rateHistory == null ? (
            <p className="sr-help"><button type="button" className="sr-locked" onClick={() => pin.setModalOpen(true)}><LockKeyhole size={12} aria-hidden="true" /> Enter the Owner PIN</button> to see past rates.</p>
          ) : (
            <ol>
              {employee.rateHistory.map((row) => (
                <li key={row.id}>
                  <strong>{peso(row.rate)}</strong>
                  <span>from {niceDate(row.effectiveFrom)}</span>
                  {row.note && <em>{row.note}</em>}
                  {row.setBy && <small>set by {row.setBy}</small>}
                </li>
              ))}
            </ol>
          )}
          <p className="sr-help">Old rates are never changed or deleted, so past payroll can always be checked.</p>
        </section>
        {error && <div className="sr-alert" role="alert">{error}</div>}
        <div className="sr-form-actions">
          <button type="button" className="ec-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="ec-btn ec-btn-solid" disabled={saving || !employee}>{saving ? "Saving…" : "Save new rate"}</button>
        </div>
      </form>
    </Modal>
  );
}

function ResignDialog({ employee, onClose, onSaved }) {
  const [endDate, setEndDate] = useState(today());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await apiRequest(`/payroll/employees/${employee.id}/resign`, { method: "POST", body: JSON.stringify({ endDate }) });
      onSaved(`${employee.fullName} marked as resigned.`);
    } catch (saveError) {
      setError(saveError?.message || "Could not update this employee.");
      setSaving(false);
    }
  };
  return (
    <Modal title={`Mark ${employee.fullName} as resigned`} onClose={onClose}>
      <form className="sr-form" onSubmit={submit}>
        <fieldset>
          <label className="sr-span-2">Last working day<input type="date" required min={employee.startDate} value={endDate} onChange={(event) => setEndDate(event.target.value)} autoFocus /></label>
          <p className="sr-help sr-span-2">They stay on record for final pay and the 13th month. You can reactivate them later if this was a mistake.</p>
        </fieldset>
        {error && <div className="sr-alert" role="alert">{error}</div>}
        <div className="sr-form-actions">
          <button type="button" className="ec-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="ec-btn ec-btn-solid" disabled={saving}>{saving ? "Saving…" : "Mark as resigned"}</button>
        </div>
      </form>
    </Modal>
  );
}
