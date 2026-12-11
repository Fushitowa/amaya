import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import {
  Calendar,
  Scale,
  TrendingUp,
  AlertCircle,
  CheckCircle2,
  BookOpen,
  ArrowLeftRight,
  PlusCircle,
  Wallet,
  X,
  Lock,
  Download,
  Search,
  Menu,
  Receipt,
  Wrench,
} from "lucide-react";
import { apiRequest } from "../utils/api.js";
import { peso, round2, manilaToday } from "../utils/financeFormat.js";
import MonthClosePanel from "./admin/finances/MonthClosePanel.jsx";
import ProfitReportTabView from "./admin/finances/ProfitReportTabView.jsx";
import ReconTabView from "./admin/finances/ReconTabView.jsx";
import ReverseDialog from "./admin/finances/ReverseDialog.jsx";
import FinanceActionDialog from "./admin/finances/FinanceActionDialog.jsx";
import { downloadCsv } from "../utils/financeCsv.js";
import { reconRows, journalRows, profitReportRows, cashFlowRows, balanceSheetRows } from "../utils/financeExport.js";
import { useNetIncomePin } from "../hooks/useNetIncomePin.js";
import NetIncomePinModal from "./NetIncomePinModal.jsx";
import { FIN_TABS, FIN_ACTIONS, entryTypeLabel } from "../config/financeLabels.js";

import { BalanceSheetTabView, CashFlowTabView, JournalAuditTabView } from "./admin/finances/FinancialStatementTabs.jsx";
import "../assets/css/admin/FinancialManagement.css";
import "../assets/css/admin/FinanceCenter.css";

const FIN_TAB_ICONS = [
  ["recon", Calendar],
  ["pnl", TrendingUp],
  ["cashflow", Wallet],
  ["balancesheet", Scale],
  ["journal", BookOpen],
];

const LIQUID_ACCOUNT_CODES_LIST = ["1010", "1020", "1030", "1040"];

// Fallback used until the chart of accounts has loaded.
const LIQUID_ACCOUNT_OPTIONS = [
  { code: "1010", label: "1010 - Cash Drawer (Counter 1)" },
  { code: "1020", label: "1020 - GCash Official Wallet" },
  { code: "1030", label: "1030 - Store Bank Account" },
  { code: "1040", label: "1040 - Owner Capital Reserve" },
];

// USAR order: labor, controllable expenses, then occupancy.

export default function FinancialReconciliationCenter({ onOpenNav } = {}) {
  const netIncomePin = useNetIncomePin();
  const [activeTab, setActiveTab] = useState("recon"); // 'recon', 'pnl', 'cashflow', 'balancesheet', 'journal'
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Filters & Pagination
  const [showCodes, setShowCodes] = useState(false);
  const [drawerThresholds, setDrawerThresholds] = useState({ ok: 50, review: 200 });
  const [limitsLoaded, setLimitsLoaded] = useState(false);
  const [monthCloseOpen, setMonthCloseOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Journal search: the text box updates `journalSearchInput` at once; `journalSearch` follows after a short pause.
  const [journalSearchInput, setJournalSearchInput] = useState("");
  const [journalSearch, setJournalSearch] = useState("");
  const [journalType, setJournalType] = useState("");
  const [journalMin, setJournalMin] = useState("");
  const [journalMax, setJournalMax] = useState("");
  // Account codes (1010, 6120...) are for accountants; plain names are shown unless asked for.
  const withCode = (code, text) => (showCodes ? `${code} - ${text}` : text);
  const [asOfDate, setAsOfDate] = useState("");
  const [tabLoaded, setTabLoaded] = useState({});
  const [reloadTick, setReloadTick] = useState(0);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [reconPage, setReconPage] = useState(1);
  const [reconTotal, setReconTotal] = useState(0);
  const [journalPage, setJournalPage] = useState(1);
  const [journalTotal, setJournalTotal] = useState(0);

  // Data states
  const [coaAccounts, setCoaAccounts] = useState([]);
  const [openPayables, setOpenPayables] = useState([]);
  const [payablesTotals, setPayablesTotals] = useState({
    unpaidAp2010: 0,
    unpaidTax2030: 0,
    glAp2010Balance: 0,
    glTax2030Balance: 0,
  });
  const [reconData, setReconData] = useState([]);
  const [pnlData, setPnlData] = useState(null);
  const [cfData, setCfData] = useState(null);
  const [bsData, setBsData] = useState(null);
  const [journalData, setJournalData] = useState([]);

  // Reversal & Action Modals
  const [reverseTarget, setReverseTarget] = useState(null);
  const [reverseReason, setReverseReason] = useState("");

  const isMountedRef = useRef(true);
  const reverseReasonRef = useRef(null);
  const actionDialogRef = useRef(null);
  // The reverse dialog keeps its own submit/error state so it never mixes with the money pop-ups.
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState(null);
  const [formErrorField, setFormErrorField] = useState(null);

  const openActionModal = (mode, opts = {}) => actionDialogRef.current?.open(mode, opts);

  const focusReverseReason = () => {
    window.requestAnimationFrame(() => reverseReasonRef.current?.focus());
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setJournalSearch((prev) => {
        const next = journalSearchInput.trim();
        return prev === next ? prev : next;
      });
      setJournalPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [journalSearchInput]);

  const journalFilterParams = useMemo(() => ({
    q: journalSearch,
    type: journalType,
    minAmount: journalMin,
    maxAmount: journalMax,
  }), [journalSearch, journalType, journalMin, journalMax]);

  const buildDateParams = useCallback((extra = {}) => {
    const params = new URLSearchParams();
    if (fromDate) params.set("from", fromDate);
    if (toDate) params.set("to", toDate);
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    return qs ? `?${qs}` : "";
  }, [fromDate, toDate]);

  const loadMeta = useCallback(async () => {
    try {
      const [accRes, payRes, limitsRes] = await Promise.all([
        apiRequest("/finances/accounts"),
        apiRequest("/finances/payables?status=open"),
        apiRequest("/finances/drawer-thresholds").catch(() => null),
      ]);
      if (!isMountedRef.current) return;
      if (Array.isArray(accRes?.accounts)) {
        setCoaAccounts(accRes.accounts);
      }
      if (Array.isArray(payRes?.items)) {
        setOpenPayables(payRes.items);
      }
      if (payRes?.totals) {
        setPayablesTotals(payRes.totals);
      }
      if (limitsRes && Number.isFinite(Number(limitsRes.ok)) && Number.isFinite(Number(limitsRes.review))) {
        setDrawerThresholds({ ok: Number(limitsRes.ok), review: Number(limitsRes.review) });
        setLimitsLoaded(true);
      }
    } catch {
      // ignore background refresh error; main tab loader surfaces connection errors
    }
  }, []);

  // One place loads the account list and open bills: on mount, and again after every change.
  useEffect(() => {
    const timer = window.setTimeout(loadMeta, 0);
    return () => window.clearTimeout(timer);
  }, [loadMeta]);

  useEffect(() => {
    let active = true;

    const loadTab = async () => {
      setLoading(true);
      setError(null);
      try {
        if (activeTab === "recon") {
          const res = await apiRequest(`/finances/reports/daily-reconciliation${buildDateParams({ page: reconPage, limit: 25 })}`, { headers: netIncomePin.financialHeaders });
          if (!active) return;
          setReconData(res.items || []);
          setReconTotal(Number(res.total || 0));
          // Never stay on a page that no longer exists (entries removed, filters narrowed).
          const lastReconPage = Math.max(1, Math.ceil(Number(res.total || 0) / 25));
          if (reconPage > lastReconPage) setReconPage(lastReconPage);
        } else if (activeTab === "pnl") {
          const res = await apiRequest(`/finances/reports/profit-and-loss${buildDateParams()}`, { headers: netIncomePin.financialHeaders });
          if (!active) return;
          setPnlData(res);
        } else if (activeTab === "cashflow") {
          const res = await apiRequest(`/finances/reports/cash-flow${buildDateParams()}`, { headers: netIncomePin.financialHeaders });
          if (!active) return;
          setCfData(res);
        } else if (activeTab === "balancesheet") {
          const res = await apiRequest(`/finances/reports/balance-sheet${asOfDate ? `?asOf=${encodeURIComponent(asOfDate)}` : ""}`, { headers: netIncomePin.financialHeaders });
          if (!active) return;
          setBsData(res);
        } else if (activeTab === "journal") {
          const res = await apiRequest(`/finances/journal-entries${buildDateParams({ page: journalPage, limit: 25, ...journalFilterParams })}`, { headers: netIncomePin.financialHeaders });
          if (!active) return;
          setJournalData(res.items || []);
          setJournalTotal(Number(res.total || 0));
          const lastJournalPage = Math.max(1, Math.ceil(Number(res.total || 0) / 25));
          if (journalPage > lastJournalPage) setJournalPage(lastJournalPage);
        }
      } catch (err) {
        if (!active) return;
        setError(err?.message || "Failed to load financial records.");
      } finally {
        if (active) {
          setLoading(false);
          setTabLoaded((prev) => (prev[activeTab] ? prev : { ...prev, [activeTab]: true }));
        }
      }
    };

    loadTab();
    const onExternalUpdate = () => {
      loadTab();
      loadMeta();
    };
    window.addEventListener("amaya:stock-mutated", onExternalUpdate);
    window.addEventListener("amaya:session-changed", onExternalUpdate);
    return () => {
      active = false;
      window.removeEventListener("amaya:stock-mutated", onExternalUpdate);
      window.removeEventListener("amaya:session-changed", onExternalUpdate);
    };
  }, [activeTab, buildDateParams, journalPage, reconPage, loadMeta, netIncomePin.financialHeaders, asOfDate, reloadTick, journalFilterParams]);

  // A tab's first load shows "Loading"; later refreshes keep the old figures on screen.
  const tabReady = !loading || Boolean(tabLoaded[activeTab]);

  const accountBalanceMap = useMemo(() => {
    const map = new Map();
    for (const acc of coaAccounts) {
      map.set(acc.accountCode, round2(acc.balance));
    }
    return map;
  }, [coaAccounts]);

  const liquidAccountOptions = useMemo(() => {
    const fromChart = LIQUID_ACCOUNT_CODES_LIST
      .map((code) => coaAccounts.find((a) => a.accountCode === code))
      .filter(Boolean)
      .map((a) => ({ code: a.accountCode, label: a.accountName }));
    return (fromChart.length ? fromChart : LIQUID_ACCOUNT_OPTIONS).map((opt) => ({
      ...opt,
      label: showCodes ? `${opt.code} - ${String(opt.label).replace(/^\d{4} - /, "")}` : String(opt.label).replace(/^\d{4} - /, ""),
    }));
  }, [coaAccounts, showCodes]);

  const grossEquip1510 = accountBalanceMap.get("1510") || 0;
  const accumDepr1520 = accountBalanceMap.get("1520") || 0;
  const equipmentNetBookValue = round2(Math.max(0, grossEquip1510 - accumDepr1520));

  const openAp2010Display = round2(Math.max(payablesTotals.unpaidAp2010 || 0, payablesTotals.glAp2010Balance || 0));
  const openTax2030Display = round2(Math.max(payablesTotals.unpaidTax2030 || 0, payablesTotals.glTax2030Balance || 0));
  const vatOwed2020 = round2(Math.max(0, accountBalanceMap.get("2020") || 0));

  const handleConfirmReverse = async (e) => {
    e.preventDefault();
    if (formSubmitting) return;
    if (!reverseTarget) return;
    const reason = reverseReason.trim();
    if (reason.length < 3) {
      setFormError("Please say why you are cancelling this (at least 3 characters).");
      setFormErrorField("reverseReason");
      focusReverseReason();
      return;
    }

    try {
      setFormSubmitting(true);
      setFormError(null);
      setFormErrorField(null);
      await apiRequest(`/finances/journal-entries/${reverseTarget.id}/reverse`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      setReverseTarget(null);
      setReverseReason("");
      setNotice(`Transaction ${reverseTarget.entryNumber} was cancelled. The original stays in the history.`);
      window.dispatchEvent(new Event("amaya:stock-mutated"));
    } catch (err) {
      setFormError(err?.message || "We could not cancel this. Please try again.");
      setFormErrorField("form");
    } finally {
      setFormSubmitting(false);
    }
  };

  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const stamp = manilaToday();
      if (activeTab === "recon") {
        downloadCsv(`daily-cash-stock-check-${stamp}.csv`, reconRows(reconData));
      } else if (activeTab === "pnl") {
        downloadCsv(`profit-report-${stamp}.csv`, profitReportRows(pnlData));
      } else if (activeTab === "cashflow") {
        downloadCsv(`money-in-and-out-${stamp}.csv`, cashFlowRows(cfData));
      } else if (activeTab === "balancesheet") {
        downloadCsv(`what-we-own-and-owe-${asOfDate || stamp}.csv`, balanceSheetRows(bsData));
      } else {
        // The whole filtered history, not just the page on screen (up to 5,000 entries).
        const all = [];
        for (let page = 1; page <= 50; page += 1) {
          const res = await apiRequest(`/finances/journal-entries${buildDateParams({ page, limit: 100, ...journalFilterParams })}`, { headers: netIncomePin.financialHeaders });
          all.push(...(res.items || []));
          if (all.length >= Number(res.total || 0) || !(res.items || []).length) break;
        }
        downloadCsv(`transaction-history-${stamp}.csv`, journalRows(all));
      }
      setNotice("Your CSV file was downloaded. Figures hidden by the Net Income PIN stay blank in it.");
    } catch (err) {
      setError(err?.message || "We could not make the file. Please try again.");
    } finally {
      setExporting(false);
    }
  };

  const handleTabKeyDown = (event) => {
    const order = ["recon", "pnl", "cashflow", "balancesheet", "journal"];
    const index = order.indexOf(activeTab);
    let next = null;
    if (event.key === "ArrowRight") next = order[(index + 1) % order.length];
    else if (event.key === "ArrowLeft") next = order[(index - 1 + order.length) % order.length];
    else if (event.key === "Home") next = order[0];
    else if (event.key === "End") next = order[order.length - 1];
    if (!next) return;
    event.preventDefault();
    setActiveTab(next);
    window.requestAnimationFrame(() => document.getElementById(`fin-tab-${next}`)?.focus());
  };

  const dateInvalid = Boolean(fromDate && toDate && fromDate > toDate);
  const reconMaxPage = Math.max(1, Math.ceil(reconTotal / 25));
  const journalMaxPage = Math.max(1, Math.ceil(journalTotal / 25));

  const runAction = (mode) => (mode === "close" ? setMonthCloseOpen(true) : openActionModal(mode));
  const recordActions = [
    { key: "opex", Icon: PlusCircle, label: FIN_ACTIONS.expense.label, hint: "Rent, supplies, utilities", mode: "opex" },
    { key: "equipment", Icon: Wrench, label: FIN_ACTIONS.equipment.label, hint: "Machines and tools that last years", term: FIN_ACTIONS.equipment.term, mode: "equipment" },
    { key: "wear", Icon: PlusCircle, label: FIN_ACTIONS.wear.label, hint: "Spread equipment cost over time", term: FIN_ACTIONS.wear.term, mode: "depreciation" },
    { key: "tax", Icon: PlusCircle, label: FIN_ACTIONS.tax.label, hint: "Record or set aside tax", term: FIN_ACTIONS.tax.term, mode: "income_tax" },
    { key: "vat", Icon: Receipt, label: FIN_ACTIONS.vat.label, hint: vatOwed2020 > 0 ? `${peso(vatOwed2020)} collected on orders` : "VAT collected on orders", term: FIN_ACTIONS.vat.term, mode: "vat" },
    { key: "close", Icon: Lock, label: "Close the Month", hint: "Lock the month's figures", mode: "close" },
  ];
  const ownerActions = [
    { key: "drawing", Icon: Wallet, label: FIN_ACTIONS.withdrawal.label, hint: "Take money out for yourself", term: FIN_ACTIONS.withdrawal.term, mode: "drawing" },
    { key: "capital", Icon: PlusCircle, label: FIN_ACTIONS.capital.label, hint: "Put your own money in", term: FIN_ACTIONS.capital.term, mode: "capital" },
    { key: "transfer", Icon: ArrowLeftRight, label: FIN_ACTIONS.transfer.label, hint: "Between cash, GCash and bank", term: FIN_ACTIONS.transfer.term, mode: "transfer" },
  ];
  return (
    <section className="lb-folio" aria-label="Money and Books">
      <aside className="lb-rail">
        <div className="lb-rail-head">
          {onOpenNav && (
            <button type="button" className="lb-menu-btn" onClick={onOpenNav} aria-label="Open navigation menu">
              <Menu size={20} aria-hidden="true" />
            </button>
          )}
          <h1>Money and Books</h1>
          <p>Where your money is, what you earned, what you owe, and every change along the way.</p>
        </div>

        {openAp2010Display > 0 && (
          <div className="lb-note">
            <span className="lb-note-label">Unpaid bills</span>
            <strong>{peso(openAp2010Display)}</strong>
            <button type="button" onClick={() => openActionModal("settle", { liabilityCode: "2010" })}>Pay now &rarr;</button>
          </div>
        )}

        <nav className="lb-rail-body" aria-label="Actions">
          <div className="lb-group">
            <h2>Record</h2>
            <ul>{recordActions.map(({ key, Icon, label, hint, term, mode }) => (
                <li key={key}>
                  <button type="button" className="lb-act" onClick={() => runAction(mode)} title={term}>
                    <span className="lb-act-icon"><Icon size={16} aria-hidden="true" /></span>
                    <span className="lb-act-text"><strong>{label}</strong><small>{hint}</small></span>
                  </button>
                </li>
              ))}</ul>
          </div>
          <div className="lb-group">
            <h2>Owner&apos;s money</h2>
            <ul>{ownerActions.map(({ key, Icon, label, hint, term, mode }) => (
                <li key={key}>
                  <button type="button" className="lb-act" onClick={() => runAction(mode)} title={term}>
                    <span className="lb-act-icon"><Icon size={16} aria-hidden="true" /></span>
                    <span className="lb-act-text"><strong>{label}</strong><small>{hint}</small></span>
                  </button>
                </li>
              ))}</ul>
          </div>
        </nav>

        <label className="lb-switch">
          <input type="checkbox" checked={showCodes} onChange={(e) => setShowCodes(e.target.checked)} />
          <span className="lb-switch-ui" aria-hidden="true" />
          <span className="lb-switch-text">Show account numbers<small>For accountants</small></span>
        </label>
      </aside>

      <div className="lb-main">
        <header className="lb-top">
          <div className="lb-tabs" role="tablist" aria-label="Money and Books sections" onKeyDown={handleTabKeyDown}>
            {FIN_TAB_ICONS.map(([key, Icon]) => (
              <button
                key={key}
                type="button"
                role="tab"
                id={`fin-tab-${key}`}
                aria-controls="fin-tabpanel"
                tabIndex={activeTab === key ? 0 : -1}
                aria-selected={activeTab === key}
                className={`lb-tab${activeTab === key ? " is-active" : ""}`}
                onClick={() => setActiveTab(key)}
                title={FIN_TABS[key].term}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{FIN_TABS[key].label}</span>
              </button>
            ))}
          </div>

          <div className="lb-tools">
            {activeTab === "balancesheet" ? (
              <div className="lb-period">
                <label htmlFor="fin-filter-asof">
                  <span>As of</span>
                  <input id="fin-filter-asof" type="date" max={manilaToday()} value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} />
                </label>
                {asOfDate && <button type="button" className="lb-link" onClick={() => setAsOfDate("")}>Today</button>}
              </div>
            ) : (
              <div className="lb-period">
                <label htmlFor="fin-filter-from">
                  <span>From</span>
                  <input
                    id="fin-filter-from"
                    type="date"
                    value={fromDate}
                    onChange={(e) => { setFromDate(e.target.value); setReconPage(1); setJournalPage(1); }}
                  />
                </label>
                <label htmlFor="fin-filter-to">
                  <span>To</span>
                  <input
                    id="fin-filter-to"
                    type="date"
                    value={toDate}
                    onChange={(e) => { setToDate(e.target.value); setReconPage(1); setJournalPage(1); }}
                  />
                </label>
                {(fromDate || toDate) && (
                  <button
                    type="button"
                    className="lb-link"
                    onClick={() => { setFromDate(""); setToDate(""); setReconPage(1); setJournalPage(1); }}
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
            <button type="button" className="lb-csv" disabled={exporting || !tabReady} onClick={handleExportCsv} aria-busy={exporting} title="Download this section as a CSV file">
              <Download size={15} aria-hidden="true" /> {exporting ? "Preparing…" : "CSV"}
            </button>
          </div>
        </header>

        <div className="lb-sheet" role="tabpanel" id="fin-tabpanel" aria-labelledby={`fin-tab-${activeTab}`}>
        {notice && (
          <div className="fin-banner is-success" role="status" aria-live="polite">
            <span>
              <CheckCircle2 size={15} aria-hidden="true" style={{ display: "inline", verticalAlign: "middle", marginRight: "6px" }} />
              {notice}
            </span>
            <button type="button" className="fin-banner-dismiss" onClick={() => setNotice(null)} aria-label="Dismiss notice">
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {dateInvalid && (
          <div className="fin-banner is-error" role="alert">
            <span>
              <AlertCircle size={15} aria-hidden="true" style={{ display: "inline", verticalAlign: "middle", marginRight: "6px" }} />
              The start date cannot be later than the end date.
            </span>
          </div>
        )}

        {loading && !tabReady && <div className="fin-loading-state">Loading financial records…</div>}
        {loading && tabReady && <div className="fin-loading-state" role="status" aria-live="polite">Refreshing…</div>}

        {error && (
          <div className="fin-banner is-error" role="alert">
            <span>
              <AlertCircle size={16} aria-hidden="true" style={{ display: "inline", verticalAlign: "middle", marginRight: "6px" }} />
              {error}
            </span>
            <button type="button" className="fin-inline-cta" onClick={() => setReloadTick((n) => n + 1)}>
              Try Again
            </button>
          </div>
        )}

        {/* TAB 1: DAILY CASH & STOCK CHECK */}
        {tabReady && activeTab === "recon" && (
          <ReconTabView
            key={limitsLoaded ? "limits-loaded" : "limits-default"}
            reconData={reconData}
            reconPage={reconPage}
            reconMaxPage={reconMaxPage}
            setReconPage={setReconPage}
            netIncomePin={netIncomePin}
            thresholds={drawerThresholds}
            onThresholdsSaved={setDrawerThresholds}
            fromDate={fromDate}
            toDate={toDate}
          />
        )}

        {/* TAB 2: PROFIT REPORT */}
        {tabReady && activeTab === "pnl" && pnlData && (
          <ProfitReportTabView
            pnlData={pnlData}
            netIncomePin={netIncomePin}
            withCode={withCode}
            openActionModal={openActionModal}
          />
        )}

        {/* TAB 3: CASH FLOW STATEMENT */}
        {tabReady && activeTab === "cashflow" && (
          <CashFlowTabView cfData={cfData} peso={peso} />
        )}

        {/* TAB 4: BALANCE SHEET */}
        {tabReady && activeTab === "balancesheet" && (
          <BalanceSheetTabView
            bsData={bsData}
            showCodes={showCodes}
            peso={peso}
            openActionModal={openActionModal}
            netIncomeUnlocked={netIncomePin.unlocked}
            onRequestNetIncome={() => netIncomePin.unlocked ? netIncomePin.lock() : netIncomePin.setModalOpen(true)}
          />
        )}

        {/* TAB 5: JOURNAL AUDIT */}
        {tabReady && activeTab === "journal" && (
          <>
          <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: ".5rem", marginBottom: ".6rem", flexWrap: "wrap" }}>
            {!netIncomePin.unlocked && (
              <span style={{ fontSize: "0.8rem", color: "#8b5e3c" }}>
                Amounts for withdrawals, owner's money, cost of goods and similar entries are hidden until you enter the Owner PIN.
              </span>
            )}
            <button type="button" className="net-income-gate-button" onClick={() => netIncomePin.unlocked ? netIncomePin.lock() : netIncomePin.setModalOpen(true)}>
              <Lock size={14} aria-hidden="true" /> {netIncomePin.unlocked ? "Hide amounts" : "Show amounts"}
            </button>
            {netIncomePin.unlocked && <button type="button" className="net-income-gate-button" onClick={() => netIncomePin.setModalOpen(true)}>Change PIN</button>}
          </div>
          <div className="lb-filters" role="search">
            <label className="lb-field lb-field--grow" htmlFor="fin-journal-search">
              <span>Search notes, references or numbers</span>
              <span className="lb-input-icon">
                <Search size={14} aria-hidden="true" />
                <input
                  id="fin-journal-search"
                  type="search"
                  className="fin-form-input"
                  maxLength={100}
                  value={journalSearchInput}
                  onChange={(e) => setJournalSearchInput(e.target.value)}
                  placeholder="For example: rent, receipt 1234"
                />
              </span>
            </label>
            <label className="lb-field" htmlFor="fin-journal-type">
              <span>What it was</span>
              <select
                id="fin-journal-type"
                className="fin-form-input"
                value={journalType}
                onChange={(e) => {
                  setJournalType(e.target.value);
                  setJournalPage(1);
                }}
              >
                <option value="">Everything</option>
                {["operating_expense", "ap_settlement", "income_tax", "equipment_purchase", "depreciation", "capital_injection", "owner_withdrawal", "account_transfer", "adjustment", "inventory_restock", "opening_balance", "void_reversal"].map((type) => (
                  <option key={type} value={type}>{entryTypeLabel(type)}</option>
                ))}
              </select>
            </label>
            {netIncomePin.unlocked && (
              <>
                <label className="lb-field" htmlFor="fin-journal-min">
                  <span>Amount from (₱)</span>
                  <input id="fin-journal-min" type="number" inputMode="decimal" min="0" step="0.01" className="fin-form-input fin-input-tabular" value={journalMin}
                    onChange={(e) => { setJournalMin(e.target.value); setJournalPage(1); }} />
                </label>
                <label className="lb-field" htmlFor="fin-journal-max">
                  <span>to (₱)</span>
                  <input id="fin-journal-max" type="number" inputMode="decimal" min="0" step="0.01" className="fin-form-input fin-input-tabular" value={journalMax}
                    onChange={(e) => { setJournalMax(e.target.value); setJournalPage(1); }} />
                </label>
              </>
            )}
            {(journalSearchInput || journalType || journalMin || journalMax) && (
              <button
                type="button"
                className="lb-link"
                onClick={() => {
                  setJournalSearchInput("");
                  setJournalSearch("");
                  setJournalType("");
                  setJournalMin("");
                  setJournalMax("");
                  setJournalPage(1);
                }}
              >
                Clear search
              </button>
            )}
          </div>
          <JournalAuditTabView
            journalData={journalData}
            showCodes={showCodes}
            journalPage={journalPage}
            journalMaxPage={journalMaxPage}
            setJournalPage={setJournalPage}
            peso={peso}
            onSelectReverse={(e) => {
              setReverseTarget(e);
              setReverseReason("");
              setFormError(null);
              setFormErrorField(null);
            }}
          />
          </>
        )}
        </div>
      </div>

      <FinanceActionDialog
        ref={actionDialogRef}
        coaAccounts={coaAccounts}
        openPayables={openPayables}
        payablesTotals={payablesTotals}
        liquidAccountOptions={liquidAccountOptions}
        withCode={withCode}
        netIncomePin={netIncomePin}
        pnlData={pnlData}
        onPnlRefreshed={setPnlData}
        buildDateParams={buildDateParams}
        grossEquip1510={grossEquip1510}
        equipmentNetBookValue={equipmentNetBookValue}
        openAp2010Display={openAp2010Display}
        openTax2030Display={openTax2030Display}
        vatOwed2020={vatOwed2020}
        onNotice={setNotice}
      />

      <ReverseDialog
        reverseTarget={reverseTarget}
        setReverseTarget={setReverseTarget}
        formSubmitting={formSubmitting}
        formError={formError}
        formErrorField={formErrorField}
        setFormError={setFormError}
        setFormErrorField={setFormErrorField}
        reverseReasonRef={reverseReasonRef}
        reverseReason={reverseReason}
        setReverseReason={setReverseReason}
        handleConfirmReverse={handleConfirmReverse}
      />
      <MonthClosePanel
        isOpen={monthCloseOpen}
        onClose={() => setMonthCloseOpen(false)}
        financialHeaders={netIncomePin.financialHeaders}
        unlocked={netIncomePin.unlocked}
        onRequestPin={() => {
          setMonthCloseOpen(false);
          netIncomePin.setModalOpen(true);
        }}
        onChanged={() => setReloadTick((n) => n + 1)}
      />
      <NetIncomePinModal
        open={netIncomePin.modalOpen}
        hasPin={netIncomePin.hasPin}
        onClose={() => netIncomePin.setModalOpen(false)}
        onUnlocked={(accessToken) => netIncomePin.unlock(accessToken)}
      />
    </section>
  );
}
