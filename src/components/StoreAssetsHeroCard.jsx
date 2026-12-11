import { memo, useEffect, useState, useCallback, useMemo, useRef } from "react";
import {
  Coins,
  Landmark,
  Smartphone,
  PiggyBank,
  Package,
  Coffee,
  PlusCircle,
  RefreshCw,
  Wallet,
  X,
  CheckCircle2,
  AlertCircle,
  ChevronDown,
  ArrowDownToLine,
  LockKeyhole,
} from "lucide-react";
import { apiRequest } from "../utils/api.js";
import { useNetIncomePin } from "../hooks/useNetIncomePin.js";
import NetIncomePinModal from "./NetIncomePinModal.jsx";
import { createClientRequestId } from "../utils/clientRequestId.js";
import "../assets/css/admin/FinancialManagement.css";
import "../assets/css/admin/WithdrawModal.css";
import "../assets/css/admin/StoreAssetsJournal.css";
import { dateTimeFormat, numberFormat } from "../../shared/intlCache.js";

function peso(val) {
  const num = Number(val || 0);
  return `₱${numberFormat("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(num)}`;
}

function getManilaDateOffset(daysAgo = 0) {
  const d = new Date(Date.now() - daysAgo * 86400000);
  return dateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

// The notebook's binding: a satin ribbon laced through three punched holes and tied in a bow.
function WithdrawRibbon() {
  return (
    <svg className="wd-binding" viewBox="0 0 560 100" aria-hidden="true" overflow="visible">
      <defs>
        <linearGradient id="wd-sat" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#f7cf85" /><stop offset=".45" stopColor="#e8a640" /><stop offset="1" stopColor="#bf7a22" /></linearGradient>
        <linearGradient id="wd-sat2" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#f2b858" /><stop offset="1" stopColor="#b9751c" /></linearGradient>
        <radialGradient id="wd-hole" cx=".5" cy=".4" r=".7"><stop offset="0" stopColor="#d9c2b3" /><stop offset="1" stopColor="#f0e1d6" /></radialGradient>
        <filter id="wd-drop" x="-10%" y="-10%" width="120%" height="140%"><feDropShadow dx="0" dy="2" stdDeviation="1.6" floodColor="#5a3b1e" floodOpacity=".28" /></filter>
      </defs>
      <g>
        <circle cx="130" cy="30" r="9" fill="url(#wd-hole)" stroke="#d3b9a9" />
        <circle cx="280" cy="30" r="9" fill="url(#wd-hole)" stroke="#d3b9a9" />
        <circle cx="430" cy="30" r="9" fill="url(#wd-hole)" stroke="#d3b9a9" />
      </g>
      <g filter="url(#wd-drop)">
        <rect x="-1200" y="25" width="1321" height="10" fill="url(#wd-sat)" />
        <rect x="139" y="25" width="124" height="10" fill="url(#wd-sat)" />
        <rect x="297" y="25" width="124" height="10" fill="url(#wd-sat)" />
        <rect x="439" y="25" width="1321" height="10" fill="url(#wd-sat)" />
        <path d="M121 25v10M139 25v10M421 25v10M439 25v10" stroke="#a8691c" strokeWidth="2" opacity=".55" />
      </g>
      <g className="wd-tails" filter="url(#wd-drop)">
        <path d="M278 30c-12-24-46-26-58-12-9 11 2 26 20 22 18-4 30-8 38-10z" fill="url(#wd-sat2)" />
        <path d="M282 30c12-24 46-26 58-12 9 11-2 26-20 22-18-4-30-8-38-10z" fill="url(#wd-sat2)" />
        <path d="M232 24c10-6 24-4 34 4M328 24c-10-6-24-4-34 4" stroke="#fde3a8" strokeWidth="2" fill="none" strokeLinecap="round" opacity=".8" />
        <path d="M272 36 250 90l11-6 5 11 14-52z" fill="url(#wd-sat)" />
        <path d="M288 36 310 90l-11-6-5 11-14-52z" fill="url(#wd-sat)" />
        <path d="M262 72l8-26M298 72l-8-26" stroke="#a8691c" strokeWidth="1.4" opacity=".45" strokeLinecap="round" />
        <rect x="269" y="22" width="22" height="18" rx="6" fill="url(#wd-sat)" />
        <path d="M273 27h14" stroke="#fde3a8" strokeWidth="2" strokeLinecap="round" opacity=".85" />
      </g>
    </svg>
  );
}

// Little mascots for the empty half of the page: a coin jar (capital) and a coffee cup (withdraw), each with a bow.
function WithdrawDoodle({ kind }) {
  const bow = (x, y, k = 1) => (
    <g transform={`translate(${x} ${y}) scale(${k})`}>
      <path d="M-2 0c-9-15-30-16-37-6-6 8 2 17 14 14 11-3 18-5 23-8z" fill="url(#wd-sat2)" />
      <path d="M2 0c9-15 30-16 37-6 6 8-2 17-14 14-11-3-18-5-23-8z" fill="url(#wd-sat2)" />
      <path d="M-24-9c6-4 14-3 20 2M24-9c-6-4-14-3-20 2" stroke="#fde3a8" strokeWidth="2" fill="none" strokeLinecap="round" opacity=".85" />
      <rect x="-7" y="-9" width="14" height="14" rx="5" fill="url(#wd-sat)" />
    </g>
  );
  const spark = (x, y, r) => <path d={`M${x} ${y - r}q2 ${r - 2} ${r} ${r}q-${r - 2} 2-${r} ${r}q-2-${r - 2}-${r}-${r}q${r - 2}-2 ${r}-${r}z`} fill="#f8d98a" stroke="#d9a548" strokeWidth="1" strokeLinejoin="round" />;
  const face = (cx, cy) => (
    <g>
      <circle cx={cx - 24} cy={cy} r="4.2" fill="#3b2619" /><circle cx={cx + 24} cy={cy} r="4.2" fill="#3b2619" />
      <circle cx={cx - 22.6} cy={cy - 1.4} r="1.3" fill="#fff" /><circle cx={cx + 25.4} cy={cy - 1.4} r="1.3" fill="#fff" />
      <ellipse cx={cx - 36} cy={cy + 12} rx="8" ry="5" fill="#f4b58a" opacity=".6" /><ellipse cx={cx + 36} cy={cy + 12} rx="8" ry="5" fill="#f4b58a" opacity=".6" />
      <path d={`M${cx - 8} ${cy + 8}q8 9 16 0`} stroke="#3b2619" strokeWidth="2.6" fill="none" strokeLinecap="round" />
    </g>
  );
  return (
    <div className="wd-doodle" aria-hidden="true">
      {kind === "jar" ? (
        <svg viewBox="0 0 260 235">
          <ellipse cx="130" cy="222" rx="78" ry="8" fill="#5a3b1e" opacity=".12" />
          <g transform="rotate(14 205 38)"><ellipse cx="205" cy="38" rx="15" ry="15" fill="#f4c56a" stroke="#b9751c" strokeWidth="2.5" /><text x="205" y="44" textAnchor="middle" fontFamily="Playfair Display, serif" fontWeight="700" fontSize="17" fill="#8c5217">₱</text></g>
          <path d="M66 82h128c6 0 10 4 10 10v100c0 16-12 28-28 28H84c-16 0-28-12-28-28V92c0-6 4-10 10-10z" fill="#fff7e6" stroke="#c98f4a" strokeWidth="3.5" />
          <path d="M72 100v82" stroke="#fff" strokeWidth="6" strokeLinecap="round" opacity=".9" />
          <g fill="#f4c56a" stroke="#b9751c" strokeWidth="2.2"><ellipse cx="100" cy="206" rx="26" ry="8" /><ellipse cx="150" cy="206" rx="26" ry="8" /><ellipse cx="124" cy="196" rx="26" ry="8" /></g>
          <rect x="58" y="62" width="144" height="24" rx="10" fill="url(#wd-sat)" stroke="#b9751c" strokeWidth="2.5" />
          <path d="M70 70h120" stroke="#fde3a8" strokeWidth="3" strokeLinecap="round" opacity=".7" />
          {bow(130, 56, 0.9)}
          {face(130, 134)}
          {spark(34, 70, 11)}{spark(228, 120, 9)}{spark(48, 160, 7)}
          <path d="M214 170c-6-8 4-14 8-6 4-8 14-2 8 6l-8 8z" fill="#f4b58a" opacity=".85" />
        </svg>
      ) : (
        <svg viewBox="0 0 260 235">
          <ellipse cx="130" cy="214" rx="96" ry="10" fill="#5a3b1e" opacity=".12" />
          <ellipse cx="130" cy="204" rx="92" ry="14" fill="#fbecd0" stroke="#c98f4a" strokeWidth="3" />
          <path d="M184 118h18c14 0 24 10 24 22s-10 22-24 22h-24" fill="none" stroke="#c98f4a" strokeWidth="9" strokeLinecap="round" />
          <path d="M58 104h138v50c0 30-26 50-69 50s-69-20-69-50z" fill="#fff7e6" stroke="#c98f4a" strokeWidth="3.5" />
          <ellipse cx="127" cy="104" rx="69" ry="12" fill="#a8651f" stroke="#c98f4a" strokeWidth="3" />
          <ellipse cx="127" cy="104" rx="55" ry="7" fill="#c98a45" opacity=".7" />
          <path d="M70 124v34" stroke="#fff" strokeWidth="6" strokeLinecap="round" opacity=".9" />
          {face(127, 156)}
          {bow(70, 92, 0.85)}
          <path d="M108 76c-12-12 10-16 0-30M146 76c-12-12 10-16 0-30" stroke="#d9a548" strokeWidth="3.4" fill="none" strokeLinecap="round" opacity=".6" />
          <path d="M127 62c-5-7 3-12 7-6 4-6 12 0 7 6l-7 8z" fill="#f4b58a" opacity=".9" transform="translate(-6 -22)" />
          {spark(34, 90, 11)}{spark(226, 70, 9)}{spark(40, 150, 7)}
        </svg>
      )}
      <p>{kind === "jar" ? "every little cafe starts with one coin" : "you earned this, treat yourself"}</p>
    </div>
  );
}

// Seeded random numbers, so a shredded edge keeps the same shape on every render.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeStrips(seed, count, min, max) {
  const rnd = seeded(seed);
  let h = min + rnd() * (max - min);
  const strips = [];
  for (let i = 0; i < count; i += 1) {
    h += (rnd() - 0.5) * (max - min) * 0.7;
    if (rnd() < 0.12) h = max * (0.85 + rnd() * 0.15);
    h = Math.min(max, Math.max(min, h));
    strips.push({
      h: h.toFixed(1),
      r: ((rnd() - 0.5) * (max > 40 ? 5.5 : 4)).toFixed(2),
      k: ((rnd() - 0.5) * 8).toFixed(1),
      j1: (1 + rnd() * 5).toFixed(1),
      j2: (1 + rnd() * 5).toFixed(1),
      curl: rnd() < 0.3,
    });
  }
  return strips;
}

// The shredded bottom edge: separate paper strips of different lengths. The strip count follows the width.
const Shreds = memo(function Shreds({ seed, w, min, max, feedKey }) {
  const ref = useRef(null);
  const [count, setCount] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setCount(Math.max(6, Math.round(el.clientWidth / (w + 2)))));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return () => cancelAnimationFrame(frame);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => { cancelAnimationFrame(frame); ro.disconnect(); };
  }, [w]);
  const strips = useMemo(() => makeStrips(seed, count, min, max), [seed, count, min, max]);
  return (
    <div className="sa-shreds" ref={ref} style={{ "--sa-maxh": `${max + 8}px` }} aria-hidden="true">
      {strips.map((s, i) => (
        <i
          key={`${feedKey}-${i}`}
          className={`sa-strip${s.curl ? " is-curl" : ""}`}
          style={{ "--h": `${s.h}px`, "--r": `${s.r}deg`, "--k": `${s.k}deg`, "--j1": `${s.j1}px`, "--j2": `${s.j2}px`, "--i": i }}
        />
      ))}
    </div>
  );
});

// A few bits of paper that fell on the desk below the shredded edge.
const SHEET_BITS = (() => {
  const r = seeded(99);
  return Array.from({ length: 9 }, () => ({
    left: `${(5 + r() * 90).toFixed(1)}%`,
    top: `${(r() * 22).toFixed(0)}px`,
    width: `${(6 + r() * 9).toFixed(0)}px`,
    height: `${(3 + r() * 6).toFixed(0)}px`,
    transform: `rotate(${(r() * 180 - 90).toFixed(0)}deg)`,
    opacity: (0.75 + r() * 0.25).toFixed(2),
  }));
})();
const SheetBits = memo(function SheetBits() {
  return <div className="sa-bits" aria-hidden="true">{SHEET_BITS.map((b, i) => <i key={i} style={b} />)}</div>;
});

export default function StoreAssetsHeroCard() {
  const netIncomePin = useNetIncomePin();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isActionMenuOpen, setIsActionMenuOpen] = useState(false);
  const [feedKey, setFeedKey] = useState(0);
  const actionMenuRef = useRef(null);
  const capitalRequestIdRef = useRef(null);

  // Capital Registration / Owner Withdrawal Modal state
  const [modalType, setModalType] = useState("opening_balance"); // 'opening_balance' | 'withdraw'
  const [cashDrawer, setCashDrawer] = useState("");
  const [gcash, setGcash] = useState("");
  const [bank, setBank] = useState("");
  const [capitalReserve, setCapitalReserve] = useState("");
  const [equipment, setEquipment] = useState("");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [modalFeedback, setModalFeedback] = useState(null);

  // Withdraw (3-Day Store Audit & Cash-Out) state
  const [withdrawPreset, setWithdrawPreset] = useState("3days");
  const [withdrawFrom, setWithdrawFrom] = useState(() => getManilaDateOffset(2));
  const [withdrawTo, setWithdrawTo] = useState(() => getManilaDateOffset(0));
  const [withdrawChannel, setWithdrawChannel] = useState("1010");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [withdrawPeriodSummary, setWithdrawPeriodSummary] = useState(null);
  const [withdrawLoading, setWithdrawLoading] = useState(false);

  const fetchFinancialAccounts = useCallback(async (range = null) => {
    try {
      setRefreshing(true);
      setError(null);
      const params = new URLSearchParams();
      if (range?.from) params.set("from", range.from);
      if (range?.to) params.set("to", range.to);
      const qs = params.toString();
      const res = await apiRequest(`/finances/accounts${qs ? `?${qs}` : ""}`, { headers: netIncomePin.financialHeaders });
      setData(res);
      return res;
    } catch (err) {
      console.error("Failed to load store asset accounts:", err);
      setError(err?.message || "Could not retrieve store financial balances.");
      return null;
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [netIncomePin.financialHeaders]);

  useEffect(() => {
    let active = true;
    const syncAccounts = () => {
      apiRequest("/finances/accounts", { headers: netIncomePin.financialHeaders })
        .then((res) => {
          if (!active) return;
          setData(res);
          setError(null);
          setLoading(false);
        })
        .catch((err) => {
          if (!active) return;
          setError(err?.message || "Could not retrieve store financial balances.");
          setLoading(false);
        });
    };

    syncAccounts();
    window.addEventListener("amaya:stock-mutated", syncAccounts);
    window.addEventListener("amaya:session-changed", syncAccounts);
    return () => {
      active = false;
      window.removeEventListener("amaya:stock-mutated", syncAccounts);
      window.removeEventListener("amaya:session-changed", syncAccounts);
    };
  }, [netIncomePin.financialHeaders]);

  // Close dropdown on outside click or Escape
  useEffect(() => {
    if (!isActionMenuOpen) return undefined;
    const handlePointerDown = (event) => {
      if (actionMenuRef.current && !actionMenuRef.current.contains(event.target)) {
        setIsActionMenuOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        setIsActionMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isActionMenuOpen]);

  // Fetch period audit numbers whenever Withdraw modal is open and date range changes
  useEffect(() => {
    if (!isModalOpen || modalType !== "withdraw") return undefined;
    if (withdrawFrom && withdrawTo && withdrawFrom > withdrawTo) {
      return undefined;
    }
    let active = true;
    const params = new URLSearchParams();
    if (withdrawFrom) params.set("from", withdrawFrom);
    if (withdrawTo) params.set("to", withdrawTo);
    const qs = params.toString();

    apiRequest(`/finances/accounts${qs ? `?${qs}` : ""}`, { headers: netIncomePin.financialHeaders })
      .then((res) => {
        if (!active) return;
        const periodSum = res?.summary || null;
        setWithdrawPeriodSummary(periodSum);
        if (!qs) {
          setData(res);
        }
        if (periodSum) {
          const periodConfirmedCash = Number(
            periodSum.confirmedCashDrawer !== undefined
              ? periodSum.confirmedCashDrawer
              : periodSum.cashDrawer || 0,
          );
          const channelBalances = {
            "1010": periodConfirmedCash,
            "1020": Number(periodSum.gcash || 0),
            "1030": Number(periodSum.bank || 0),
            "1040": Number(periodSum.reserve || 0),
          };
          const avail = channelBalances[withdrawChannel] ?? periodConfirmedCash;
          // Suggest only what is safe: profit after all expenses and money already owed.
          // Gross profit still has rent, salaries and unpaid bills to cover.
          const safe = Number(periodSum.safeToWithdraw || 0);
          const recommended = Math.max(0, Math.min(safe, avail));
          setWithdrawAmount(recommended > 0 ? recommended.toFixed(2) : "");
        }
      })
      .catch((err) => {
        if (!active) return;
        setModalFeedback({
          type: "error",
          text: err?.message || "Failed to load period audit figures.",
        });
      })
      .finally(() => {
        if (active) setWithdrawLoading(false);
      });

    return () => {
      active = false;
    };
  }, [isModalOpen, modalType, withdrawFrom, withdrawTo, withdrawChannel, netIncomePin.financialHeaders]);

  const applyWithdrawPreset = (presetKey) => {
    setWithdrawPreset(presetKey);
    setModalFeedback(null);
    setWithdrawLoading(true);
    if (presetKey === "3days") {
      setWithdrawFrom(getManilaDateOffset(2));
      setWithdrawTo(getManilaDateOffset(0));
    } else if (presetKey === "today") {
      const today = getManilaDateOffset(0);
      setWithdrawFrom(today);
      setWithdrawTo(today);
    } else if (presetKey === "7days") {
      setWithdrawFrom(getManilaDateOffset(6));
      setWithdrawTo(getManilaDateOffset(0));
    } else if (presetKey === "all") {
      setWithdrawFrom("");
      setWithdrawTo("");
    }
  };

  const handleOpenModal = (type = "opening_balance") => {
    setIsActionMenuOpen(false);
    setModalType(type);
    capitalRequestIdRef.current = createClientRequestId(type === "withdraw" ? "wd" : "cap");
    setCashDrawer("");
    setGcash("");
    setBank("");
    setCapitalReserve("");
    setEquipment("");
    setModalFeedback(null);

    if (type === "withdraw") {
      const from3d = getManilaDateOffset(2);
      const toToday = getManilaDateOffset(0);
      setWithdrawPreset("3days");
      setWithdrawFrom(from3d);
      setWithdrawTo(toToday);
      setWithdrawChannel("1010");
      setWithdrawLoading(true);
      setNotes("Owner 3-day audit withdrawal");
    } else {
      setNotes("Store Opening Capital Registration");
    }
    setIsModalOpen(true);
  };

  const handleSwitchModalTab = (nextType) => {
    setModalType(nextType);
    setModalFeedback(null);
    capitalRequestIdRef.current = createClientRequestId(nextType === "withdraw" ? "wd" : "cap");
    if (nextType === "withdraw") {
      setWithdrawLoading(true);
      if (!notes || notes === "Store Opening Capital Registration") {
        setNotes("Owner 3-day audit withdrawal");
      }
    } else if (!notes || notes === "Owner 3-day audit withdrawal") {
      setNotes("Store Opening Capital Registration");
    }
  };

  const summary = data?.summary || {
    totalStoreAssets: 0,
    totalConfirmedMoney: 0,
    cashDrawer: 0,
    unconfirmedCounterCash: 0,
    confirmedCashDrawer: 0,
    unconfirmedOrdersCount: 0,
    unconfirmedSalesTotal: 0,
    gcash: 0,
    bank: 0,
    reserve: 0,
    liveInventoryValue: 0,
    nonCurrentEquipment: 0,
    baseCapitalMoney: 0,
    netProfitAfterSale: 0,
    netSalesRevenue: 0,
    cogs: 0,
    grossProfit: 0,
  };

  const unconfirmedCounterCash = Number(summary.unconfirmedCounterCash || 0);
  const confirmedCashDrawer = Number(
    summary.confirmedCashDrawer !== undefined
      ? summary.confirmedCashDrawer
      : Math.max(0, Number(summary.cashDrawer || 0) - unconfirmedCounterCash),
  );
  const unconfirmedOrdersCount = Number(summary.unconfirmedOrdersCount || 0);

  const activeAuditSummary = withdrawPeriodSummary || summary;
  const periodSales = Number(activeAuditSummary.netSalesRevenue || 0);
  const periodCogs = Number(
    activeAuditSummary.cogs !== undefined
      ? activeAuditSummary.cogs
      : periodSales - Number(activeAuditSummary.grossProfit ?? activeAuditSummary.netProfitAfterSale ?? 0),
  );
  const periodGrossProfit = Number(
    activeAuditSummary.grossProfit !== undefined
      ? activeAuditSummary.grossProfit
      : periodSales - periodCogs,
  );
  const periodOperatingExpenses = Number(activeAuditSummary.totalOperatingExpenses ?? activeAuditSummary.operatingExpenses ?? 0);
  const periodNetIncome = activeAuditSummary.netIncome == null ? null : Number(activeAuditSummary.netIncome);
  // Profit after every expense, capped by money not already owed (bills, payroll, VAT). Null while
  // the Owner PIN hides profit figures.
  const periodSafeToWithdraw = activeAuditSummary.safeToWithdraw == null ? null : Number(activeAuditSummary.safeToWithdraw);
  const periodLocked = Boolean(activeAuditSummary.profitLocked);

  const channelBalancesMap = useMemo(() => ({
    "1010": confirmedCashDrawer,
    "1020": Number(summary.gcash || 0),
    "1030": Number(summary.bank || 0),
    "1040": Number(summary.reserve || 0),
  }), [confirmedCashDrawer, summary.bank, summary.gcash, summary.reserve]);
  const selectedChannelBalance = channelBalancesMap[withdrawChannel] ?? 0;

  const niceDay = (value) => {
    if (!value) return "";
    const [y, m, d] = value.split("-").map(Number);
    return dateTimeFormat("en-PH", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
  };
  const rangeLabel = withdrawFrom || withdrawTo
    ? (withdrawFrom === withdrawTo ? niceDay(withdrawFrom) : `${niceDay(withdrawFrom) || "The start"} to ${niceDay(withdrawTo) || "today"}`)
    : "All sessions";
  const CHANNEL_NAMES = { "1010": "cash in the counter", "1020": "GCash wallet", "1030": "store bank", "1040": "owner reserve" };
  const typedAmount = Number(withdrawAmount) || 0;
  const overBalance = typedAmount > selectedChannelBalance;
  const safeFillAmount = periodSafeToWithdraw != null ? Math.max(0, Math.min(periodSafeToWithdraw, selectedChannelBalance)) : null;
  const maxFillAmount = Math.max(0, selectedChannelBalance);
  const storeMoneyNow = Number(summary.totalConfirmedMoney ?? summary.totalLiquidAssets ?? 0);
  const capitalTotal = [cashDrawer, gcash, bank, capitalReserve, equipment].reduce((sum, value) => sum + (Number(value) || 0), 0);
  const pastSafe = netIncomePin.unlocked && periodSafeToWithdraw != null && !overBalance && typedAmount > periodSafeToWithdraw;
  const ink = <span className="wd-ink" role="img" aria-label="Hidden until you enter your PIN" />;
  const isWithdraw = modalType === "withdraw";

  const handleSubmitCapital = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setModalFeedback(null);

    if (!capitalRequestIdRef.current) {
      capitalRequestIdRef.current = createClientRequestId(modalType === "withdraw" ? "wd" : "cap");
    }
    const clientRequestId = capitalRequestIdRef.current;

    try {
      if (modalType === "opening_balance") {
        await apiRequest("/finances/opening-balance", {
          method: "POST",
          body: JSON.stringify({
            cashDrawer: Number(cashDrawer) || 0,
            gcash: Number(gcash) || 0,
            bank: Number(bank) || 0,
            capitalReserve: Number(capitalReserve) || 0,
            equipment: Number(equipment) || 0,
            notes: notes.trim() || "Initial capital setup",
            clientRequestId,
          }),
        });
        setModalFeedback({ type: "success", text: "Capital recorded successfully into double-entry ledger!" });
      } else if (modalType === "withdraw") {
        if (withdrawFrom && withdrawTo && withdrawFrom > withdrawTo) {
          setModalFeedback({ type: "error", text: "Start date must be on or before end date." });
          setSubmitting(false);
          return;
        }
        const numAmount = Number(withdrawAmount);
        if (!Number.isFinite(numAmount) || numAmount <= 0) {
          setModalFeedback({ type: "error", text: "Please enter a valid withdrawal amount greater than ₱0.00." });
          setSubmitting(false);
          return;
        }
        if (numAmount > selectedChannelBalance) {
          setModalFeedback({
            type: "error",
            text: `Insufficient channel funds: trying to withdraw ${peso(numAmount)}, but selected channel only has ${peso(selectedChannelBalance)}.`,
          });
          setSubmitting(false);
          return;
        }

        await apiRequest("/finances/journal-entries", {
          method: "POST",
          body: JSON.stringify({
            entryType: "owner_withdrawal",
            amount: Number(numAmount.toFixed(2)),
            debitAccountCode: "3020",
            creditAccountCode: withdrawChannel,
            memo: notes.trim() || `Owner audit withdrawal (${withdrawFrom || "all"} to ${withdrawTo || "today"})`,
            clientRequestId,
          }),
        });
        setModalFeedback({
          type: "success",
          text: `Withdrawal of ${peso(numAmount)} recorded into double-entry ledger!`,
        });
      }

      capitalRequestIdRef.current = null;
      await fetchFinancialAccounts();
      window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
      setTimeout(() => {
        setIsModalOpen(false);
        setModalFeedback(null);
      }, 1200);
    } catch (err) {
      setModalFeedback({ type: "error", text: err?.message || "Failed to record financial transaction." });
    } finally {
      setSubmitting(false);
    }
  };

  const totalSales = Number(summary.netSalesRevenue || 0);
  const cogs = Number(summary.cogs !== undefined ? summary.cogs : (totalSales - Number(summary.grossProfit ?? summary.netProfitAfterSale ?? 0)));
  const grossProfit = Number(summary.grossProfit !== undefined ? summary.grossProfit : (totalSales - cogs));
  // While the Net Income PIN is locked the API hides COGS, expenses and profit (null).
  const profitLocked = Boolean(summary.profitLocked);
  const hiddenInk = <span className="sa-ink" role="img" aria-label="Hidden until you enter your PIN" />;
  const shownPeso = (value) => (profitLocked ? hiddenInk : peso(value));
  const netIncomeShown = netIncomePin.unlocked && summary.netIncome != null;
  const isNegativeProfit = !profitLocked && grossProfit < 0;
  // Plain-words reasons the ingredient cost here can differ from "today's sales minus ingredients
  // used" on the dashboard sticky note. Hidden while the PIN lock hides the figures.
  const spoiledFood = Number(summary.foodSpoilageCogs || 0);
  const stockCountGap = Number(summary.inventoryShrinkage || 0);
  const costNotes = profitLocked ? [] : [
    spoiledFood > 0.004 && `${peso(spoiledFood)} of spoiled or wasted food was added to your ingredient cost.`,
    stockCountGap < -0.004 && `Stock count corrections found ${peso(-stockCountGap)} more stock than the records showed, so your ingredient cost went down by that amount.`,
    stockCountGap > 0.004 && `Stock count corrections found ${peso(stockCountGap)} of stock missing, so your ingredient cost went up by that amount.`,
  ].filter(Boolean);

  return (
    <>
      <section className="sa-root" aria-label="Amaya store total assets overview">
        <i className="sa-tape is-pink" aria-hidden="true" />
        <i className="sa-tape is-tan" aria-hidden="true" />

        <div className="sa-body">
          <header className="sa-head">
            <div className="sa-title-group">
              <div className="sa-icon" aria-hidden="true">
                <Wallet size={26} strokeWidth={2} />
                <i className="sa-mini-tape" />
              </div>
              <div>
                <h2 className="sa-h">Store total asset value</h2>
                <p className="sa-sub">Money the owner has confirmed. It leaves out unsold stock and counter cash you haven&apos;t confirmed yet.</p>
              </div>
            </div>

            <div className="sa-actions">
              <button
                type="button"
                className="sa-btn"
                onClick={() => { fetchFinancialAccounts(); setFeedKey((k) => k + 1); }}
                disabled={refreshing}
                title="Refresh financial balances"
                aria-label="Refresh asset balances"
              >
                <RefreshCw size={15} className={refreshing ? "is-spinning" : ""} />
                <span>{refreshing ? "Updating…" : "Refresh"}</span>
              </button>

              <div className="sa-menu-wrap" ref={actionMenuRef}>
                <button
                  type="button"
                  className="sa-btn is-main"
                  aria-haspopup="menu"
                  aria-expanded={isActionMenuOpen}
                  onClick={() => setIsActionMenuOpen((prev) => !prev)}
                >
                  <PlusCircle size={15} />
                  <span>Add capital or withdraw</span>
                  <ChevronDown size={15} />
                </button>

                {isActionMenuOpen && (
                  <div className="sa-menu" role="menu" aria-label="Capital and withdrawal options">
                    <div className="sa-menu-paper">
                      <button type="button" role="menuitem" onClick={() => handleOpenModal("opening_balance")}>
                        <strong>Add capital</strong>
                        <small>Put in starting or expansion money</small>
                      </button>
                      <button type="button" role="menuitem" onClick={() => handleOpenModal("withdraw")}>
                        <strong>Withdraw</strong>
                        <small>Check the last 3 days, then take your share</small>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </header>

          {error ? (
            <div className="sa-error" role="alert">
              <AlertCircle size={16} />
              <span>{error}</span>
            </div>
          ) : (
            <>
              <div className="sa-total-row">
                <div>
                  <p className="sa-total-label">Total money in the store right now</p>
                  <h3 className="sa-total">{loading ? "Counting…" : peso(summary.totalConfirmedMoney ?? summary.totalLiquidAssets ?? 0)}</h3>
                </div>
                {!loading && summary.recordsCheck && (
                  summary.recordsCheck.ok ? (
                    <span key={`stamp-${feedKey}`} className="sa-stamp" title="Every journal entry balances, and the stock value in the books equals your Inventory page.">
                      <CheckCircle2 size={17} strokeWidth={2.6} />
                      <span>Matches your records</span>
                    </span>
                  ) : (
                    <span key={`stamp-${feedKey}`} className="sa-stamp is-review" title={`Needs review: ${summary.recordsCheck.issues.join("; ")}.`}>
                      <AlertCircle size={17} strokeWidth={2.6} />
                      <span>Needs review: {summary.recordsCheck.issues.join("; ")}</span>
                    </span>
                  )
                )}
              </div>

              {!loading && unconfirmedCounterCash > 0 && (
                <div className="sa-waiting" role="status">
                  <b>{peso(unconfirmedCounterCash)} in the counter is waiting for your OK</b>
                  <span>{unconfirmedOrdersCount || 1} order{unconfirmedOrdersCount === 1 || !unconfirmedOrdersCount ? "" : "s"}. Confirm {unconfirmedOrdersCount > 1 ? "them" : "it"} on the Cashier page to add {unconfirmedOrdersCount > 1 ? "them" : "it"} to the total.</span>
                </div>
              )}

              {!loading && (
                <div className="sa-sum-wrap">
                  <ol className="sa-sum" aria-label="How your take-home is worked out">
                    <li className="sa-term" data-op="">
                      <span className="sa-term-label">Total sales</span>
                      <span className="sa-term-val">{peso(totalSales)}</span>
                    </li>
                    <li className="sa-op" aria-hidden="true">−</li>
                    <li className="sa-term" data-op="−">
                      <span className="sa-term-label" title="What the ingredients for the food you sold cost you, plus any spoiled food or stock count corrections.">Ingredient cost</span>
                      <span className="sa-term-val">{shownPeso(cogs)}</span>
                    </li>
                    <li className="sa-op" aria-hidden="true">=</li>
                    <li className="sa-term is-sub" data-op="=">
                      <span className="sa-term-label" title="Sales minus ingredient cost.">Profit after ingredients</span>
                      <span className={`sa-term-val${isNegativeProfit ? " is-loss" : ""}`}>{shownPeso(grossProfit)}</span>
                    </li>
                    <li className="sa-op" aria-hidden="true">−</li>
                    <li className="sa-term" data-op="−">
                      <span className="sa-term-label" title="Everyday costs of running the store, like rent, salaries and electricity.">Running expenses</span>
                      <span className="sa-term-val">{shownPeso(summary.totalOperatingExpenses ?? summary.operatingExpenses ?? 0)}</span>
                    </li>
                    <li className="sa-op" aria-hidden="true">−</li>
                    <li className="sa-term" data-op="−">
                      <span className="sa-term-label" title="Equipment wearing out over time, plus income tax.">Equipment wear and tax</span>
                      <span className="sa-term-val">{shownPeso(Number(summary.depreciation || 0) + Number(summary.tax || 0))}</span>
                    </li>
                    <li className="sa-op" aria-hidden="true">=</li>
                    <li className="sa-term is-sub is-net" data-op="=">
                      <span className="sa-term-label">Net income</span>
                      <span className={`sa-term-val${netIncomeShown && Number(summary.netIncome) < 0 ? " is-loss" : ""}`}>{netIncomeShown ? peso(summary.netIncome) : hiddenInk}</span>
                    </li>
                  </ol>
                  <p className="sa-sum-help">
                    Sales, minus what the ingredients cost, minus the costs of running the store, is what you take home.
                    {costNotes.length > 0 && (
                      <>
                        {" "}Ingredient cost here also counts changes from stock checks, so it can differ from the profit on today&apos;s sales card:
                        <span className="sa-sum-notes">
                          {costNotes.map((note) => <span key={note}>• {note}</span>)}
                        </span>
                      </>
                    )}
                  </p>
                  <div className="sa-lock-row">
                    <button type="button" className="sa-btn" onClick={() => (netIncomePin.unlocked ? netIncomePin.lock() : netIncomePin.setModalOpen(true))}>
                      <LockKeyhole size={15} aria-hidden="true" />
                      <span>{netIncomePin.unlocked ? "Hide net income" : "View net income"}</span>
                    </button>
                    {netIncomePin.unlocked && <button type="button" className="sa-link" onClick={() => netIncomePin.setModalOpen(true)}>Change PIN</button>}
                  </div>
                </div>
              )}

              <div className="sa-where">
                <div className="sa-groups">
                  <div>
                    <p className="sa-group-cap">counted in your total <small>money you can use</small></p>
                    <div className="sa-notes">
                      <div className="sa-note c-butter">
                        <span className="sa-tape-name"><Coins size={14} strokeWidth={2.2} />Cash in counter</span>
                        <div className="sa-note-body">
                          <p className="sa-n-val">{peso(summary.cashDrawer)}</p>
                          {unconfirmedCounterCash > 0 && <p className="sa-n-wait">waiting for your OK: {peso(unconfirmedCounterCash)}</p>}
                          {unconfirmedCounterCash > 0 && confirmedCashDrawer > 0 && <p className="sa-n-line">you&apos;ve confirmed <b>{peso(confirmedCashDrawer)}</b></p>}
                        </div>
                        <Shreds seed={11} w={12} min={8} max={26} feedKey={feedKey} />
                      </div>
                      <div className="sa-note c-lilac">
                        <span className="sa-tape-name"><Smartphone size={14} strokeWidth={2.2} />GCash wallet</span>
                        <div className="sa-note-body"><p className="sa-n-val">{peso(summary.gcash)}</p></div>
                        <Shreds seed={23} w={12} min={8} max={26} feedKey={feedKey} />
                      </div>
                      <div className="sa-note c-sage">
                        <span className="sa-tape-name"><Landmark size={14} strokeWidth={2.2} />Store bank</span>
                        <div className="sa-note-body"><p className="sa-n-val">{peso(summary.bank)}</p></div>
                        <Shreds seed={37} w={12} min={8} max={26} feedKey={feedKey} />
                      </div>
                      <div className="sa-note c-rose">
                        <span className="sa-tape-name"><PiggyBank size={14} strokeWidth={2.2} />Owner reserve</span>
                        <div className="sa-note-body"><p className="sa-n-val">{peso(summary.reserve)}</p></div>
                        <Shreds seed={41} w={12} min={8} max={26} feedKey={feedKey} />
                      </div>
                    </div>
                  </div>
                  <div>
                    <p className="sa-group-cap">not counted in your total <small>kept for reference</small></p>
                    <div className="sa-notes">
                      <div className="sa-note c-cream">
                        <span className="sa-tape-name"><Package size={14} strokeWidth={2.2} />Live inventory</span>
                        <div className="sa-note-body">
                          <p className="sa-n-val">{peso(summary.liveInventoryValue)}</p>
                          <p className="sa-n-line">Unsold stock. You only get this money when it sells.</p>
                        </div>
                        <Shreds seed={53} w={12} min={8} max={26} feedKey={feedKey} />
                      </div>
                      <div className="sa-note c-cream">
                        <span className="sa-tape-name"><Coffee size={14} strokeWidth={2.2} />Equipment</span>
                        <div className="sa-note-body">
                          <p className="sa-n-val">{peso(summary.nonCurrentEquipment)}</p>
                          <p className="sa-n-line">What your kitchen and espresso gear is worth.</p>
                        </div>
                        <Shreds seed={67} w={12} min={8} max={26} feedKey={feedKey} />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        <Shreds seed={7} w={18} min={22} max={86} feedKey={feedKey} />
        <SheetBits />
      </section>

      {/* Capital Registration & Owner Audit Withdrawal Modal: a notebook page tied with a ribbon */}
      {isModalOpen && (
        <div className="wd-overlay" role="dialog" aria-modal="true" aria-labelledby="fin-modal-title">
          <div className="wd-page">
            <WithdrawRibbon />
            <button type="button" className="wd-close" onClick={() => setIsModalOpen(false)} aria-label="Close dialog"><X size={15} /></button>
            <header className="wd-title">
              <h2 id="fin-modal-title">{isWithdraw ? "Withdraw store proceeds" : "Register starting capital"}</h2>
              <p>{isWithdraw ? "check the numbers first, then take your share" : "the money you put in to open the shop"}</p>
            </header>
            <form onSubmit={handleSubmitCapital}>
              <div className="wd-tabs" role="tablist" aria-label="Transaction mode">
                <button type="button" role="tab" aria-selected={!isWithdraw} onClick={() => handleSwitchModalTab("opening_balance")}><PlusCircle size={14} aria-hidden="true" /> Register capital</button>
                <button type="button" role="tab" aria-selected={isWithdraw} onClick={() => handleSwitchModalTab("withdraw")}><ArrowDownToLine size={14} aria-hidden="true" /> Withdraw</button>
              </div>

              <div className="wd-body">
                {modalFeedback && (
                  <div className={`wd-feedback is-${modalFeedback.type}`} role={modalFeedback.type === "error" ? "alert" : "status"}>{modalFeedback.text}</div>
                )}

                {isWithdraw ? (
                  <>
                    <div className="wd-col">
                    <div>
                      <span className="wd-label">Which days to look at</span>
                      <div className="wd-chips">
                        {[["3days", "Every 3 days"], ["today", "Today"], ["7days", "7 days"], ["all", "All sessions"]].map(([key, label]) => (
                          <button key={key} type="button" className="wd-chip" aria-pressed={withdrawPreset === key} onClick={() => applyWithdrawPreset(key)}>{label}</button>
                        ))}
                      </div>
                    </div>
                    <div className="wd-dates">
                      <label className="wd-line" htmlFor="fin-withdraw-from"><span>From</span>
                        <input id="fin-withdraw-from" type="date" value={withdrawFrom} onChange={(e) => { setWithdrawPreset("custom"); setWithdrawFrom(e.target.value); }} />
                      </label>
                      <label className="wd-line" htmlFor="fin-withdraw-to"><span>To</span>
                        <input id="fin-withdraw-to" type="date" value={withdrawTo} onChange={(e) => { setWithdrawPreset("custom"); setWithdrawTo(e.target.value); }} />
                      </label>
                    </div>

                    <div>
                      <div className="wd-slip" aria-live="polite">
                        <i className="wd-tape is-left" aria-hidden="true" /><i className="wd-tape is-right" aria-hidden="true" />
                        <div className="wd-slip-head"><strong>Audit slip</strong><span>{withdrawLoading ? "Syncing…" : rangeLabel}</span></div>
                        <div className="wd-rows">
                          <div className="wd-row"><span>Total sales</span><i className="wd-dots" /><b>{peso(periodSales)}</b></div>
                          <div className="wd-row"><span>Less ingredient cost<small>keep this for restocking</small></span><i className="wd-dots" />{periodLocked ? <b>{ink}</b> : <b><em>− </em>{peso(periodCogs)}</b>}</div>
                          <div className="wd-row"><span>Profit after ingredients</span><i className="wd-dots" />{periodLocked ? <b>{ink}</b> : <b>{peso(periodGrossProfit)}</b>}</div>
                          <div className="wd-row"><span>Less running costs, equipment wear and tax</span><i className="wd-dots" />{periodLocked ? <b>{ink}</b> : <b><em>− </em>{peso(periodOperatingExpenses + Number(activeAuditSummary.depreciation || 0) + Number(activeAuditSummary.tax || 0))}</b>}</div>
                          <div className="wd-row is-total"><span>Net income</span><i className="wd-dots" />{netIncomePin.unlocked && periodNetIncome != null ? <b>{peso(periodNetIncome)}</b> : <b>{ink}</b>}</div>
                          <div className="wd-row is-safe"><span title="Net income, but never more than your money minus unpaid bills, payroll owed and VAT owed.">Safe to withdraw</span><i className="wd-dots" />{netIncomePin.unlocked && periodSafeToWithdraw != null ? <b>{peso(periodSafeToWithdraw)}</b> : <b>{ink}</b>}</div>
                        </div>
                        <div className="wd-unlock">
                          <button type="button" className="wd-soft" onClick={() => (netIncomePin.unlocked ? netIncomePin.lock() : netIncomePin.setModalOpen(true))}><LockKeyhole size={14} aria-hidden="true" /> {netIncomePin.unlocked ? "Hide net income" : "Show net income"}</button>
                          {netIncomePin.unlocked && <button type="button" className="wd-link" onClick={() => netIncomePin.setModalOpen(true)}>Change PIN</button>}
                        </div>
                      </div>
                      <div className="wd-avail"><span>Available in {CHANNEL_NAMES[withdrawChannel]}</span><b>{peso(selectedChannelBalance)}</b></div>
                    </div>
                    </div>

                    <div className="wd-col">
                    <div>
                      <label className="wd-line" htmlFor="fin-withdraw-channel"><span>Take it from</span>
                        <select id="fin-withdraw-channel" value={withdrawChannel} onChange={(e) => setWithdrawChannel(e.target.value)}>
                          <option value="1010">Cash in counter ({peso(summary.cashDrawer)})</option>
                          <option value="1020">GCash wallet ({peso(summary.gcash)})</option>
                          <option value="1030">Store bank ({peso(summary.bank)})</option>
                          <option value="1040">Owner reserve ({peso(summary.reserve)})</option>
                        </select>
                      </label>
                      <div className="wd-chips wd-quick">
                        {safeFillAmount != null && (
                          <button type="button" className="wd-chip" aria-pressed={typedAmount > 0 && typedAmount === safeFillAmount} onClick={() => setWithdrawAmount(safeFillAmount.toFixed(2))}>Take the safe amount, {peso(safeFillAmount)}</button>
                        )}
                        <button type="button" className="wd-chip" aria-pressed={typedAmount > 0 && typedAmount === maxFillAmount} onClick={() => setWithdrawAmount(maxFillAmount.toFixed(2))}>Take max available, {peso(maxFillAmount)}</button>
                      </div>
                    </div>

                    <div>
                      <label className="wd-label" htmlFor="fin-withdraw-amount">How much to take out</label>
                      <div className="wd-amount">
                        <b aria-hidden="true">₱</b>
                        <input id="fin-withdraw-amount" type="number" step="0.01" min="0.01" placeholder="0.00" value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)} />
                      </div>
                      {overBalance && <p className="wd-warn is-error" role="alert">That is more than the {peso(selectedChannelBalance)} in {CHANNEL_NAMES[withdrawChannel]}. Lower the amount or pick another account.</p>}
                      {pastSafe && <p className="wd-warn is-pencil">more than the safe amount, bills or payroll may still be unpaid</p>}
                      {!overBalance && typedAmount > 0 && <p className="wd-after">Store money after this: <b>{peso(Math.max(0, storeMoneyNow - typedAmount))}</b></p>}
                    </div>

                    <div>
                      <label className="wd-label" htmlFor="fin-withdraw-notes">A note for the books</label>
                      <textarea id="fin-withdraw-notes" className="wd-ruled" maxLength={255} placeholder="e.g. Owner 3-day audit withdrawal" value={notes} onChange={(e) => setNotes(e.target.value.replace(/\n/g, " "))} />
                    </div>
                    <WithdrawDoodle kind="cup" />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="wd-col">
                    <p className="wd-help">Enter the opening amounts in each place the shop keeps money. The total is recorded as money the owner put in.</p>
                    <div className="wd-capital">
                      {[
                        ["fin-cash-drawer", "Cash in the counter drawer", cashDrawer, setCashDrawer, false],
                        ["fin-gcash", "GCash wallet", gcash, setGcash, false],
                        ["fin-bank", "Store bank", bank, setBank, false],
                        ["fin-reserve", "Owner capital reserve", capitalReserve, setCapitalReserve, false],
                        ["fin-equipment", "Kitchen and espresso equipment, what it is worth", equipment, setEquipment, true],
                      ].map(([id, label, value, setValue, wide]) => (
                        <label key={id} className={`wd-line${wide ? " is-wide" : ""}`} htmlFor={id}><span>{label}</span>
                          <span className="wd-money"><b aria-hidden="true">₱</b><input id={id} type="number" step="0.01" min="0" placeholder="0.00" value={value} onChange={(e) => setValue(e.target.value)} /></span>
                        </label>
                      ))}
                    </div>
                    </div>
                    <div className="wd-col">
                    <div className="wd-put-in"><span>Money you are putting in</span><b>{peso(capitalTotal)}</b></div>
                    <div>
                      <label className="wd-label" htmlFor="fin-notes">A note for the books</label>
                      <textarea id="fin-notes" className="wd-ruled" maxLength={255} placeholder="e.g. Initial store capital contribution" value={notes} onChange={(e) => setNotes(e.target.value.replace(/\n/g, " "))} />
                    </div>
                    <WithdrawDoodle kind="jar" />
                    </div>
                  </>
                )}
              </div>

              <div className="wd-foot">
                <p className="wd-fine">{isWithdraw ? "This goes down as Owner's Drawings, not an expense." : "Counted as money the owner put in."}</p>
                <div className="wd-acts">
                  <button type="button" className="wd-link" onClick={() => { capitalRequestIdRef.current = null; setIsModalOpen(false); }} disabled={submitting}>Cancel</button>
                  <button type="submit" className="wd-go" disabled={submitting}>{submitting ? "Recording…" : isWithdraw ? "Record withdrawal" : "Record capital"}</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
      <NetIncomePinModal
        open={netIncomePin.modalOpen}
        hasPin={netIncomePin.hasPin}
        onClose={() => netIncomePin.setModalOpen(false)}
        onUnlocked={(accessToken) => netIncomePin.unlock(accessToken)}
      />
    </>
  );
}
