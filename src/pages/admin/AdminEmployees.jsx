import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, LogIn, Menu, Pencil, Power, RefreshCw, Search, ShieldOff, Trash2, UserCog, UserPlus, Users, X } from "lucide-react";
import Sidebar from "../../components/Sidebar.jsx";
import { useSidebar } from "../../context/useSidebar.jsx";
import { apiRequest } from "../../utils/api.js";
import "../../assets/css/admin/MenuNotebook.css";
import "../../assets/css/admin/EmployeeNotebook.css";
import "../../assets/css/sidebar.css";
import "../../assets/css/sidebar-collapse.css";
import { dateTimeFormat } from "../../../shared/intlCache.js";

const MIN_PASSWORD = 6;
const MOBILE_QUERY = "(max-width: 800px)";
const STATUS_TABS = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "disabled", label: "Disabled" },
];

function niceDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return dateTimeFormat("en-PH", { month: "short", day: "numeric", year: "numeric", timeZone: "Asia/Manila" }).format(date);
}

function initials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  const letters = parts.length === 1 ? parts[0].slice(0, 2) : `${parts[0][0]}${parts[parts.length - 1][0]}`;
  return letters.toUpperCase();
}

export default function AdminEmployees() {
  const { sidebarCollapsed, toggleSidebar } = useSidebar();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => typeof window !== "undefined" && window.matchMedia(MOBILE_QUERY).matches);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [statusTab, setStatusTab] = useState("all");
  const [search, setSearch] = useState("");
  const [dialog, setDialog] = useState(null); // { kind: "add" | "edit" | "password" | "toggle" | "delete", account }

  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const sync = () => setIsMobile(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await apiRequest("/auth/cashiers");
      setAccounts(Array.isArray(data) ? data : []);
    } catch (loadError) {
      setError(loadError?.message || "Could not load employee accounts.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const counts = useMemo(() => {
    const active = accounts.filter((account) => account.isActive).length;
    return { all: accounts.length, active, disabled: accounts.length - active };
  }, [accounts]);

  const needle = search.trim().toLowerCase();
  const visible = useMemo(() => accounts.filter((account) => {
    if (statusTab === "active" && !account.isActive) return false;
    if (statusTab === "disabled" && account.isActive) return false;
    return !needle || String(account.displayName || "").toLowerCase().includes(needle);
  }), [accounts, statusTab, needle]);

  const newest = useMemo(() => accounts.reduce((latest, account) => {
    const time = new Date(account.createdAt).getTime();
    return Number.isFinite(time) && (!latest || time > latest.time) ? { time, account } : latest;
  }, null), [accounts]);

  const done = (message) => {
    setDialog(null);
    setError("");
    setNotice(message);
    load();
  };

  const emptyTitle = error && !accounts.length
    ? "Couldn't load the accounts"
    : loading && !accounts.length
      ? "Loading accounts…"
      : accounts.length ? "No accounts match" : "No employee accounts yet";
  const emptyHelp = error && !accounts.length
    ? "Check that the API server is running, then press Refresh."
    : loading && !accounts.length
      ? "One moment."
      : accounts.length ? "Clear the search or pick another tab." : "Use Add employee to give a cashier their own sign-in.";
  const EmptyIcon = error && !accounts.length ? AlertTriangle : loading ? RefreshCw : Users;

  return (
    <div className={`admin-employees-page${sidebarCollapsed ? " sidebar-collapsed" : ""}${isMobile ? " is-mobile" : ""}${mobileNavOpen ? " mobile-nav-open" : ""}`}>
      {mobileNavOpen && <button type="button" className="aem-backdrop" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation" />}
      <Sidebar
        role="admin"
        activeTab="employees"
        sidebarCollapsed={sidebarCollapsed}
        onToggle={() => (isMobile ? setMobileNavOpen(false) : toggleSidebar())}
      />

      <main className="aem-main nb-main">
        <div className="nb-desk">
          <section className="nb-notebook" aria-label="Employee accounts">
            <div className="nb-spiral" aria-hidden="true" />

            <div className="nb-page">
              <header className="nb-head">
                <button type="button" className="nbe-menu" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation">
                  <Menu size={20} aria-hidden="true" />
                </button>
                <span className="nb-crest" aria-hidden="true">
                  <UserCog size={20} strokeWidth={2} />
                </span>
                <div className="nb-head-copy">
                  <h1>Employee management</h1>
                  <p>
                    The sign-in accounts your cashiers use on the POS.
                    <span className="nb-live">
                      <span className="nb-live-dot" aria-hidden="true" />
                      {counts.active} can sign in
                    </span>
                  </p>
                </div>
                <div className="nb-head-actions">
                  <button type="button" className="nb-btn" onClick={load} disabled={loading}>
                    <RefreshCw size={15} aria-hidden="true" className={loading ? "aem-spin" : ""} />
                    Refresh
                  </button>
                  <button type="button" className="nb-btn nb-btn-primary" onClick={() => setDialog({ kind: "add" })}>
                    <UserPlus size={15} aria-hidden="true" />
                    Add employee
                  </button>
                </div>
              </header>

              {notice && (
                <div className="nbe-banner ok" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>{notice}</span>
                  <button type="button" onClick={() => setNotice("")} aria-label="Dismiss message"><X size={15} aria-hidden="true" /></button>
                </div>
              )}
              {error && accounts.length > 0 && (
                <div className="nbe-banner warn" role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>Showing the last loaded list. The latest refresh failed: {error}</span>
                  <button type="button" onClick={load}><RefreshCw size={13} aria-hidden="true" /> Try again</button>
                </div>
              )}

              <div className="nb-toolbar">
                <div className="nb-tabs" role="group" aria-label="Show accounts">
                  {STATUS_TABS.map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      className={`nb-tab${statusTab === tab.key ? " is-active" : ""}`}
                      aria-pressed={statusTab === tab.key}
                      onClick={() => setStatusTab(tab.key)}
                    >
                      {tab.label}
                      <span className="nb-tab-count">{counts[tab.key]}</span>
                    </button>
                  ))}
                </div>
                <div className="nb-tools">
                  <label className="nb-field nb-search">
                    <Search aria-hidden="true" size={14} strokeWidth={2.2} />
                    <input
                      type="text"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Search by name"
                      aria-label="Search employee accounts"
                    />
                    {search && (
                      <button type="button" className="nb-search-clear" onClick={() => setSearch("")} aria-label="Clear search">
                        <X size={13} strokeWidth={2.2} aria-hidden="true" />
                      </button>
                    )}
                  </label>
                </div>
              </div>

              <div className="nb-sheet">
                <div className="nb-sheet-title">
                  <h2>Cashier accounts</h2>
                  <span className="nb-sheet-note">{visible.length} {visible.length === 1 ? "account" : "accounts"}</span>
                </div>

                {visible.length === 0 ? (
                  <div className="nb-empty" role={error && !accounts.length ? "alert" : "status"}>
                    <EmptyIcon size={30} aria-hidden="true" className={loading && !error ? "aem-spin" : ""} />
                    <strong>{emptyTitle}</strong>
                    <span>{emptyHelp}</span>
                  </div>
                ) : (
                  <ul className="nbe-rows">
                    {visible.map((account) => (
                      <li key={account.id} className={`nbe-row${account.isActive ? "" : " is-disabled"}`}>
                        <div className="nbe-who">
                          <span className="nbe-badge" aria-hidden="true">{initials(account.displayName)}</span>
                          <div className="nbe-main">
                            <strong className="nbe-name" title={account.displayName}>{account.displayName}</strong>
                            <span className="nbe-chips">
                              <span className={`nbe-chip ${account.isActive ? "nbe-chip-on" : "nbe-chip-off"}`}>{account.isActive ? "Active" : "Disabled"}</span>
                              <span className="nbe-login">signs in as staff</span>
                            </span>
                          </div>
                        </div>
                        <div className="nbe-date">
                          <strong>{niceDate(account.createdAt)}</strong>
                          <span>added</span>
                        </div>
                        <div className="nbe-date">
                          <strong>{niceDate(account.updatedAt)}</strong>
                          <span>last changed</span>
                        </div>
                        <div className="nbe-act">
                          <button type="button" className="nbe-act-btn" onClick={() => setDialog({ kind: "edit", account })} aria-label={`Rename ${account.displayName}`}>
                            <Pencil size={13} aria-hidden="true" /> Rename
                          </button>
                          <button type="button" className="nbe-act-btn" onClick={() => setDialog({ kind: "password", account })} aria-label={`Change password for ${account.displayName}`}>
                            <KeyRound size={13} aria-hidden="true" /> Password
                          </button>
                          <button
                            type="button"
                            className={`nbe-act-btn ${account.isActive ? "is-warn" : "is-ok"}`}
                            onClick={() => setDialog({ kind: "toggle", account })}
                            aria-label={`${account.isActive ? "Disable" : "Enable"} ${account.displayName}`}
                          >
                            <Power size={13} aria-hidden="true" /> {account.isActive ? "Disable" : "Enable"}
                          </button>
                          <button type="button" className="nb-trash" onClick={() => setDialog({ kind: "delete", account })} title="Delete account" aria-label={`Delete ${account.displayName}`}>
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>

          <aside className="nb-notes" aria-label="Employee account summary">
            <h2 className="nb-notes-title">At a glance</h2>
            <div className="nb-note nb-note-butter">
              <span className="nb-pin" aria-hidden="true" />
              <div className="nb-note-top"><Users size={15} aria-hidden="true" /> Accounts</div>
              <strong>{counts.all.toLocaleString()}</strong>
              <small>Cashier sign-ins on file</small>
            </div>
            <div className="nb-note nb-note-sage">
              <span className="nb-pin" aria-hidden="true" />
              <div className="nb-note-top"><CheckCircle2 size={15} aria-hidden="true" /> Can sign in</div>
              <strong>{counts.active.toLocaleString()}</strong>
              <small>Active right now</small>
            </div>
            <div className="nb-note nb-note-rose">
              <span className="nb-pin" aria-hidden="true" />
              <div className="nb-note-top"><ShieldOff size={15} aria-hidden="true" /> Disabled</div>
              <strong>{counts.disabled.toLocaleString()}</strong>
              <small>Blocked, history kept</small>
            </div>
            <div className="nb-note nb-note-peach">
              <span className="nb-pin" aria-hidden="true" />
              <div className="nb-note-top"><LogIn size={15} aria-hidden="true" /> How they sign in</div>
              <strong className="nbe-note-text">Username &ldquo;staff&rdquo;</strong>
              <small>Plus their own password. {newest ? `Newest: ${newest.account.displayName}` : "No accounts yet"}</small>
            </div>
          </aside>
        </div>
      </main>

      {dialog?.kind === "add" && <AccountForm onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.kind === "edit" && <AccountForm account={dialog.account} onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.kind === "password" && <PasswordForm account={dialog.account} onClose={() => setDialog(null)} onSaved={done} />}
      {(dialog?.kind === "toggle" || dialog?.kind === "delete") && (
        <ConfirmDialog kind={dialog.kind} account={dialog.account} onClose={() => setDialog(null)} onSaved={done} />
      )}
    </div>
  );
}

function IndexCard({ title, note, onClose, busy = false, children }) {
  const cardRef = useRef(null);
  const close = useCallback(() => { if (!busy) onClose(); }, [busy, onClose]);

  useEffect(() => {
    const previous = document.activeElement;
    const onKey = (event) => {
      if (event.key === "Escape") close();
      if (event.key !== "Tab" || !cardRef.current) return;
      const focusable = cardRef.current.querySelectorAll("button:not([disabled]), input:not([disabled])");
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [close]);

  return (
    <div className="nbe-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="nbe-card" ref={cardRef} role="dialog" aria-modal="true" aria-labelledby="nbe-card-title">
        <span className="nb-tape" aria-hidden="true" />
        <header className="nbe-card-head">
          <div>
            <h3 id="nbe-card-title">{title}</h3>
            {note && <p>{note}</p>}
          </div>
          <button type="button" className="nbe-close" onClick={close} disabled={busy} aria-label="Close"><X size={16} aria-hidden="true" /></button>
        </header>
        {children}
      </div>
    </div>
  );
}

export function AccountForm({ account, onClose, onSaved }) {
  const editing = Boolean(account);
  const [displayName, setDisplayName] = useState(account?.displayName || "");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event) => {
    event.preventDefault();
    const name = displayName.trim();
    if (name.length < 2) return setError("Enter a name with at least 2 characters.");
    if (editing && name === account.displayName) return setError("That's already the name. Type a new one or press Cancel.");
    if (!editing) {
      if (password.length < MIN_PASSWORD) return setError(`The password needs at least ${MIN_PASSWORD} characters.`);
      if (password !== confirm) return setError("The two passwords don't match. Type them again.");
    }
    setSaving(true);
    setError("");
    try {
      if (editing) {
        await apiRequest(`/auth/cashiers/${account.id}`, { method: "PUT", body: JSON.stringify({ displayName: name }) });
        onSaved(`Renamed to ${name}.`);
      } else {
        await apiRequest("/auth/cashiers", { method: "POST", body: JSON.stringify({ displayName: name, password }) });
        onSaved(`${name} was added. They sign in with the username "staff" and the password you set.`);
      }
    } catch (saveError) {
      setError(saveError?.message || "Could not save this account.");
      setSaving(false);
    }
  };

  return (
    <IndexCard
      title={editing ? `Rename ${account.displayName}` : "Add employee"}
      note={editing ? "The new name shows on the sign-in tiles and receipts." : "A new sign-in for the counter."}
      onClose={onClose}
      busy={saving}
    >
      <form className="nbe-form" onSubmit={submit} noValidate>
        <label className="nbe-label">
          Name
          <input className="nbe-input" maxLength={100} placeholder="e.g. Maria" value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoFocus />
          <small>Shown on the sign-in tiles and on receipts.</small>
        </label>
        {!editing && (
          <>
            <label className="nbe-label">
              Password
              <input className="nbe-input" type="password" maxLength={72} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              <small>At least {MIN_PASSWORD} characters, and different from every other cashier&apos;s.</small>
            </label>
            <label className="nbe-label">
              Type the password again
              <input className="nbe-input" type="password" maxLength={72} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </label>
          </>
        )}
        {error && <p className="nbe-error" role="alert">{error}</p>}
        <div className="nbe-card-actions">
          <button type="button" className="nb-btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" className="nb-btn nb-btn-primary" disabled={saving}>
            {saving ? "Saving…" : editing ? "Save name" : "Add employee"}
          </button>
        </div>
      </form>
    </IndexCard>
  );
}

export function PasswordForm({ account, onClose, onSaved }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event) => {
    event.preventDefault();
    if (password.length < MIN_PASSWORD) return setError(`The password needs at least ${MIN_PASSWORD} characters.`);
    if (password !== confirm) return setError("The two passwords don't match. Type them again.");
    setSaving(true);
    setError("");
    try {
      await apiRequest(`/auth/cashiers/${account.id}/password`, { method: "PUT", body: JSON.stringify({ password }) });
      onSaved(`Password changed for ${account.displayName}.`);
    } catch (saveError) {
      setError(saveError?.message || "Could not change the password.");
      setSaving(false);
    }
  };

  return (
    <IndexCard title="Change password" note={`For ${account.displayName}. Any open session signs out.`} onClose={onClose} busy={saving}>
      <form className="nbe-form" onSubmit={submit} noValidate>
        <label className="nbe-label">
          New password
          <input className="nbe-input" type="password" maxLength={72} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
          <small>At least {MIN_PASSWORD} characters, and different from every other cashier&apos;s.</small>
        </label>
        <label className="nbe-label">
          Type it again
          <input className="nbe-input" type="password" maxLength={72} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        {error && <p className="nbe-error" role="alert">{error}</p>}
        <div className="nbe-card-actions">
          <button type="button" className="nb-btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" className="nb-btn nb-btn-primary" disabled={saving}>{saving ? "Changing…" : "Change password"}</button>
        </div>
      </form>
    </IndexCard>
  );
}

export function ConfirmDialog({ kind, account, onClose, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isDelete = kind === "delete";
  const disabling = !isDelete && account.isActive;
  const name = account.displayName;

  const run = async () => {
    setBusy(true);
    setError("");
    try {
      if (isDelete) {
        await apiRequest(`/auth/cashiers/${account.id}`, { method: "DELETE" });
        onSaved(`${name} was deleted.`);
      } else {
        await apiRequest(`/auth/cashiers/${account.id}/toggle`, { method: "POST" });
        onSaved(disabling ? `${name} was disabled and can't sign in.` : `${name} was enabled and can sign in again.`);
      }
    } catch (runError) {
      setError(runError?.message || "That didn't go through. Try again.");
      setBusy(false);
    }
  };

  const title = isDelete ? `Delete ${name}?` : disabling ? `Disable ${name}?` : `Enable ${name}?`;
  const note = isDelete ? "This can't be undone." : disabling ? "You can enable it again later." : "They can sign in right away.";
  const body = isDelete
    ? "The account is removed for good. Accounts that already have sales, shifts or other records can't be deleted, so disable those instead and their history stays intact."
    : disabling
      ? "They won't be able to sign in, and any session open on this account signs out right away. Their sales and shift history stay as they are."
      : "They sign in again with the username “staff” and their current password.";
  const actionLabel = isDelete ? "Delete account" : disabling ? "Disable account" : "Enable account";

  return (
    <IndexCard title={title} note={note} onClose={onClose} busy={busy}>
      <div className="nbe-form">
        <p className="nbe-body">{body}</p>
        {error && <p className="nbe-error" role="alert">{error}</p>}
        <div className="nbe-card-actions">
          <button type="button" className="nb-btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className={`nb-btn ${isDelete || disabling ? "nbe-btn-danger" : "nb-btn-primary"}`} onClick={run} disabled={busy} autoFocus>
            {busy ? "Working…" : actionLabel}
          </button>
        </div>
      </div>
    </IndexCard>
  );
}
