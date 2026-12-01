import { useCallback, useEffect, useState } from "react";
import { apiRequest } from "../utils/api.js";
import { MANILA_TIMEZONE } from "../../shared/manilaDate.js";

const EVENT_LABELS = {
  attack_probe: "Attack attempt",
  invalid_token: "Fake sign-in token",
  login_failed: "Wrong password",
  cashier_switch_failed: "Wrong cashier password",
  account_locked: "Account locked",
  rate_limited: "Too many requests",
  unknown_route: "Hidden page scan",
  ip_blocked: "Address blocked",
  ip_unblocked: "Address unblocked",
  forbidden: "Owner-only action refused",
  data_export: "Report downloaded",
  login_success: "Signed in",
};
const DANGER_EVENTS = new Set(["attack_probe", "invalid_token", "account_locked", "ip_blocked", "rate_limited", "unknown_route"]);
const WARNING_EVENTS = new Set(["login_failed", "cashier_switch_failed", "forbidden"]);
const BLOCK_LENGTHS = [
  { value: "60", label: "1 hour" },
  { value: "1440", label: "1 day" },
  { value: "10080", label: "7 days" },
  { value: "43200", label: "30 days" },
  { value: "permanent", label: "Until I unblock it" },
];

function formatWhen(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("en-PH", {
    timeZone: MANILA_TIMEZONE,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function eventTone(type) {
  if (DANGER_EVENTS.has(type)) return "is-off";
  if (WARNING_EVENTS.has(type)) return "is-warn";
  return "is-ok";
}

export default function SecurityShieldPanel() {
  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState(null);
  const [busyIp, setBusyIp] = useState("");
  const [blockForm, setBlockForm] = useState({ ip: "", minutes: "1440" });
  const [showAllEvents, setShowAllEvents] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setOverview(await apiRequest("/security/overview"));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    apiRequest("/security/overview")
      .then((data) => {
        if (!cancelled) setOverview(data);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const unblock = async (ip) => {
    setBusyIp(ip);
    setFeedback(null);
    try {
      await apiRequest(`/security/blocks/${encodeURIComponent(ip)}`, { method: "DELETE" });
      setFeedback({ type: "success", message: `${ip} can use the system again.` });
      await load();
    } catch (err) {
      setFeedback({ type: "error", message: err.message });
    } finally {
      setBusyIp("");
    }
  };

  const block = async () => {
    const ip = blockForm.ip.trim();
    if (!ip) {
      setFeedback({ type: "error", message: "Type the address you want to block." });
      return;
    }
    setBusyIp(ip);
    setFeedback(null);
    try {
      await apiRequest("/security/blocks", {
        method: "POST",
        body: JSON.stringify({ ip, minutes: blockForm.minutes === "permanent" ? null : Number(blockForm.minutes) }),
      });
      setFeedback({ type: "success", message: `${ip} is now blocked.` });
      setBlockForm((current) => ({ ...current, ip: "" }));
      await load();
    } catch (err) {
      setFeedback({ type: "error", message: err.message });
    } finally {
      setBusyIp("");
    }
  };

  const activeBlocks = (overview?.blocks || []).filter((entry) => entry.active);
  const events = overview?.events || [];
  const visibleEvents = showAllEvents ? events : events.slice(0, 12);
  const last24h = overview?.last24h || {};
  const attacks24h = ["attack_probe", "invalid_token", "unknown_route", "rate_limited"].reduce((sum, key) => sum + (last24h[key] || 0), 0);

  return (
    <div className="st-shield">
      <h3>Attack protection</h3>
      {loading && !overview ? (
        <p className="st-empty">Checking security status…</p>
      ) : error ? (
        <p className="settings-password-feedback is-error" role="alert">
          Could not load security status ({error}).{" "}
          <button type="button" className="settings-secondary-button" onClick={load}>Try again</button>
        </p>
      ) : (
        <>
          {!overview.ready && (
            <p className="settings-password-feedback is-error" role="alert">
              The security tables are not installed yet. Run Update the database (migration 060) so blocks and the security log are saved.
            </p>
          )}
          <div className="st-row">
            <div className="st-row-text">
              <strong>
                Automatic blocking
                <span className={`st-pill ${overview.guardEnabled ? "is-ok" : "is-off"}`}>{overview.guardEnabled ? "On" : "Off"}</span>
              </strong>
              <p>
                Addresses that guess passwords, probe for hidden files, forge sign-in tokens or flood the server are blocked
                automatically, and each repeat block lasts longer.
              </p>
            </div>
            <div className="st-row-control">
              <button type="button" className="settings-secondary-button" onClick={load} disabled={loading}>
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </div>
          <div className="st-shield-stats" role="list" aria-label="Security in the last 24 hours">
            <div role="listitem"><strong>{activeBlocks.length}</strong><span>blocked now</span></div>
            <div role="listitem"><strong>{attacks24h}</strong><span>attacks stopped (24 h)</span></div>
            <div role="listitem"><strong>{last24h.login_failed || 0}</strong><span>wrong passwords (24 h)</span></div>
            <div role="listitem"><strong>{last24h.data_export || 0}</strong><span>reports downloaded (24 h)</span></div>
          </div>
          <p className="st-shield-note">
            Your address: <code>{overview.yourIp || "unknown"}</code>
            {overview.yourIpAllowlisted ? " (trusted, never blocked)" : overview.yourIpBlockable ? "" : " (local network, never blocked)"}
          </p>

          {feedback && (
            <p className={`settings-password-feedback is-${feedback.type}`} role={feedback.type === "error" ? "alert" : "status"}>
              {feedback.message}
            </p>
          )}

          <h3>Blocked addresses</h3>
          {activeBlocks.length === 0 ? (
            <p className="st-empty">No address is blocked right now.</p>
          ) : (
            activeBlocks.map((entry) => (
              <div key={entry.ip} className="st-row">
                <div className="st-row-text">
                  <strong>
                    <code>{entry.ip}</code>
                    <span className="st-pill is-off">{entry.isManual ? "Blocked by you" : `Offense #${entry.offenseCount}`}</span>
                  </strong>
                  <p>
                    {entry.reason}. {entry.blockedUntil ? `Blocked until ${formatWhen(entry.blockedUntil)}.` : "Blocked until you unblock it."}
                  </p>
                </div>
                <div className="st-row-control">
                  <button type="button" className="settings-secondary-button" disabled={busyIp === entry.ip} onClick={() => unblock(entry.ip)}>
                    {busyIp === entry.ip ? "Unblocking…" : "Unblock"}
                  </button>
                </div>
              </div>
            ))
          )}

          <div className="st-row">
            <div className="st-row-text">
              <label htmlFor="st-shield-ip">Block an address yourself</label>
              <p>Use this for an address you saw in the log below that you do not trust.</p>
            </div>
            <div className="st-row-control st-actions">
              <input
                id="st-shield-ip"
                className="st-shield-input"
                type="text"
                inputMode="decimal"
                placeholder="e.g. 203.0.113.7"
                maxLength={45}
                value={blockForm.ip}
                onChange={(event) => setBlockForm((current) => ({ ...current, ip: event.target.value }))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    block();
                  }
                }}
              />
              <select
                className="st-select st-shield-select"
                aria-label="How long to block"
                value={blockForm.minutes}
                onChange={(event) => setBlockForm((current) => ({ ...current, minutes: event.target.value }))}
              >
                {BLOCK_LENGTHS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <button type="button" className="settings-secondary-button is-danger" disabled={Boolean(busyIp)} onClick={block}>
                Block
              </button>
            </div>
          </div>

          <h3>Recent security events</h3>
          {events.length === 0 ? (
            <p className="st-empty">Nothing recorded yet.</p>
          ) : (
            <ul className="st-shield-events">
              {visibleEvents.map((event) => (
                <li key={event.id}>
                  <span className={`st-pill ${eventTone(event.type)}`}>{EVENT_LABELS[event.type] || event.type}</span>
                  <span className="st-shield-event-text">
                    {event.detail || event.path || ""}
                    {event.userName ? ` · ${event.userName}` : ""}
                  </span>
                  <span className="st-shield-event-meta">
                    <code>{event.ip}</code> · {formatWhen(event.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {events.length > 12 && (
            <button type="button" className="settings-secondary-button" onClick={() => setShowAllEvents((value) => !value)}>
              {showAllEvents ? "Show fewer" : `Show all ${events.length}`}
            </button>
          )}
        </>
      )}
    </div>
  );
}
