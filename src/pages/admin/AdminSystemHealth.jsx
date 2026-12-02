import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, HeartPulse, KeyRound, Menu, Power, RefreshCw, UserPlus, XCircle } from "lucide-react";
import Sidebar from "../../components/Sidebar.jsx";
import { useSidebar } from "../../context/useSidebar.jsx";
import { apiRequest } from "../../utils/api.js";
import { AccountForm, ConfirmDialog, PasswordForm } from "./AdminEmployees.jsx";
import "../../assets/css/admin/MenuNotebook.css";
import "../../assets/css/admin/EmployeeNotebook.css";
import "../../assets/css/admin/SystemHealth.css";
import "../../assets/css/sidebar.css";
import "../../assets/css/sidebar-collapse.css";

const MOBILE_QUERY = "(max-width: 800px)";
const REFRESH_MS = 30000;

const OVERALL_ICON = { healthy: CheckCircle2, degraded: AlertTriangle, down: XCircle };
const STATUS_LABEL = { ok: "Good", warn: "Needs a look", fail: "Down" };
const PLACEHOLDER = Array.from({ length: 6 }, (_, index) => ({ key: `p${index}`, label: "Check", status: "idle" }));

// What to do about each check when it is not "ok". Plain words, no jargon.
const FIXES = {
  database: "Check that the MySQL service on Railway is running.",
  migrations: "Redeploy the API on Railway. It applies waiting updates before it starts.",
  cashiers: "Add or enable a cashier below so the POS can be used.",
  security: "Set IP_GUARD back to on in the Railway variables.",
  gcash: "Add PAYMONGO_SECRET_KEY and PAYMONGO_WEBHOOK_SECRET in Railway, then redeploy.",
  memory: "Restart the API service on Railway if this keeps climbing.",
};

function initials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (parts.length === 1 ? parts[0].slice(0, 2) : `${parts[0][0]}${parts[parts.length - 1][0]}`).toUpperCase();
}

function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export default function AdminSystemHealth() {
  const { sidebarCollapsed, toggleSidebar } = useSidebar();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => typeof window !== "undefined" && window.matchMedia(MOBILE_QUERY).matches);
  const [health, setHealth] = useState(null);
  const [healthError, setHealthError] = useState("");
  const [accounts, setAccounts] = useState([]);
  const [accountsError, setAccountsError] = useState("");
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState(null);

  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const sync = () => setIsMobile(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      setHealth(await apiRequest("/system/health"));
      setHealthError("");
    } catch (error) {
      setHealth(null);
      setHealthError(error?.message || "Could not reach the API.");
    }
  }, []);

  const loadAccounts = useCallback(async () => {
    try {
      const data = await apiRequest("/auth/cashiers");
      setAccounts(Array.isArray(data) ? data : []);
      setAccountsError("");
    } catch (error) {
      setAccountsError(error?.message || "Could not load cashier accounts.");
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    await Promise.all([loadHealth(), loadAccounts()]);
    setLoading(false);
  }, [loadHealth, loadAccounts]);

  useEffect(() => {
    const first = window.setTimeout(() => refresh(), 0);
    const timer = window.setInterval(() => loadHealth(), REFRESH_MS);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [refresh, loadHealth]);

  const done = (message) => {
    setDialog(null);
    setNotice(message);
    refresh();
  };

  const counts = useMemo(() => {
    const active = accounts.filter((account) => account.isActive).length;
    return { active, disabled: accounts.length - active };
  }, [accounts]);

  const overallKey = healthError ? "down" : health?.overall || "degraded";
  const OverallIcon = OVERALL_ICON[overallKey] || AlertTriangle;
  const score = healthError ? 0 : health?.score ?? 0;
  const checks = healthError ? [] : health?.checks || [];
  const okCount = checks.filter((item) => item.status === "ok").length;
  const attention = checks.filter((item) => item.status !== "ok");
  const verdict = healthError
    ? "Can't reach the system"
    : overallKey === "healthy"
      ? "Everything looks good"
      : overallKey === "down"
        ? "Something is down"
        : attention.length === 1 ? "Mostly good, one thing to fix" : "Mostly good, a few things to fix";

  return (
    <div className={`admin-employees-page${sidebarCollapsed ? " sidebar-collapsed" : ""}${isMobile ? " is-mobile" : ""}${mobileNavOpen ? " mobile-nav-open" : ""}`}>
      {mobileNavOpen && <button type="button" className="aem-backdrop" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation" />}
      <Sidebar
        role="admin"
        activeTab="system-health"
        sidebarCollapsed={sidebarCollapsed}
        onToggle={() => (isMobile ? setMobileNavOpen(false) : toggleSidebar())}
      />

      <main className="aem-main nb-main">
        <div className="nb-desk sh-desk">
          <section className="nb-notebook" aria-label="System health">
            <div className="nb-spiral" aria-hidden="true" />
            <div className="nb-page">
              <header className="nb-head">
                <button type="button" className="nbe-menu" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation">
                  <Menu size={20} aria-hidden="true" />
                </button>
                <span className="nb-crest" aria-hidden="true"><HeartPulse size={20} strokeWidth={2} /></span>
                <div className="nb-head-copy">
                  <h1>System health</h1>
                  <p>Is the online system running well? Checked every 30 seconds.</p>
                </div>
                <div className="nb-head-actions">
                  <button type="button" className="nb-btn" onClick={refresh} disabled={loading}>
                    <RefreshCw size={15} aria-hidden="true" className={loading ? "aem-spin" : ""} />
                    Refresh
                  </button>
                </div>
              </header>

              <section className={`sh-hero sh-${overallKey}`} role="status" aria-label="Overall health">
                <span className="nb-tape sh-tape" aria-hidden="true" />
                <div className="sh-hero-top">
                  <div className="sh-verdict">
                    <p className="sh-hand">{verdict}</p>
                    <p className="sh-count">
                      <OverallIcon size={16} aria-hidden="true" />
                      {healthError ? "The API did not answer." : `${okCount} of ${checks.length} checks passing`}
                    </p>
                  </div>
                  <div className="sh-score" aria-label={`Health score ${score} percent`}>
                    <strong>{score}</strong><span>%</span>
                  </div>
                </div>

                <div className="sh-rail" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={score} aria-label="System health score">
                  {(checks.length ? checks : PLACEHOLDER).map((item, index) => (
                    <span
                      key={item.key}
                      className={`sh-seg sh-seg-${item.status}`}
                      style={{ "--i": index }}
                      title={`${item.label}: ${STATUS_LABEL[item.status] || "Checking"}`}
                    />
                  ))}
                </div>

                {health && (
                  <dl className="sh-facts">
                    <div><dt>Online for</dt><dd>{formatUptime(health.uptimeSeconds)}</dd></div>
                    <div><dt>Database reply</dt><dd>{health.databaseMs ?? "—"} ms</dd></div>
                    <div><dt>Memory</dt><dd>{health.memory?.rssMb ?? "—"} MB</dd></div>
                    <div><dt>Running as</dt><dd>{health.environment}</dd></div>
                  </dl>
                )}
              </section>

              {attention.length > 0 && (
                <section className="sh-attention" aria-label="Things to fix">
                  <h2>To fix</h2>
                  <ul>
                    {attention.map((item) => (
                      <li key={item.key} className={`sh-attn-${item.status}`}>
                        <strong>{item.label}</strong>
                        <span>{FIXES[item.key] || item.detail}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="sh-section" aria-label="Checks">
                <h2 className="sh-h2">Checks</h2>
                <ul className="sh-ledger">
                  {checks.map((item) => (
                    <li key={item.key} className="sh-line">
                      <span className={`sh-dot sh-dot-${item.status}`} aria-hidden="true" />
                      <div className="sh-line-text">
                        <strong>{item.label}</strong>
                        <span>{item.detail}</span>
                      </div>
                      <span className="sh-leader" aria-hidden="true" />
                      <span className={`sh-pill sh-pill-${item.status}`}>{STATUS_LABEL[item.status]}</span>
                    </li>
                  ))}
                  {!checks.length && <li className="sh-empty">{loading ? "Running the checks…" : "No results yet. Press Refresh to try again."}</li>}
                </ul>
              </section>

              <section className="sh-section" aria-label="Cashier accounts">
                <div className="sh-roster-head">
                  <div>
                    <h2 className="sh-h2">Cashier accounts</h2>
                    <p className="sh-sub">{counts.active} can sign in, {counts.disabled} disabled</p>
                  </div>
                  <button type="button" className="nb-btn nb-btn-primary" onClick={() => setDialog({ kind: "add" })}>
                    <UserPlus size={15} aria-hidden="true" /> Add staff
                  </button>
                </div>

                {notice && (
                  <div className="nbe-banner ok" role="status">
                    <CheckCircle2 size={16} aria-hidden="true" />
                    <span>{notice}</span>
                    <button type="button" onClick={() => setNotice("")} aria-label="Dismiss message">×</button>
                  </div>
                )}
                {accountsError && <div className="nbe-banner warn" role="alert"><AlertTriangle size={16} aria-hidden="true" /><span>{accountsError}</span></div>}

                {accounts.length === 0 && !accountsError ? (
                  <p className="sh-empty">{loading ? "Loading accounts…" : "No cashier accounts yet. Add staff to give someone a POS sign-in."}</p>
                ) : (
                  <ul className="sh-roster">
                    {accounts.map((account) => (
                      <li key={account.id} className={`sh-person${account.isActive ? "" : " is-off"}`}>
                        <span className="sh-avatar" aria-hidden="true">{initials(account.displayName)}</span>
                        <div className="sh-person-main">
                          <strong title={account.displayName}>{account.displayName}</strong>
                          <span className={`nbe-chip ${account.isActive ? "nbe-chip-on" : "nbe-chip-off"}`}>{account.isActive ? "Active" : "Disabled"}</span>
                        </div>
                        <div className="sh-person-act">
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
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </section>
        </div>
      </main>

      {dialog?.kind === "add" && <AccountForm onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.kind === "password" && <PasswordForm account={dialog.account} onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.kind === "toggle" && <ConfirmDialog kind="toggle" account={dialog.account} onClose={() => setDialog(null)} onSaved={done} />}
    </div>
  );
}
