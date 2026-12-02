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

const OVERALL = {
  healthy: { label: "All systems healthy", Icon: CheckCircle2 },
  degraded: { label: "Running, but needs attention", Icon: AlertTriangle },
  down: { label: "Something is down", Icon: XCircle },
};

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
  const overall = OVERALL[overallKey] || OVERALL.degraded;
  const OverallIcon = overall.Icon;
  const score = healthError ? 0 : health?.score ?? 0;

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

              <div className={`sh-bar-card sh-${overallKey}`} role="status">
                <div className="sh-bar-top">
                  <span className="sh-bar-title"><OverallIcon size={18} aria-hidden="true" /> {overall.label}</span>
                  <strong className="sh-score">{score}%</strong>
                </div>
                <div className="sh-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={score} aria-label="System health score">
                  <span className="sh-bar-fill" style={{ width: `${score}%` }} />
                </div>
                {healthError && <p className="sh-error">{healthError}</p>}
                {health && (
                  <p className="sh-meta">
                    Up for {formatUptime(health.uptimeSeconds)} · Database {health.databaseMs ?? "—"} ms · Memory {health.memory?.rssMb ?? "—"} MB · {health.environment}
                  </p>
                )}
              </div>

              <ul className="sh-checks">
                {(health?.checks || []).map((item) => (
                  <li key={item.key} className={`sh-check sh-check-${item.status}`}>
                    <span className="sh-dot" aria-hidden="true" />
                    <div>
                      <strong>{item.label}</strong>
                      <span>{item.detail}</span>
                    </div>
                    <em>{item.status === "ok" ? "OK" : item.status === "warn" ? "Check" : "Down"}</em>
                  </li>
                ))}
              </ul>

              <div className="nb-sheet">
                <div className="nb-sheet-title">
                  <h2>Cashier accounts</h2>
                  <span className="nb-sheet-note">{counts.active} active · {counts.disabled} disabled</span>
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
                  <div className="nb-empty"><strong>{loading ? "Loading accounts…" : "No cashier accounts yet"}</strong></div>
                ) : (
                  <ul className="nbe-rows">
                    {accounts.map((account) => (
                      <li key={account.id} className={`nbe-row${account.isActive ? "" : " is-disabled"}`}>
                        <div className="nbe-who">
                          <div className="nbe-main">
                            <strong className="nbe-name">{account.displayName}</strong>
                            <span className="nbe-chips">
                              <span className={`nbe-chip ${account.isActive ? "nbe-chip-on" : "nbe-chip-off"}`}>{account.isActive ? "Active" : "Disabled"}</span>
                            </span>
                          </div>
                        </div>
                        <div className="nbe-act">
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
              </div>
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
