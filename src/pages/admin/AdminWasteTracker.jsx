import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Menu, RefreshCw, Trash2, Undo2, X } from "lucide-react";
import Sidebar from "../../components/Sidebar.jsx";
import LogWasteModal from "../../components/LogWasteModal.jsx";
import { useSidebar } from "../../context/useSidebar.jsx";
import { useInventory } from "../../context/InventoryContext.jsx";
import { WASTE_REASONS, formatWasteQty, getWasteReasonMeta } from "../../utils/wasteMeasurement.js";
import "../../assets/css/admin/MenuNotebook.css";
import "../../assets/css/admin/WasteNotebook.css";
import "../../assets/css/admin/AdminWasteTracker.css";
import "../../assets/css/admin/WasteMobileNotebook.css";
import "../../assets/css/sidebar.css";
import "../../assets/css/sidebar-collapse.css";
import WasteLanyard from "../../components/admin/WasteLanyard";
import { dateTimeFormat } from "../../../shared/intlCache.js";

const WASTE_SCOPES = [
  { key: "today", label: "Today", when: "today", empty: "today" },
  { key: "shift", label: "This shift", when: "during this shift", empty: "during this shift" },
  { key: "all", label: "All time", when: "in total", empty: "yet" },
];

function formatWasteDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return dateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

// Torn / shredded paper edges for the phone layout. Seeded so a given entry keeps the same
// edge on every render instead of re-rolling while the user types in the search blank.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashSeed(value) {
  let h = 2166136261;
  String(value).split("").forEach((ch) => { h = Math.imul(h ^ ch.charCodeAt(0), 16777619); });
  return h >>> 0;
}
function tornPolygon(rand, teeth, amp) {
  const top = [];
  const bottom = [];
  for (let i = 0; i <= teeth; i += 1) top.push(`${((i / teeth) * 100).toFixed(2)}% ${(rand() * amp).toFixed(1)}px`);
  for (let i = teeth; i >= 0; i -= 1) bottom.push(`${((i / teeth) * 100).toFixed(2)}% calc(100% - ${(rand() * amp).toFixed(1)}px)`);
  return `polygon(${top.concat(bottom).join(",")})`;
}
function slipPolygon(seed, shredded) {
  const rand = seeded(seed);
  const n = 30;
  const top = [];
  const bottom = [];
  for (let k = 0; k <= n; k += 1) top.push(`${((k / n) * 100).toFixed(2)}% ${(rand() * 4).toFixed(1)}px`);
  if (!shredded) {
    for (let k = n; k >= 0; k -= 1) bottom.push(`${((k / n) * 100).toFixed(2)}% calc(100% - ${(rand() * 7).toFixed(1)}px)`);
  } else {
    let x = 100;
    while (x > 0) {
      const w = 3 + rand() * 3.5;
      const h = 4 + rand() * 20;
      bottom.push(`${x.toFixed(2)}% calc(100% - ${h.toFixed(0)}px)`, `${Math.max(0, x - w).toFixed(2)}% calc(100% - ${(h + rand() * 3 - 1.5).toFixed(0)}px)`);
      x -= w;
    }
    bottom.push("0 calc(100% - 8px)");
  }
  return `polygon(${top.concat(bottom).join(",")})`;
}
function shreddedPageEdge() {
  const rand = seeded(7);
  const points = ["0 -24px", "100% -24px"];
  let x = 100;
  while (x > 0) {
    const w = 2 + rand() * 3.4;
    const h = 6 + rand() * 30;
    points.push(`${x.toFixed(2)}% calc(100% - ${h.toFixed(0)}px)`, `${Math.max(0, x - w).toFixed(2)}% calc(100% - ${(h + rand() * 3 - 1.5).toFixed(0)}px)`);
    x -= w;
  }
  return `polygon(${points.join(",")})`;
}
const PAGE_EDGE = shreddedPageEdge();
// Reason -> tape colour. Unknown (legacy) reasons fall back to the lilac tape.
const REASON_TAPES = ["wm-tape-sage", "wm-tape-butter", "wm-tape-peach", "wm-tape-rose"];
function reasonTapeClass(value) {
  const index = WASTE_REASONS.findIndex((reason) => reason.value === value);
  return index < 0 ? "wm-tape-lilac" : REASON_TAPES[index % REASON_TAPES.length];
}

function AdminWasteTracker() {
  const { sidebarCollapsed, toggleSidebar } = useSidebar();
  const {
    wasteLogs = [],
    wasteLogsLoading = false,
    wasteLogsError = "",
    fetchWasteLogs,
    reverseWasteLog,
  } = useInventory() || {};
  const [scope, setScope] = useState("today");
  const [search, setSearch] = useState("");
  const [reasonFilter, setReasonFilter] = useState("all");
  const [showWasteModal, setShowWasteModal] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 800px)").matches,
  );
  const [successMessage, setSuccessMessage] = useState("");
  const [undoTarget, setUndoTarget] = useState(null);
  const [undoReason, setUndoReason] = useState("");
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState("");

  useEffect(() => {
    const query = window.matchMedia("(max-width: 800px)");
    const sync = () => setIsMobile(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const refreshLogs = useCallback(async () => {
    if (!fetchWasteLogs) return;
    try {
      await fetchWasteLogs({ scope, limit: 100, allPages: true });
    } catch (error) {
      console.warn("Could not refresh waste tracker:", error?.message || error);
    }
  }, [fetchWasteLogs, scope]);

  useEffect(() => {
    refreshLogs();
  }, [refreshLogs]);

  const activeWasteLogs = useMemo(
    () => wasteLogs.filter((entry) => !entry.isReversed),
    [wasteLogs],
  );
  const totalLoss = useMemo(
    () => activeWasteLogs.reduce((total, entry) => total + Number(entry.wasteValue || 0), 0),
    [activeWasteLogs],
  );
  const topWastedItems = useMemo(() => {
    const totals = new Map();
    activeWasteLogs.forEach((entry) => {
      const name = String(entry.itemName || "Unknown ingredient");
      const current = totals.get(name) || { name, quantity: 0, value: 0, events: 0, unit: entry.unit || "" };
      current.quantity += Number(entry.deductedQuantity || 0);
      current.value += Number(entry.wasteValue || 0);
      current.events += 1;
      totals.set(name, current);
    });
    return Array.from(totals.values())
      .sort((a, b) => b.events - a.events || b.value - a.value || a.name.localeCompare(b.name))
      .slice(0, 5);
  }, [activeWasteLogs]);
  const filteredLogs = useMemo(() => {
    const query = search.trim().toLowerCase();
    const byReason = reasonFilter === "all"
      ? wasteLogs
      : wasteLogs.filter((entry) => entry.wasteReason === reasonFilter);
    if (!query) return byReason;
    return byReason.filter((entry) => [
      entry.itemName,
      entry.actor,
      entry.note,
      getWasteReasonMeta(entry.wasteReason).label,
    ].some((value) => String(value || "").toLowerCase().includes(query)));
  }, [search, reasonFilter, wasteLogs]);

  const reversedCount = wasteLogs.length - activeWasteLogs.length;
  const scopeMeta = WASTE_SCOPES.find((entry) => entry.key === scope) || WASTE_SCOPES[0];
  const isFiltering = Boolean(search.trim()) || reasonFilter !== "all";

  const handleWasteSuccess = () => {
    setSuccessMessage("Waste logged. The amount was taken out of stock.");
    refreshLogs();
  };

  const openUndo = (entry) => {
    setUndoTarget(entry.id);
    setUndoReason("");
    setUndoError("");
  };
  const closeUndo = () => {
    setUndoTarget(null);
    setUndoReason("");
    setUndoError("");
  };
  const submitUndo = async (event, entry) => {
    event.preventDefault();
    const reason = undoReason.trim();
    if (reason.length < 3) {
      setUndoError("Write a short reason (at least 3 characters).");
      return;
    }
    if (!reverseWasteLog) {
      setUndoError("Undo is not available right now. Refresh the page and try again.");
      return;
    }
    setUndoBusy(true);
    setUndoError("");
    try {
      await reverseWasteLog(entry.id, reason);
      setSuccessMessage(`Undone. ${formatWasteQty(entry.deductedQuantity, entry.unit)} of ${entry.itemName || "the ingredient"} went back into stock.`);
      closeUndo();
      await refreshLogs();
    } catch (error) {
      setUndoError(error?.message || "Could not undo this entry. Please try again.");
    } finally {
      setUndoBusy(false);
    }
  };

  const emptyTitle = wasteLogsError
    ? "Could not load the waste log"
    : wasteLogsLoading
      ? "Loading entries…"
      : isFiltering
        ? "No entries match"
        : scope === "all" ? "Nothing has been logged yet" : `Nothing logged ${scopeMeta.empty}`;
  const emptyHelp = wasteLogsError
    ? "Check your connection, then press Refresh."
    : isFiltering
      ? "Clear the search or pick another reason."
      : "Use Log waste when something is spilled, expires or gets spoiled. Staff entries show up here too.";
  const topItem = topWastedItems[0];

  const wasteBlanks = (
    <>
      <div className="wm-blank wm-blank-first">
        <label htmlFor="wm-search">looking for</label>
        <input id="wm-search" type="text" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="ingredient or person" />
      </div>
      <div className="wm-blank">
        <label htmlFor="wm-reason">reason</label>
        <select id="wm-reason" value={reasonFilter} onChange={(event) => setReasonFilter(event.target.value)}>
          <option value="all">all reasons</option>
          {WASTE_REASONS.map((reason) => (
            <option key={reason.value} value={reason.value}>{reason.label}</option>
          ))}
        </select>
      </div>
    </>
  );

  // Desktop right side: a draggable pink ribbon lanyard with three sticky notes.
  const wasteLanyard = (
    <WasteLanyard
      entries={activeWasteLogs.length}
      lostTotal={totalLoss}
      topName={topItem ? topItem.name : ""}
      topEvents={topItem ? topItem.events : 0}
      takenBack={reversedCount}
    />
  );

  const wasteLogBody = filteredLogs.length === 0 ? (
            <div className="wm-empty" role={wasteLogsError ? "alert" : "status"}>
              <svg viewBox="0 0 84 64" aria-hidden="true">
                <path d="M42 60V30" fill="none" stroke="#4d7a55" strokeWidth="3" strokeLinecap="round" />
                <path d="M42 36C28 38 20 28 20 16c14-1 22 7 22 20Z" fill="#cfe2c4" stroke="#4d7a55" strokeWidth="2.4" strokeLinejoin="round" />
                <path d="M42 30c0-12 7-20 20-20 1 12-7 21-20 20Z" fill="#e1eed6" stroke="#4d7a55" strokeWidth="2.4" strokeLinejoin="round" />
                <path d="M26 61h32" stroke="#a8651f" strokeWidth="3" strokeLinecap="round" />
              </svg>
              <strong>{emptyTitle}</strong>
              <span>{emptyHelp}</span>
              {wasteLogsError
                ? <button type="button" className="wm-link" onClick={refreshLogs}>Refresh</button>
                : isFiltering
                  ? <button type="button" className="wm-link" onClick={() => { setSearch(""); setReasonFilter("all"); }}>Clear filters</button>
                  : <button type="button" className="wm-link" onClick={() => setShowWasteModal(true)}>Log waste</button>}
            </div>
          ) : (
            <ul className="wm-entries">
              {filteredLogs.map((entry, index) => {
                const reason = getWasteReasonMeta(entry.wasteReason);
                const isUndoing = undoTarget === entry.id;
                return (
                  <li key={entry.id} className={`wm-entry${entry.isReversed ? " is-undone" : ""}`}>
                    <span className={`wm-reason ${reasonTapeClass(entry.wasteReason)}`}>{reason.label}</span>
                    <div className="wm-slip" style={{ clipPath: slipPolygon(hashSeed(entry.id), index % 2 === 1) }}>
                      <div className="wm-e1">
                        <strong title={entry.itemName}>{entry.itemName || "Unknown ingredient"}</strong>
                        <span className="wm-qty">{formatWasteQty(entry.deductedQuantity, entry.unit)}</span>
                      </div>
                      <div className="wm-e2">
                        {entry.isReversed && <span className="wm-stamp">undone</span>}
                        <span className="wm-cost"><small>cost</small>₱{Number(entry.wasteValue || 0).toFixed(2)}</span>
                      </div>
                      {entry.note && <span className="wm-note">“{entry.note}”</span>}
                      <div className="wm-e3">
                        <span className="wm-when">{formatWasteDateTime(entry.timestamp)} · by {entry.actor || "Staff"}</span>
                        {!entry.isReversed && (
                          <button
                            type="button"
                            className="wm-undo"
                            onClick={() => (isUndoing ? closeUndo() : openUndo(entry))}
                            aria-expanded={isUndoing}
                            aria-label={`Undo waste entry for ${entry.itemName || "ingredient"}`}
                          >
                            <Undo2 size={13} aria-hidden="true" />Undo
                          </button>
                        )}
                      </div>
                      {isUndoing && (
                        <form className="wm-undo-form" onSubmit={(event) => submitUndo(event, entry)}>
                          <p>Why are you undoing this? The stock goes back in and the cost is reversed.</p>
                          <div className="wm-blank">
                            <input
                              autoFocus
                              type="text"
                              value={undoReason}
                              maxLength={255}
                              onChange={(event) => setUndoReason(event.target.value)}
                              placeholder="e.g. wrong item"
                              aria-label="Reason for undoing"
                            />
                          </div>
                          <div className="wm-undo-actions">
                            <button type="submit" className="wm-pill" disabled={undoBusy}>{undoBusy ? "Undoing…" : "Undo entry"}</button>
                            <button type="button" className="wm-undo wm-undo-plain" onClick={closeUndo} disabled={undoBusy}>Keep it</button>
                          </div>
                          {undoError && <p className="wm-undo-error" role="alert">{undoError}</p>}
                        </form>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          );

  const mobileMain = (
    <main className="awt-main wm-main">
      <div className="wm-sheet">
        <div className="wm-page" style={{ clipPath: PAGE_EDGE }}>
          <div className="wm-bar">
            <button type="button" className="wm-icon-btn" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation">
              <Menu size={21} aria-hidden="true" />
            </button>
            <button type="button" className="wm-icon-btn" onClick={refreshLogs} disabled={wasteLogsLoading} aria-label="Refresh entries">
              <RefreshCw size={20} aria-hidden="true" className={wasteLogsLoading ? "is-spinning" : ""} />
            </button>
          </div>

          <header className="wm-title">
            <h1>Waste and spoilage</h1>
            <p>Everything thrown away or spoiled, and what it cost you.</p>
            <div className="wm-live"><i aria-hidden="true" />{activeWasteLogs.length} {activeWasteLogs.length === 1 ? "entry" : "entries"} {scopeMeta.when}</div>
          </header>

          {successMessage && (
            <div className="wm-banner is-ok" role="status">
              <CheckCircle2 size={16} aria-hidden="true" />
              <span>{successMessage}</span>
              <button type="button" onClick={() => setSuccessMessage("")} aria-label="Dismiss message"><X size={15} aria-hidden="true" /></button>
            </div>
          )}
          {wasteLogsError && wasteLogs.length > 0 && (
            <div className="wm-banner is-warn" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>Showing the last saved list. The latest refresh failed: {wasteLogsError}</span>
              <button type="button" onClick={refreshLogs}>Try again</button>
            </div>
          )}

          <div className="wm-tabs" role="group" aria-label="Show entries from">
            {WASTE_SCOPES.map((entry) => (
              <button key={entry.key} type="button" aria-pressed={scope === entry.key} onClick={() => setScope(entry.key)}>{entry.label}</button>
            ))}
          </div>

          {wasteBlanks}

          <div className="wm-lanyard-band">
            <WasteLanyard
              compact
              entries={activeWasteLogs.length}
              lostTotal={totalLoss}
              topName={topItem ? topItem.name : ""}
              topEvents={topItem ? topItem.events : 0}
              takenBack={reversedCount}
            />
          </div>

          <div className="wm-log-head">
            <h2>Waste log</h2>
            <span>{filteredLogs.length} {filteredLogs.length === 1 ? "entry" : "entries"}</span>
          </div>

          {wasteLogBody}

          <div className="wm-fab-row">
            <button type="button" className="wm-fab" onClick={() => setShowWasteModal(true)}>
              <Trash2 size={18} aria-hidden="true" />Log waste
            </button>
          </div>
        </div>
      </div>
    </main>
  );

  return (
    <div className={`admin-waste-tracker-page${sidebarCollapsed ? " sidebar-collapsed" : ""}${isMobile ? " is-mobile" : ""}${mobileNavOpen ? " mobile-nav-open" : ""}`}>
      {mobileNavOpen && <button type="button" className="awt-backdrop" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation" />}
      <Sidebar
        role="admin"
        activeTab="wasteTracker"
        sidebarCollapsed={sidebarCollapsed}
        onToggle={() => (isMobile ? setMobileNavOpen(false) : toggleSidebar())}
      />

      {isMobile ? mobileMain : (
      <main className="awt-main nb-main wm-scope">
        <div className="nb-desk">
          <section className="nb-notebook" aria-label="Waste and spoilage log">
            <div className="nb-spiral" aria-hidden="true" />

            <div className="nb-page">
              <header className="nb-head">
                <button type="button" className="nbw-menu" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation">
                  <Menu size={20} aria-hidden="true" />
                </button>
                <span className="nb-crest" aria-hidden="true">
                  <Trash2 size={20} strokeWidth={2} />
                </span>
                <div className="nb-head-copy">
                  <h1>Waste and spoilage</h1>
                  <p>
                    Everything thrown away or spoiled, and what it cost you.
                    <span className="nb-live">
                      <span className="nb-live-dot" aria-hidden="true" />
                      {activeWasteLogs.length} {activeWasteLogs.length === 1 ? "entry" : "entries"} {scopeMeta.when}
                    </span>
                  </p>
                </div>
                <div className="nb-head-actions">
                  <button type="button" className="nb-btn" onClick={refreshLogs} disabled={wasteLogsLoading}>
                    <RefreshCw size={15} aria-hidden="true" className={wasteLogsLoading ? "is-spinning" : ""} />
                    Refresh
                  </button>
                  <button type="button" className="nb-btn nb-btn-primary" onClick={() => setShowWasteModal(true)}>
                    <Trash2 size={15} aria-hidden="true" />
                    Log waste
                  </button>
                </div>
              </header>

              {successMessage && (
                <div className="nbw-banner ok" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>{successMessage}</span>
                  <button type="button" onClick={() => setSuccessMessage("")} aria-label="Dismiss message"><X size={15} aria-hidden="true" /></button>
                </div>
              )}
              {wasteLogsError && wasteLogs.length > 0 && (
                <div className="nbw-banner warn" role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>Showing the last saved list. The latest refresh failed: {wasteLogsError}</span>
                  <button type="button" onClick={refreshLogs}><RefreshCw size={13} aria-hidden="true" /> Try again</button>
                </div>
              )}

              <div className="nb-toolbar">
                <div className="nb-tabs" role="group" aria-label="Show entries from">
                  {WASTE_SCOPES.map((entry) => (
                    <button
                      key={entry.key}
                      type="button"
                      className={`nb-tab${scope === entry.key ? " is-active" : ""}`}
                      aria-pressed={scope === entry.key}
                      onClick={() => setScope(entry.key)}
                    >
                      {entry.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="nb-sheet wm-desk-sheet">
                <div className="wm-filter-row">{wasteBlanks}</div>
                <div className="wm-desk-grid">
                  <section aria-label="Waste log">
                    <div className="wm-log-head">
                      <h2>Waste log</h2>
                      <span>{filteredLogs.length} {filteredLogs.length === 1 ? "entry" : "entries"}</span>
                    </div>
                    {wasteLogBody}
                  </section>
                  <aside className="wm-desk-side" aria-label="Waste summary">{wasteLanyard}</aside>
                </div>
              </div>
            </div>
          </section>
        </div>
      </main>
      )}

      <LogWasteModal
        isOpen={showWasteModal}
        onClose={() => setShowWasteModal(false)}
        onSuccess={handleWasteSuccess}
      />
    </div>
  );
}

export default AdminWasteTracker;
