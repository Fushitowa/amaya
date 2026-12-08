import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight, CircleAlert, Coins, FileText, Landmark, Megaphone, Package, Receipt, RefreshCw, Search, Shapes, SquareCheck, Truck, TriangleAlert, Users, Wallet, Wrench, X, Zap, House } from "lucide-react";
import { apiRequest } from "../utils/api.js";
import { EXPENSE_NAV_TREE as GROUPS } from "../config/expenseNavigation.js";
import { dateTimeFormat, numberFormat } from "../../shared/intlCache.js";

const STATUS = {
  green: { tone: "ok", label: "Healthy" },
  yellow: { tone: "warn", label: "Getting close" },
  red: { tone: "high", label: "Almost used" },
  over_budget: { tone: "over", label: "Over budget" },
  no_budget: { tone: "none", label: "No budget set" },
};

// One ink colour per expense group, used for its tab dot, its share of the month's spending and its sheet edge.
const GROUP_COLORS = ["#7a4a2b", "#c08a2e", "#4f7a62", "#9a5b6b", "#3f6b73", "#6b5b8a", "#a9693a", "#7d8a52", "#8a6f5a"];

// One line icon per expense group, drawn in the group's colour in the index list.
const GROUP_ICONS = {
  "labor-and-payroll": Users,
  utilities: Zap,
  marketing: Megaphone,
  "operating-supplies": Package,
  "repairs-and-maintenance": Wrench,
  "general-and-administrative": FileText,
  "professional-and-bank-fees": Landmark,
  transportation: Truck,
  miscellaneous: Shapes,
  occupancy: House,
};

function shiftMonth(month, step) {
  const [year, number] = month.split("-").map(Number);
  const date = new Date(Date.UTC(year, number - 1 + step, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function peso(value) {
  return `₱${numberFormat("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value || 0))}`;
}

function monthLabel(month) {
  const [year, number] = month.split("-").map(Number);
  return dateTimeFormat("en-PH", { month: "long", year: "numeric", timeZone: "Asia/Manila" }).format(new Date(Date.UTC(year, number - 1, 1)));
}

export default function ExpenseBudgetBoard({ month, onMonthChange }) {
  const [items, setItems] = useState([]);
  const [estimates, setEstimates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState("");
  const [amount, setAmount] = useState("");
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState("");
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await apiRequest(`/finances/expense-budgets/health?month=${encodeURIComponent(month)}`);
      setItems(Array.isArray(result?.items) ? result.items : []);
      setEstimates(Array.isArray(result?.estimates) ? result.estimates : []);
    } catch (loadError) {
      setError(loadError?.message || "Could not load expense budgets.");
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    const timer = window.setTimeout(() => load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);
  useEffect(() => {
    window.addEventListener("amaya:stock-mutated", load);
    return () => window.removeEventListener("amaya:stock-mutated", load);
  }, [load]);

  const saveBudget = async (event, item) => {
    event.preventDefault();
    const parsed = Number(amount);
    if (!Number.isFinite(parsed) || parsed < 0) {
      setError("Enter a budget amount of zero or more.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await apiRequest(`/finances/expense-budgets/${item.category}`, {
        method: "PUT",
        body: JSON.stringify({ month, amount: parsed }),
      });
      setEditing("");
      setAmount("");
      await load();
    } catch (saveError) {
      setError(saveError?.message || "Could not save the monthly budget.");
    } finally {
      setSaving(false);
    }
  };

  const { sections, summary } = useMemo(() => {
    const bySlug = new Map(items.map((item) => [item.category, item]));
    const placed = new Set();
    const built = GROUPS.flatMap((group) => {
      const head = bySlug.get(group.slug);
      if (!head) return [];
      placed.add(group.slug);
      const kids = group.children.flatMap((slug) => {
        const child = bySlug.get(slug);
        if (!child) return [];
        placed.add(slug);
        return [child];
      });
      return [{ head, kids }];
    });
    items.forEach((item) => {
      if (!placed.has(item.category)) built.push({ head: item, kids: [] });
    });
    const leaves = built.flatMap((section) => (section.kids.length ? section.kids : [section.head]));
    return {
      sections: built,
      summary: {
        total: leaves.length,
        withBudget: leaves.filter((item) => item.budget != null).length,
        attention: leaves.filter((item) => item.status === "over_budget" || item.status === "red").length,
        // A group's spend is its pages plus records tagged with the group itself, so the grand total
        // adds up the groups (heads), not just the pages (payroll plan O3.3).
        spent: built.reduce((sum, section) => sum + Number(section.head.spent || 0), 0),
      },
    };
  }, [items]);

  const needle = query.trim().toLowerCase();
  const isAttention = (item) => item.status === "over_budget" || item.status === "red";
  const colorOf = (category) => GROUP_COLORS[Math.max(0, sections.findIndex((section) => section.head.category === category)) % GROUP_COLORS.length];

  // The open group: the one picked, or the first when nothing is picked yet (or the pick no longer exists).
  const current = sections.find((section) => section.head.category === tab) || sections[0] || null;
  const groupOf = (section) => {
    // A group with sub-items shows only those items; the group itself is just the heading.
    const all = section.kids.length ? section.kids : [section.head];
    const budgeted = all.filter((item) => item.budget != null);
    return { all, spent: Number(section.head.spent || 0), budget: budgeted.reduce((sum, item) => sum + Number(item.budget || 0), 0), hasBudget: budgeted.length > 0 };
  };
  const detail = current ? groupOf(current) : null;
  // Searching looks across every group; otherwise the table is the open group.
  const rows = needle
    ? sections.flatMap((section) => groupOf(section).all.filter((item) => item.label.toLowerCase().includes(needle) || section.head.label.toLowerCase().includes(needle)).map((item) => ({ item, group: section.head.label })))
    : detail ? detail.all.map((item) => ({ item, group: "" })) : [];

  const leaves = sections.flatMap((section) => groupOf(section).all);
  const attention = leaves.filter(isAttention).map((item) => ({ item, section: sections.find((section) => groupOf(section).all.includes(item)) }));
  const budgetTotal = leaves.reduce((sum, item) => sum + Number(item.budget || 0), 0);
  const estimateTotal = estimates.reduce((sum, estimate) => sum + Number(estimate.estimatedAmount || 0), 0);
  const spread = sections.map((section) => ({ category: section.head.category, label: section.head.label, spent: Number(section.head.spent || 0) })).filter((part) => part.spent > 0);
  const spreadTotal = spread.reduce((sum, part) => sum + part.spent, 0);
  const openPart = spread.find((part) => part.category === current?.head.category);

  const pick = (category) => { setTab(category); setQuery(""); setEditing(""); };

  // The budget gauge: the track ends at the larger of spent or budget; a dark tick marks the budget line,
  // and anything past the tick is hatched, so "over" reads without reading the numbers.
  const renderGauge = (item) => {
    const spent = Number(item.spent || 0);
    const budget = Number(item.budget || 0);
    const over = spent > budget;
    const max = Math.max(spent, budget) || 1;
    const status = STATUS[item.status] || STATUS.no_budget;
    const percent = budget > 0 ? (spent / budget) * 100 : 0;
    return (
      <>
        <div className={`eb-gauge tone-${status.tone}`} style={{ "--f": `${(spent / max) * 100}%`, "--t": `${(budget / max) * 100}%` }} role="img" aria-label={`${item.label}: ${over ? "over budget" : "within budget"}, ${numberFormat("en-PH", { maximumFractionDigits: 1 }).format(percent)} percent used`}>
          <i className="eb-gauge-fill" />
          {over && <i className="eb-gauge-past" />}
          <b className="eb-gauge-tick" />
        </div>
        <small className={`eb-gauge-note${over ? " is-over" : ""}`}>
          {over ? `${peso(spent - budget)} over` : `${peso(budget - spent)} left`} ({numberFormat("en-PH", { maximumFractionDigits: 1 }).format(percent)}%)
        </small>
      </>
    );
  };

  const renderRow = ({ item, group }) => {
    const status = STATUS[item.status] || STATUS.no_budget;
    const hasBudget = item.budget != null;
    const open = editing === item.category;
    return (
      <Fragment key={item.category}>
        <tr>
          <td className="eb-name">
            <Link to={`/admin/expenses-payroll/${item.category}`} title={`View expense records for ${item.label}`}>{item.label}</Link>
            {group && <small>In {group}</small>}
            {item.accountNote && <small title={item.accountNote}>{item.accountNote}</small>}
          </td>
          <td><span className={`eb-chip tone-${status.tone}`}>{status.label}</span></td>
          <td className="eb-num">{peso(item.spent)}</td>
          <td className="eb-num">{hasBudget ? peso(item.budget) : <span className="eb-dash">Not set</span>}</td>
          <td className="eb-usage">{hasBudget ? renderGauge(item) : <span className="eb-dash">Set a budget to start tracking</span>}</td>
          <td className="eb-actions">
            <button type="button" className="eb-link-btn" onClick={() => { setEditing(open ? "" : item.category); setAmount(hasBudget ? String(item.budget) : ""); }} aria-expanded={open}>
              {hasBudget ? "Edit" : "Set budget"}
            </button>
            <Link className="eb-icon-btn" to={`/admin/expenses-payroll/${item.category}`} aria-label={`View expense records for ${item.label}`} title="View expense records"><FileText size={15} aria-hidden="true" /></Link>
          </td>
        </tr>
        {open && (
          <tr className="eb-edit-row">
            <td colSpan={6}>
              <form className="eb-edit" onSubmit={(event) => saveBudget(event, item)}>
                <label>Budget for {monthLabel(month)}
                  <span className="eb-money"><b>₱</b><input autoFocus type="number" min="0" step="0.01" required value={amount} onChange={(event) => setAmount(event.target.value)} /></span>
                </label>
                <button type="button" className="eb-btn" onClick={() => setEditing("")}>Cancel</button>
                <button type="submit" className="eb-btn eb-btn-primary" disabled={saving}>{saving ? "Saving…" : "Save budget"}</button>
              </form>
            </td>
          </tr>
        )}
      </Fragment>
    );
  };

  const leftover = detail ? detail.budget - detail.spent : 0;
  const overGroup = detail?.hasBudget && leftover < 0;

  return (
    <section className="eb-panel" aria-label="Expense budget overview">
      <svg className="eb-ribbon" viewBox="0 0 24 52" aria-hidden="true"><path d="M0 0h24v52l-12-11L0 52z" fill="#be4d3a" /><path d="M4 0v44M20 0v44" stroke="#963322" strokeWidth="1" opacity=".45" /></svg>

      <header className="eb-head">
        <div className="eb-head-copy">
          <h2>Monthly budget overview</h2>
          <p className="eb-tagline">where the month&apos;s money went</p>
          <svg className="eb-flourish" viewBox="0 0 190 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true"><path d="M2 6h70M118 6h70" /><path d="M72 6c4-5 8-5 11 0s7 5 12 0c5 5 8 5 12 0s7-5 11 0" /><circle cx="95" cy="6" r="2" fill="currentColor" stroke="none" /></svg>
        </div>
        <div className="eb-head-actions">
          <div className="eb-stepper" role="group" aria-label="Month">
            <button type="button" onClick={() => onMonthChange(shiftMonth(month, -1))} aria-label="Previous month"><ChevronLeft size={16} aria-hidden="true" /></button>
            <input type="month" value={month} aria-label={`Month, currently ${monthLabel(month)}`} onChange={(event) => onMonthChange(event.target.value || month)} />
            <button type="button" onClick={() => onMonthChange(shiftMonth(month, 1))} aria-label="Next month"><ChevronRight size={16} aria-hidden="true" /></button>
          </div>
          <button type="button" className="eb-btn" onClick={load} disabled={loading}><RefreshCw size={14} aria-hidden="true" /> Refresh</button>
        </div>
      </header>

      <div className="eb-sum">
        <div className="eb-sum-main">
          <span className="eb-kicker">Spent in {monthLabel(month)}, from posted expenses</span>
          <div className="eb-total"><strong>{peso(summary.spent)}</strong>{budgetTotal > 0 && <span>of <b>{peso(budgetTotal)}</b> budgeted</span>}</div>
          {spreadTotal > 0 ? (
            <>
              <div className="eb-split" role="group" aria-label="Share of spending by group">
                {spread.map((part) => (
                  <button type="button" key={part.category} className={part.category === current?.head.category ? "is-on" : ""} style={{ flexGrow: part.spent, "--g": colorOf(part.category) }} onClick={() => pick(part.category)} title={`${part.label}: ${peso(part.spent)}`} aria-label={`${part.label}, ${peso(part.spent)}, show this group`} />
                ))}
              </div>
              <p className="eb-split-read">{openPart ? <><b>{openPart.label}</b> is {Math.round((openPart.spent / spreadTotal) * 100)}% of the month, {peso(openPart.spent)}</> : "Click a colour to open that group."}</p>
            </>
          ) : (
            <p className="eb-split-read">Nothing has been spent in {monthLabel(month)} yet. Posted expenses will fill this bar.</p>
          )}
        </div>
        <dl className="eb-ledger">
          {estimates.length > 0 && (
            <>
              <div title="Estimated from each utility's latest bill. Shown only; nothing is posted until the real bill is entered."><dt><Receipt size={14} aria-hidden="true" /> Bills not in yet</dt><span className="eb-dots" /><dd>≈ {peso(estimateTotal)}</dd></div>
              <small>{estimates.map((estimate) => `${estimate.label} ≈ ${peso(estimate.estimatedAmount)}`).join(" and ")} from their last bills</small>
            </>
          )}
          <div><dt><SquareCheck size={14} aria-hidden="true" /> Budgets set</dt><span className="eb-dots" /><dd>{summary.withBudget} of {summary.total}</dd></div>
          <div><dt><Coins size={14} aria-hidden="true" /> Without a budget</dt><span className="eb-dots" /><dd>{summary.total - summary.withBudget}</dd></div>
          <div className={summary.attention ? "is-bad" : ""}><dt><TriangleAlert size={14} aria-hidden="true" /> Needs attention</dt><span className="eb-dots" /><dd>{summary.attention}</dd></div>
        </dl>
      </div>

      {attention.length > 0 && (
        <div className="eb-attn" role="status">
          <span className="eb-pencil">take a look</span>
          {attention.map(({ item, section }) => (
            <button type="button" key={item.category} onClick={() => section && pick(section.head.category)}>
              {item.label.split(" (")[0]}<i>{item.status === "over_budget" ? "over" : `${Math.round(Number(item.percentUsed || 0))}%`}</i>
            </button>
          ))}
        </div>
      )}

      {error && <div className="eb-error" role="alert"><CircleAlert size={16} aria-hidden="true" /> {error}</div>}

      <div className="eb-work">
        <aside className="eb-rail">
          <label className="eb-search">
            <Search size={15} aria-hidden="true" />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search categories" aria-label="Search categories" />
            {query && <button type="button" className="eb-search-clear" onClick={() => setQuery("")} aria-label="Clear search"><X size={14} aria-hidden="true" /></button>}
          </label>
          <div className="eb-rail-title"><span>Groups</span><span>Spent</span></div>
          <ul className="eb-idx">
            {sections.map((section) => {
              const Icon = GROUP_ICONS[section.head.category] || Wallet;
              const { all, spent } = groupOf(section);
              const looks = all.filter(isAttention).length;
              const active = !needle && current?.head.category === section.head.category;
              return (
                <li key={section.head.category}>
                  <button type="button" className={active ? "is-on" : ""} style={{ "--g": colorOf(section.head.category) }} onClick={() => pick(section.head.category)} aria-current={active ? "true" : undefined}>
                    <Icon className="eb-gi" size={22} aria-hidden="true" strokeWidth={1.6} />
                    <span className="eb-idx-name">{section.head.label}</span>
                    <span className="eb-idx-amt">₱{Math.round(spent).toLocaleString("en-PH")}</span>
                    <span className="eb-idx-sub">{spreadTotal > 0 ? `${Math.round((spent / spreadTotal) * 100)}% of month` : "No spending yet"}{looks > 0 && <span className="eb-look">{looks} to look at</span>}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>

        <div className="eb-detail">
          {loading && <div className="eb-empty"><Wallet size={24} aria-hidden="true" /><strong>Loading budgets…</strong><span>Fetching spending for {monthLabel(month)}.</span></div>}
          {!loading && !current && !error && (
            <div className="eb-empty"><Search size={24} aria-hidden="true" /><strong>No categories yet</strong><span>Budget data will appear here once expense categories are available.</span></div>
          )}
          {!loading && current && (
            <>
              <div className="eb-d-head">
                <div>
                  <h3>{needle ? "Search results" : current.head.label}</h3>
                  <p>{needle ? `${rows.length} ${rows.length === 1 ? "category matches" : "categories match"} “${query.trim()}”` : <>{detail.all.length} {detail.all.length === 1 ? "category" : "categories"}. <Link to={`/admin/expenses-payroll/${current.head.category}`}>View all records</Link></>}</p>
                </div>
                {!needle && (
                  <div className="eb-d-tot">
                    <div><span>Spent</span><i className="eb-dots" /><b>{peso(detail.spent)}</b></div>
                    <div><span>Budgeted</span><i className="eb-dots" /><b>{detail.hasBudget ? peso(detail.budget) : "None yet"}</b></div>
                    <div className="is-final"><span>{overGroup ? "Over by" : "Left"}</span><i className="eb-dots" /><b className={overGroup ? "is-over" : ""}>{detail.hasBudget ? peso(Math.abs(leftover)) : "—"}</b></div>
                  </div>
                )}
              </div>
              <div className="eb-scroll">
                <table className="eb-table">
                  <thead>
                    <tr><th scope="col">Category</th><th scope="col">Status</th><th scope="col" className="eb-r">Spent</th><th scope="col" className="eb-r">Budget</th><th scope="col" className="eb-gcol">Spent against budget</th><th scope="col"><span className="eb-sr">Actions</span></th></tr>
                  </thead>
                  <tbody>
                    {rows.length ? rows.map(renderRow) : <tr><td colSpan={6} className="eb-none">Nothing called “{query.trim()}”. Clear the search to see every category.</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>

      <footer className="eb-foot">
        <span className="eb-legend">
          <span><span className="eb-gauge tone-ok eb-gauge-key" style={{ "--f": "60%", "--t": "100%" }}><i className="eb-gauge-fill" /></span>within budget</span>
          <span><span className="eb-gauge tone-over eb-gauge-key" style={{ "--f": "100%", "--t": "70%" }}><i className="eb-gauge-fill" /><i className="eb-gauge-past" /><b className="eb-gauge-tick" /></span>hatched part is over the line</span>
        </span>
        <span>{needle ? `Showing ${rows.length} of ${summary.total}` : detail ? `Showing ${rows.length} of ${detail.all.length}` : ""}</span>
      </footer>
    </section>
  );
}
