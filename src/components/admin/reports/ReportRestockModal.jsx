import { useState } from "react";
import { formatManilaDate } from "../../../../shared/manilaDate.js";
import { numberFormat } from "../../../../shared/intlCache.js";

const LOOKBACK_OPTIONS = [7, 14, 30];
const COVER_OPTIONS = [3, 7, 14];
const NOTE_TILTS = [-1.3, 0.9, -0.6, 1.2, -1, 0.5];

function formatPeso(value) {
  const num = Number(value || 0);
  return `₱${numberFormat("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num)}`;
}

function formatQty(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return "0";
  return numberFormat("en-US", { maximumFractionDigits: 3 }).format(num);
}

function getAllocationBadgeLabel(status) {
  if (status === "full") return "Funded";
  if (status === "partial") return "Partial";
  if (status === "skipped_budget") return "Skipped";
  if (status === "uncosted") return "No cost";
  if (status === "no_need") return "No refill";
  return "";
}

function pluralize(word, count) {
  if (count === 1) return word;
  return /(s|x|ch|sh)$/i.test(word) ? `${word}es` : `${word}s`;
}

function PackBreakdown({ item, m }) {
  if (m.pack) {
    const { size, price, unit, packs, totalQty, totalCost } = m.pack;
    return (
      <div className="pack-breakdown">
        <span className="pack-price-line">
          1 {unit} = {formatQty(size)} {item.unit} · {formatPeso(price)}
        </span>
        {packs > 0 && (
          <span className="pack-suggest-line">
            Buy {packs} {pluralize(unit, packs)} × {formatPeso(price)} = <strong>{formatPeso(totalCost)}</strong>
            <em> ({formatQty(totalQty)} {item.unit})</em>
          </span>
        )}
      </div>
    );
  }
  if (m.unitPrice != null) {
    return (
      <div className="pack-breakdown">
        <span className="pack-price-line">{formatPeso(m.unitPrice)} per {item.unit}</span>
      </div>
    );
  }
  return null;
}

function getRowModel(item, { packMode, hasBudget }) {
  const isPackActive = packMode
    && Number(item.contentsPerPackage) > 1
    && item.packEstimatedCost != null
    && Number(item.recommendedPacks) > 0;
  const targetQty = item.targetQty ?? (isPackActive ? item.packTotalQty : item.suggestedBuyQty);
  const targetCost = isPackActive ? item.packEstimatedCost : item.estimatedCost;
  const statusTone = item.urgencyTier === "velocity_alert"
    ? "velocity"
    : item.urgencyTier === "critical" || item.healthTone === "critical"
      ? "critical"
      : "low";
  const maxStock = Number(item.maximumStock);
  const packCount = hasBudget ? item.allocatedPacks : item.recommendedPacks;
  const packUnit = item.packageUnit || "pack";
  let packNote = "";
  if (isPackActive && packCount > 0) {
    packNote = `${packCount} ${packUnit}${packCount === 1 ? "" : "s"}`;
  } else if (!isPackActive && item.recommendedPacks > 0) {
    packNote = `≈ ${item.recommendedPacks} ${packUnit}${item.recommendedPacks === 1 ? "" : "s"}`;
  }
  // Real purchase info: what one pack costs and what the owner should actually buy.
  const packSize = Number(item.contentsPerPackage);
  const packPrice = Number(item.purchasePrice);
  const hasPackPrice = packSize > 1 && packPrice > 0;
  const suggestedPacks = hasPackPrice
    ? Number((isPackActive && hasBudget ? item.allocatedPacks : item.recommendedPacks) || 0)
    : 0;
  const pack = hasPackPrice
    ? {
        size: packSize,
        price: packPrice,
        unit: packUnit,
        packs: suggestedPacks,
        totalQty: suggestedPacks * packSize,
        totalCost: suggestedPacks * packPrice,
      }
    : null;
  const unitPrice = !hasPackPrice && item.costKnown && Number(item.unitCost) > 0
    ? Number(item.unitCost)
    : null;

  return {
    pack,
    unitPrice,
    targetQty,
    targetCost,
    displayQty: hasBudget ? item.allocatedQty : targetQty,
    displayCost: hasBudget ? item.allocatedCost : targetCost,
    statusTone,
    allocationBadge: hasBudget ? getAllocationBadgeLabel(item.allocationStatus) : "",
    isSkipped: hasBudget && item.allocationStatus === "skipped_budget",
    packNote,
    fillPct: maxStock > 0
      ? Math.max(3, Math.min(100, (Number(item.quantity || 0) / maxStock) * 100))
      : null,
  };
}

export function ReportRestockModal({
  isOpen,
  restockClosing,
  restockDialogRef,
  closeRestockModal,
  lowThreshold,
  restockItems,
  restockSummary,
  budgetAllocation,
  lookbackDays = 14,
  onLookbackDaysChange,
  coverDays = 7,
  onCoverDaysChange,
  budgetValue = "",
  onBudgetChange,
  packMode = false,
  hasPackItems = false,
  onTogglePackMode,
  smartLoading = false,
  smartError = "",
  restockNotice,
  handleCopyRestockList,
}) {
  const [viewMode, setViewMode] = useState("list");

  if (!isOpen) return null;

  const hasBudget = budgetAllocation?.budgetProvided != null;
  const totalEstimatedCost = Number(restockSummary?.totalEstimatedCost || 0);
  const uncostedCount = Number(restockSummary?.uncostedItemsCount || 0);

  return (
    <div
      className={`restock-modal-backdrop ${restockClosing ? "is-closing" : ""}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeRestockModal();
      }}
    >
      <section
        ref={restockDialogRef}
        tabIndex={-1}
        className="restock-modal restock-notebook"
        role="dialog"
        aria-modal="true"
        aria-labelledby="restock-modal-title"
        aria-describedby="restock-modal-description"
      >
        <div className="restock-notebook-spine" aria-hidden="true">
          {Array.from({ length: 11 }).map((_, idx) => (
            <span key={idx} className="notebook-ring-pair">
              <i className="notebook-ring-hole" />
              <b className="notebook-ring-wire" />
            </span>
          ))}
        </div>

        <div className="restock-notebook-ribbon" aria-hidden="true" />

        <div className="restock-notebook-page">
          <header className="restock-modal-header">
            <div className="restock-notebook-title-block">
              <div className="restock-notebook-meta-row">
                <span className="admin-report-eyebrow">Inventory requisition notebook</span>
                <span className="restock-notebook-date">
                  {formatManilaDate(new Date())}
                </span>
              </div>
              <h2 id="restock-modal-title">Smart Restock &amp; Purchase Planner</h2>
              <p id="restock-modal-description">
                Prioritized by stockout risk, sales velocity over the last {lookbackDays} days, and {coverDays}-day target cover (or {lowThreshold}% low-stock fallback).
              </p>
            </div>
            <button
              type="button"
              className="restock-modal-close"
              onClick={closeRestockModal}
              aria-label="Close restock notebook"
            >
              ×
            </button>
          </header>

          <div className="restock-smart-controls">
            <div className="restock-control-group">
              <span className="restock-control-label">Sales Window</span>
              <div className="restock-pill-row" role="group" aria-label="Sales window">
                {LOOKBACK_OPTIONS.map((days) => (
                  <button
                    key={days}
                    type="button"
                    className={`restock-pill-btn ${lookbackDays === days ? "is-active" : ""}`}
                    onClick={() => onLookbackDaysChange?.(days)}
                  >
                    {days}d
                  </button>
                ))}
              </div>
            </div>

            <div className="restock-control-group">
              <span className="restock-control-label">Cover Target</span>
              <div className="restock-pill-row" role="group" aria-label="Cover target">
                {COVER_OPTIONS.map((days) => (
                  <button
                    key={days}
                    type="button"
                    className={`restock-pill-btn ${coverDays === days ? "is-active" : ""}`}
                    onClick={() => onCoverDaysChange?.(days)}
                  >
                    {days}d
                  </button>
                ))}
              </div>
            </div>

            <div className="restock-control-group restock-budget-group">
              <label htmlFor="restock-budget-input" className="restock-control-label">
                Budget Today (₱)
              </label>
              <div className="restock-budget-input-wrap">
                <span className="restock-budget-prefix" aria-hidden="true">₱</span>
                <input
                  id="restock-budget-input"
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  className="restock-budget-input"
                  placeholder="No limit"
                  value={budgetValue}
                  onChange={(e) => onBudgetChange?.(e.target.value)}
                />
                {String(budgetValue).trim() !== "" && (
                  <button
                    type="button"
                    className="restock-budget-clear"
                    onClick={() => onBudgetChange?.("")}
                    aria-label="Clear budget"
                  >
                    ×
                  </button>
                )}
              </div>
            </div>

            {hasPackItems && (
              <div className="restock-control-group">
                <span className="restock-control-label">Purchase Mode</span>
                <button
                  type="button"
                  className={`restock-pack-toggle ${packMode ? "is-active" : ""}`}
                  aria-pressed={packMode}
                  onClick={onTogglePackMode}
                >
                  {packMode ? "✓ Buy in Full Packs" : "Buy in Full Packs"}
                </button>
              </div>
            )}
          </div>

          {smartError ? (
            <div className="restock-fallback-banner" role="status">
              <span aria-hidden="true">!</span>
              <span>Smart forecast unavailable — showing static low-stock refills.</span>
            </div>
          ) : null}

          <div className="restock-modal-summary">
            <div className="restock-summary-badge">
              <strong>{restockItems.length}</strong>
              <span>
                {restockItems.length === 1 ? "line item needs" : "line items need"} restocking
              </span>
              {smartLoading && <em className="restock-loading-pill">Updating forecast…</em>}
            </div>
            <div className="restock-summary-right">
              <div className="restock-summary-legend">
                <span className="legend-chip critical">
                  <i /> Out / Critical
                </span>
                <span className="legend-chip low">
                  <i /> Low (≤{lowThreshold}%)
                </span>
                <span className="legend-chip velocity">
                  <i /> Fast Moving (&lt;{coverDays}d)
                </span>
              </div>
              <div className="restock-view-toggle" role="group" aria-label="List layout">
                <button
                  type="button"
                  className={`restock-view-btn ${viewMode === "list" ? "is-active" : ""}`}
                  aria-pressed={viewMode === "list"}
                  onClick={() => setViewMode("list")}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                    <path d="M5 4h9M5 8h9M5 12h9M1.5 4h.01M1.5 8h.01M1.5 12h.01" />
                  </svg>
                  List
                </button>
                <button
                  type="button"
                  className={`restock-view-btn ${viewMode === "grid" ? "is-active" : ""}`}
                  aria-pressed={viewMode === "grid"}
                  onClick={() => setViewMode("grid")}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                    <rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" />
                    <rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" />
                  </svg>
                  Sticky notes
                </button>
              </div>
            </div>
          </div>

          {restockItems.length ? (
            <div className={`restock-notebook-body is-${viewMode}-view`}>
              {viewMode === "list" ? (
                <>
                  <div className="restock-list-head" aria-hidden="true">
                    <span>Buy list</span>
                    <span>Status</span>
                    <span>On hand</span>
                    <span>Suggested buy</span>
                    <span>Est. cost</span>
                  </div>
                  <ol className="restock-list">
                    {restockItems.map((item, idx) => {
                      const m = getRowModel(item, { packMode, hasBudget });
                      return (
                        <li
                          key={item.id}
                          className={`restock-list-row tone-${m.statusTone} ${m.isSkipped ? "is-skipped" : ""}`}
                          style={{ "--note-index": idx }}
                        >
                          <div className="list-item">
                            <span className="list-check" aria-hidden="true" />
                            <div className="list-item-text">
                              <strong title={item.item}>{item.item}</strong>
                              <small>
                                {item.category || "Uncategorized"}
                                {item.basis === "velocity" ? " · selling fast" : ""}
                                {item.lowData ? " · low data" : ""}
                                {item.exceedsMaxStock ? " · exceeds max" : ""}
                              </small>
                            </div>
                          </div>

                          <div className="list-status">
                            <span className={`restock-status ${m.statusTone}`}>
                              <span aria-hidden="true" />
                              {item.label}
                            </span>
                          </div>

                          <div className="list-stock">
                            <div className="list-stock-line">
                              <strong>{formatQty(item.quantity)}</strong>
                              <span>
                                / {item.maximumStock == null ? "no max" : formatQty(item.maximumStock)} {item.unit}
                              </span>
                            </div>
                            {m.fillPct != null && (
                              <div className="sticky-meter" aria-hidden="true">
                                <i style={{ width: `${m.fillPct}%` }} />
                              </div>
                            )}
                            <small className="list-burn">
                              {item.avgDailyUsage > 0
                                ? `${formatQty(item.avgDailyUsage)} ${item.unit}/day${item.daysOfStockLeft != null ? ` · ~${item.daysOfStockLeft}d left` : ""}`
                                : "no recent sales"}
                            </small>
                          </div>

                          <div className="list-buy">
                            {item.basis === "fallback" && item.maximumStock == null ? (
                              <span className="refill-unset">Set max stock first</span>
                            ) : (
                              <>
                                <strong className={`refill-tag ${hasBudget && item.allocatedQty === 0 ? "is-zero" : ""}`}>
                                  Buy +{formatQty(m.displayQty)} {item.unit}
                                </strong>
                                <PackBreakdown item={item} m={m} />
                                {hasBudget && m.allocationBadge && (
                                  <span className={`restock-alloc-badge status-${item.allocationStatus}`}>
                                    {m.allocationBadge}
                                    {item.allocationStatus === "partial" ? ` / ${formatQty(m.targetQty)}` : ""}
                                  </span>
                                )}
                              </>
                            )}
                          </div>

                          <div className="list-cost">
                            {!item.costKnown ? (
                              <span className="refill-unset">No cost set</span>
                            ) : (
                              <>
                                <strong className="cost-amount">{formatPeso(m.displayCost ?? 0)}</strong>
                                {hasBudget && item.allocationStatus === "partial" && m.targetCost != null && (
                                  <small className="cost-target-note">of {formatPeso(m.targetCost)}</small>
                                )}
                              </>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </>
              ) : (
                <ol className="restock-sticky-grid">
                  {restockItems.map((item, idx) => {
                    const m = getRowModel(item, { packMode, hasBudget });

                    return (
                      <li
                        key={item.id}
                        className={`restock-sticky tone-${m.statusTone} ${m.isSkipped ? "is-skipped" : ""}`}
                        style={{ "--note-index": idx, "--tilt": `${NOTE_TILTS[idx % NOTE_TILTS.length]}deg` }}
                      >
                        <span className="sticky-tape" aria-hidden="true" />

                        <div className="sticky-top">
                          <span className="sticky-number" aria-hidden="true">{idx + 1}</span>
                          <span className={`restock-status ${m.statusTone}`}>
                            <span aria-hidden="true" />
                            {item.label}
                          </span>
                        </div>

                        <h3 className="sticky-name" title={item.item}>{item.item}</h3>
                        <p className="sticky-category">{item.category || "Uncategorized"}</p>

                        <div className="sticky-stock">
                          <div className="sticky-stock-line">
                            <strong>{formatQty(item.quantity)} {item.unit}</strong>
                            <span>
                              of {item.maximumStock == null ? "no max set" : `${formatQty(item.maximumStock)} ${item.unit}`}
                            </span>
                          </div>
                          {m.fillPct != null && (
                            <div className="sticky-meter" aria-hidden="true">
                              <i style={{ width: `${m.fillPct}%` }} />
                            </div>
                          )}
                          <div className="sticky-burn">
                            {item.avgDailyUsage > 0 ? (
                              <>
                                <span>uses {formatQty(item.avgDailyUsage)} {item.unit}/day</span>
                                {item.daysOfStockLeft != null && (
                                  <strong>~{item.daysOfStockLeft}d left</strong>
                                )}
                              </>
                            ) : (
                              <span className="burn-idle">no recent sales</span>
                            )}
                          </div>
                        </div>

                        <div className="sticky-buy">
                          <span className="sticky-buy-label">Buy</span>
                          {item.basis === "fallback" && item.maximumStock == null ? (
                            <span className="refill-unset">Set max stock first</span>
                          ) : (
                            <div className="sticky-buy-body">
                              <strong className={`refill-tag ${hasBudget && item.allocatedQty === 0 ? "is-zero" : ""}`}>
                                +{formatQty(m.displayQty)} {item.unit}
                              </strong>
                            </div>
                          )}
                        </div>
                        <PackBreakdown item={item} m={m} />

                        <div className="sticky-bottom">
                          <div className="sticky-chips">
                            <span className={`restock-chip basis-${item.basis}`}>
                              {item.basis === "velocity" ? "Velocity" : "Max refill"}
                            </span>
                            {item.lowData && <span className="restock-chip warn">Low data</span>}
                            {item.exceedsMaxStock && <span className="restock-chip over">Exceeds max</span>}
                            {hasBudget && m.allocationBadge && (
                              <span className={`restock-alloc-badge status-${item.allocationStatus}`}>
                                {m.allocationBadge}
                                {item.allocationStatus === "partial" ? ` / ${formatQty(m.targetQty)}` : ""}
                              </span>
                            )}
                          </div>
                          <div className="sticky-cost">
                            {!item.costKnown ? (
                              <span className="refill-unset">No cost set</span>
                            ) : (
                              <>
                                <strong className="cost-amount">{formatPeso(m.displayCost ?? 0)}</strong>
                                {hasBudget && item.allocationStatus === "partial" && m.targetCost != null && (
                                  <small className="cost-target-note">of {formatPeso(m.targetCost)}</small>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          ) : (
            <div className="restock-empty-state">
              <span aria-hidden="true">✓</span>
              <strong>All pages clear — stock is healthy</strong>
              <p>No ingredients are below {lowThreshold}% of maximum stock or within {coverDays} days of stockout.</p>
            </div>
          )}

          <footer className="restock-modal-footer">
            <div className="restock-footer-meta">
              <div className="restock-footer-totals">
                <span>
                  Total Est. Cost: <strong>{formatPeso(totalEstimatedCost)}</strong>
                </span>
                {hasBudget && (
                  <>
                    <span>
                      Allocated: <strong>{formatPeso(budgetAllocation.allocatedTotalCost)}</strong>
                    </span>
                    <span>
                      Remaining: <strong>{formatPeso(budgetAllocation.budgetRemaining)}</strong>
                    </span>
                  </>
                )}
                {uncostedCount > 0 && (
                  <span className="restock-uncosted-note">
                    {uncostedCount} {uncostedCount === 1 ? "item has" : "items have"} no cost set
                  </span>
                )}
              </div>
              <p role="status" aria-live="polite">
                {restockNotice ||
                  "Copying also downloads a .txt checklist that can be opened in Notepad."}
              </p>
            </div>
            <div className="restock-footer-actions">
              <button
                type="button"
                className="restock-secondary-button"
                onClick={closeRestockModal}
              >
                Close Notebook
              </button>
              <button
                type="button"
                className="restock-copy-button"
                onClick={handleCopyRestockList}
                disabled={!restockItems.length}
              >
                Copy &amp; Download .txt
              </button>
            </div>
          </footer>
        </div>
      </section>
    </div>
  );
}
