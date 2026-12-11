import { useState } from "react";
import "../../../assets/css/admin/RestockJournal.css";
import { formatUnitCost } from "../../../utils/inventoryFormatting.js";
import { getWasteReasonMeta } from "../../../utils/wasteMeasurement.js";
import { formatManilaDateTime } from "../../../../shared/manilaDate.js";

export function InventoryMovementHistoryModal({
  movementHistory,
  closeMovementHistory,
  reverseInternalTarget,
  setReverseInternalTarget,
  reverseInternalReason,
  setReverseInternalReason,
  reverseInternalError,
  setReverseInternalError,
  reverseInternalInputRef,
  handleConfirmReverseInternalUse,
  reverseInternalUse,
  isSaving,
}) {
  if (!movementHistory.item) return null;
  return (
    <div className="admin-inventory-modal-backdrop" role="presentation" onClick={closeMovementHistory}>
      <section className="admin-inventory-modal inventory-history-modal" role="dialog" aria-modal="true" aria-labelledby="inventory-history-title" onClick={(event) => event.stopPropagation()}>
        <div className="admin-inventory-modal-header">
          <div>
            <span className="admin-inventory-eyebrow">AUDIT TRAIL</span>
            <h3 id="inventory-history-title">{movementHistory.item.item} history</h3>
            <p>Stock changes, quantities, and the account that recorded them.</p>
          </div>
          <button type="button" onClick={closeMovementHistory} aria-label="Close stock history">×</button>
        </div>
        {reverseInternalTarget && (
          <form
            onSubmit={handleConfirmReverseInternalUse}
            style={{
              marginBottom: "12px",
              padding: "12px",
              borderRadius: "10px",
              border: "1px solid #8b5e3c",
              background: "#fffaf3",
              display: "grid",
              gap: "8px",
            }}
          >
            <strong style={{ fontSize: "12px", color: "#382518" }}>
              Reverse Internal Store Use #{reverseInternalTarget.id} ({Math.abs(Number(reverseInternalTarget.quantityChange || 0))} {reverseInternalTarget.unit || movementHistory.item.unit})
            </strong>
            <label htmlFor="reverse-internal-reason" style={{ fontSize: "11.5px", fontWeight: 600, color: "#4a2c11", display: "grid", gap: "4px" }}>
              Audit Reversal Reason (min 3 characters)
              <input
                ref={reverseInternalInputRef}
                id="reverse-internal-reason"
                type="text"
                maxLength={255}
                value={reverseInternalReason}
                onChange={(e) => setReverseInternalReason(e.target.value)}
                placeholder="e.g. Logged twice by mistake"
                required
                style={{ padding: "8px 10px", borderRadius: "6px", border: "1px solid #8b5e3c", fontSize: "12px" }}
              />
            </label>
            {reverseInternalError && (
              <p className="inventory-form-error" role="alert" style={{ margin: 0, color: "#b91c1c" }}>{reverseInternalError}</p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                className="modal-cancel"
                disabled={isSaving}
                onClick={() => {
                  setReverseInternalTarget(null);
                  setReverseInternalReason("");
                  setReverseInternalError("");
                }}
              >
                Cancel
              </button>
              <button type="submit" className="modal-save" disabled={isSaving}>
                {isSaving ? "Reversing…" : "Confirm Reversal"}
              </button>
            </div>
          </form>
        )}
        {movementHistory.loading ? <p className="inventory-history-empty">Loading stock history…</p>
          : movementHistory.error ? <p className="inventory-history-error" role="alert">{movementHistory.error}</p>
            : movementHistory.rows.length ? (
              <div className="inventory-history-list">
                {movementHistory.rows.map((row) => (
                  <article className="inventory-history-row" key={row.id}>
                    <div>
                      <strong>
                        {row.type === "usage"
                          ? "Order usage"
                          : row.type === "restock"
                            ? "Restocked"
                            : row.type === "spoilage"
                              ? (row.orderId || row.orderNumber ? "Order void spoilage" : "Waste / Spoilage")
                              : row.type === "void_restore"
                                ? "Void stock restore"
                                : row.type === "internal_use"
                                  ? "Internal store use"
                                  : row.type === "opening_balance"
                                    ? "Opening stock"
                                    : "Stock adjustment"}
                        {row.wasteReason && (
                          <em className="inventory-history-waste-badge">
                            {getWasteReasonMeta(row.wasteReason).shortLabel}
                          </em>
                        )}
                        {row.isReversed && (
                          <em className="inventory-history-reversed-badge">Reversed</em>
                        )}
                      </strong>
                      <span>{row.note || "Inventory updated"}</span>
                      <small>{row.actor} · {formatManilaDateTime(row.timestamp)}</small>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flex: "0 0 auto" }}>
                      <b className={row.quantityChange > 0 ? "is-increase" : "is-decrease"}>{row.quantityChange > 0 ? "+" : ""}{row.quantityChange} {row.unit || movementHistory.item.unit}</b>
                      {row.type === "internal_use" && !row.isReversed && reverseInternalUse && (
                        <button
                          type="button"
                          aria-label={`Reverse internal store use #${row.id}`}
                          onClick={() => {
                            setReverseInternalTarget(row);
                            setReverseInternalReason("");
                            setReverseInternalError("");
                          }}
                          style={{
                            border: "1px solid #8b5e3c",
                            background: "#fff7ed",
                            color: "#3d230e",
                            borderRadius: "6px",
                            padding: "4px 9px",
                            fontSize: "11px",
                            fontWeight: 700,
                            cursor: "pointer",
                            minHeight: "30px",
                          }}
                        >
                          Reverse
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            ) : <p className="inventory-history-empty">No stock movements recorded yet.</p>}
      </section>
    </div>
  );
}

// Torn / shredded paper edges, generated once per open so every page looks a little different.
function tornPath(teeth, amp) {
  const top = [];
  const bottom = [];
  for (let i = 0; i <= teeth; i += 1) top.push(`${((i / teeth) * 100).toFixed(2)}% ${(Math.random() * amp).toFixed(1)}px`);
  for (let i = teeth; i >= 0; i -= 1) bottom.push(`${((i / teeth) * 100).toFixed(2)}% calc(100% - ${(Math.random() * amp).toFixed(1)}px)`);
  return `polygon(${top.concat(bottom).join(",")})`;
}

function shredPath() {
  const points = ["0 -24px", "100% -24px"];
  let x = 100;
  while (x > 0) {
    const width = 2 + Math.random() * 3.2;
    const height = 6 + Math.random() * 30;
    points.push(`${x.toFixed(2)}% calc(100% - ${height.toFixed(0)}px)`, `${Math.max(0, x - width).toFixed(2)}% calc(100% - ${(height + Math.random() * 3 - 1.5).toFixed(0)}px)`);
    x -= width;
  }
  return `polygon(${points.join(",")})`;
}

function PackBagIcon() {
  return (
    <svg viewBox="0 0 26 30" aria-hidden="true">
      <path d="M5 9 L21 9 L23 27 Q13 29.5 3 27 Z" fill="#f8d98a" stroke="#a8651f" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M5 9 Q13 5 21 9" fill="none" stroke="#a8651f" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M9 17 q4 3 8 0" fill="none" stroke="#c9726a" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M11 4 l2-3 2 3" fill="none" stroke="#e8a9a0" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function InventoryRestockModal(props) {
  if (!props.restockItem) return null;
  // Keyed so the pack/unit switcher starts fresh each time the modal opens.
  return <InventoryRestockForm key={props.restockItem.id} {...props} />;
}

function InventoryRestockForm({
  restockItem,
  closeRestockModal,
  handleRestock,
  restockQuantity,
  setRestockQuantity,
  restockBatchCost,
  setRestockBatchCost,
  restockCreditAccountCode,
  setRestockCreditAccountCode,
  restockDiluteZeroCost,
  setRestockDiluteZeroCost,
  restockSupplierName,
  setRestockSupplierName,
  restockReferenceNo,
  setRestockReferenceNo,
  actionError,
  isSaving,
}) {
  const packSize = Number(restockItem.contentsPerPackage);
  const hasPack = Number.isFinite(packSize) && packSize > 1;
  const packLabel = String(restockItem.packageUnit || "pack");
  const packLabelPlural = /(s|x|ch|sh)$/i.test(packLabel) ? `${packLabel}es` : `${packLabel}s`;
  const [mode, setMode] = useState(hasPack ? "pack" : "unit");
  // Opening the modal may prefill the grams needed to reach the maximum; show that as packs.
  const [packCount, setPackCount] = useState(() => (
    hasPack && Number(restockQuantity) > 0 ? String(Math.round((Number(restockQuantity) / packSize) * 100) / 100) : ""
  ));
  const isPackMode = hasPack && mode === "pack";
  const addQty = Number(restockQuantity);
  const currentQty = Number(restockItem.quantity || 0);
  const newTotal = currentQty + (Number.isFinite(addQty) ? addQty : 0);
  const maxStock = restockItem.maximumStock == null ? null : Number(restockItem.maximumStock);
  const overMax = maxStock != null && Number.isFinite(maxStock) && addQty > 0 && newTotal > maxStock;
  const fmt = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });

  const switchMode = (next) => {
    setMode(next);
    setPackCount("");
    setRestockQuantity("");
  };
  const handlePackCountChange = (value) => {
    setPackCount(value);
    const count = Number(value);
    setRestockQuantity(value === "" || !Number.isFinite(count) ? "" : String(Math.round(count * packSize * 100) / 100));
  };

  const [pageClip] = useState(() => shredPath());
  const [scrapClip] = useState(() => tornPath(46, 5));
  const paid = restockBatchCost === "" ? null : Number(restockBatchCost);
  const hasMax = maxStock != null && Number.isFinite(maxStock) && maxStock > 0;
  const havePct = hasMax ? Math.min((currentQty / maxStock) * 100, 100) : 0;
  const addPct = hasMax && addQty > 0 ? Math.max(Math.min((addQty / maxStock) * 100, 100 - havePct), 0) : 0;
  const stepSize = isPackMode ? 1 : (restockItem.unit === "g" || restockItem.unit === "ml" ? 50 : 1);
  const bumpAmount = (direction) => {
    const base = Number(isPackMode ? packCount : restockQuantity) || 0;
    const next = Math.round((base + direction * stepSize) * 100) / 100;
    const text = next > 0 ? String(next) : "";
    if (isPackMode) handlePackCountChange(text);
    else setRestockQuantity(text);
  };
  const wholePacks = isPackMode ? Math.floor(Number(packCount) || 0) : 0;
  const partialPack = isPackMode && (Number(packCount) || 0) % 1 > 0;
  const showCostPreview = addQty > 0 && paid != null && (paid > 0 || (paid === 0 && restockDiluteZeroCost));
  const newAvgCost = showCostPreview && currentQty + addQty > 0
    ? ((Math.max(0, currentQty) * Number(restockItem.unitCost || 0)) + paid) / (Math.max(0, currentQty) + addQty)
    : null;
  const today = new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

  return (
    <div className="rj-backdrop" role="presentation" onClick={closeRestockModal}>
      <div className="rj-sheet" onClick={(event) => event.stopPropagation()}>
        <form className="rj-page" style={{ clipPath: pageClip }} onSubmit={handleRestock} role="dialog" aria-modal="true" aria-labelledby="restock-dialog-title" autoComplete="off">
          <span className="rj-washi" aria-hidden="true" />
          <div className="rj-holes" aria-hidden="true"><i /><i /><i /><i /></div>
          <button type="button" className="rj-close" onClick={closeRestockModal} disabled={isSaving} aria-label="Close restock form">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" /></svg>
          </button>

          <header className="rj-head">
            <h3 id="restock-dialog-title">Restock</h3>
            <span className="rj-item">
              {restockItem.item}
              <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><path d="M1 5 C 15 1, 30 8, 48 4 S 80 2, 99 5" /></svg>
            </span>
          </header>

          <div className="rj-content">
            <div className="rj-shelf">
              <div className="rj-shelf-line">
                <span>On the shelf <b>{fmt(currentQty)} {restockItem.unit}</b></span>
                <span>{hasMax ? <>room for <b>{fmt(Math.max(maxStock - currentQty, 0))} {restockItem.unit}</b> more</> : "no maximum set"}</span>
              </div>
              {hasMax && (
                <div className="rj-gauge" aria-hidden="true">
                  <div className="rj-have" style={{ width: `${havePct}%` }} />
                  <div className={`rj-add${overMax ? " is-over" : ""}`} style={{ left: `${havePct}%`, width: `${addPct}%` }} />
                  <div className="rj-max" />
                </div>
              )}
            </div>

            {hasPack && (
              <p className="rj-ask">
                <span>Add stock by</span>
                <span className="rj-modes" role="radiogroup" aria-label="Add stock by">
                  <button type="button" role="radio" aria-checked={isPackMode} onClick={() => switchMode("pack")}>{packLabelPlural}</button>
                  <button type="button" role="radio" aria-checked={!isPackMode} onClick={() => switchMode("unit")}>{restockItem.unit}</button>
                </span>
              </p>
            )}

            <div className="rj-amount">
              <button type="button" className="rj-step" onClick={() => bumpAmount(-1)} aria-label="Less">
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10" /></svg>
              </button>
              <input
                className="rj-num"
                autoFocus
                type="number"
                inputMode="decimal"
                min="0.01"
                step="any"
                placeholder="0"
                value={isPackMode ? packCount : restockQuantity}
                onChange={(event) => (isPackMode ? handlePackCountChange(event.target.value) : setRestockQuantity(event.target.value))}
                aria-label={isPackMode ? `How many ${packLabelPlural}` : `Amount to add in ${restockItem.unit}`}
                required
              />
              <button type="button" className="rj-step" onClick={() => bumpAmount(1)} aria-label="More">
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
              </button>
              <span className="rj-times">
                {isPackMode ? <><b>{packLabelPlural}</b> × {fmt(packSize)} {restockItem.unit}</> : <><b>{restockItem.unit}</b> to add</>}
              </span>
            </div>
            {isPackMode && addQty > 0 && (
              <div className="rj-tally" aria-hidden="true">
                {Array.from({ length: Math.min(wholePacks, 10) }, (_, index) => <PackBagIcon key={index} />)}
                {partialPack && <span className="rj-more">+ a bit</span>}
                {wholePacks > 10 && <span className="rj-more">+{wholePacks - 10}</span>}
              </div>
            )}

            <div className="rj-blank rj-blank-first">
              <label htmlFor="restock-paid">Paid</label>
              <span className="rj-peso">₱</span>
              <input id="restock-paid" type="number" min="0" step="0.01" inputMode="decimal" value={restockBatchCost} onChange={(event) => setRestockBatchCost(event.target.value)} placeholder="total for this batch (optional)" />
            </div>
            {paid != null && paid > 0 && addQty > 0 && (
              <p className="rj-note-hand">that's about ₱{formatUnitCost(paid / addQty)} per {restockItem.unit}</p>
            )}
            {paid != null && paid > 0 && (
              <div className="rj-blank">
                <label htmlFor="restock-source">paid from</label>
                <select id="restock-source" value={restockCreditAccountCode} onChange={(event) => setRestockCreditAccountCode(event.target.value)}>
                  <option value="1010">Cash drawer</option>
                  <option value="1020">GCash wallet</option>
                  <option value="1030">Store bank</option>
                  <option value="1040">Owner reserve</option>
                  <option value="2010">Pay the supplier later (unpaid bill)</option>
                  <option value="3010">Owner puts in new money</option>
                </select>
              </div>
            )}
            {paid === 0 && (
              <label className="rj-check">
                <input type="checkbox" checked={restockDiluteZeroCost} onChange={(event) => setRestockDiluteZeroCost(event.target.checked)} />
                <span>Free or bonus batch: lower the average unit cost</span>
              </label>
            )}
            <div className="rj-blank">
              <div className="rj-grow"><label htmlFor="restock-supplier">from</label><input id="restock-supplier" type="text" maxLength={120} value={restockSupplierName} onChange={(event) => setRestockSupplierName(event.target.value)} placeholder="supplier" /></div>
              <div className="rj-grow"><label htmlFor="restock-ref">receipt no.</label><input id="restock-ref" type="text" maxLength={80} value={restockReferenceNo} onChange={(event) => setRestockReferenceNo(event.target.value)} placeholder="INV-2026-041" /></div>
            </div>

            <div className="rj-scrap-wrap">
              <span className="rj-tape" aria-hidden="true" />
              <div className={`rj-scrap${overMax ? " is-over" : ""}`} style={{ clipPath: scrapClip }} aria-live="polite">
                <div className="rj-scrap-top"><strong>Log entry</strong><span>{today}</span></div>
                {addQty > 0 ? (
                  <>
                    <div className="rj-entry">
                      <span className="rj-plus">+ {fmt(addQty)}<em>{restockItem.unit}</em></span>
                      <span className="rj-after">{fmt(currentQty)} → <b>{fmt(newTotal)}</b> {restockItem.unit}</span>
                    </div>
                    <p className="rj-scrap-note">
                      {overMax
                        ? `${fmt(newTotal - maxStock)} ${restockItem.unit} over the max. You can still save it.`
                        : hasMax && newTotal === maxStock ? "Shelf will be exactly full."
                        : hasMax ? `${fmt(maxStock - newTotal)} ${restockItem.unit} of room left.` : "Added to your current stock."}
                    </p>
                    {newAvgCost != null && (
                      <p className="rj-scrap-cost">New average cost: ₱{formatUnitCost(newAvgCost)} / {restockItem.unit} (was ₱{formatUnitCost(restockItem.unitCost)})</p>
                    )}
                  </>
                ) : (
                  <p className="rj-scrap-empty">Nothing written yet. Pick an amount and the new stock shows up here.</p>
                )}
              </div>
            </div>
            {actionError && <p className="rj-error" role="alert">{actionError}</p>}
          </div>

          <div className="rj-actions">
            <button type="button" className="rj-cancel" onClick={closeRestockModal} disabled={isSaving}>Cancel</button>
            <button type="submit" className="rj-confirm" disabled={isSaving || !(addQty > 0)}>{isSaving ? "Adding stock…" : "Confirm restock"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function InventoryArchiveConfirmModal({
  itemToDelete,
  actionError,
  isSaving,
  onCancel,
  onConfirm,
}) {
  if (!itemToDelete) return null;
  return (
    <div className="admin-inventory-modal-backdrop" role="presentation" onClick={() => !isSaving && onCancel()}>
      <section className="admin-inventory-modal inventory-delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-dialog-title" onClick={(event) => event.stopPropagation()}>
        <div className="admin-inventory-modal-header">
          <div>
            <span className="admin-inventory-eyebrow">MOVE TO ARCHIVE</span>
            <h3 id="delete-dialog-title">Archive {itemToDelete.item}?</h3>
            <p>This item will be safely moved to the <strong>Archive</strong> for 30 days before permanent deletion. You can restore it anytime from Management → Archive!</p>
          </div>
        </div>
        {actionError && <p className="inventory-form-error" role="alert">{actionError}</p>}
        <div className="admin-inventory-modal-actions">
          <button type="button" className="modal-cancel" onClick={onCancel} disabled={isSaving}>Cancel</button>
          <button type="button" className="inventory-delete-confirm" onClick={onConfirm} disabled={isSaving}>
            {isSaving ? "Archiving…" : "Move to Archive"}
          </button>
        </div>
      </section>
    </div>
  );
}

export function InventoryInternalUseModal({
  internalUseItem,
  closeInternalUseModal,
  handleInternalUseSubmit,
  quickPicks,
  accountOptions,
  internalUseAccount,
  setInternalUseAccount,
  internalUseQty,
  setInternalUseQty,
  internalUseNote,
  setInternalUseNote,
  actionError,
  isSaving,
}) {
  if (!internalUseItem) return null;
  return (
    <div
      className="admin-inventory-modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!isSaving) closeInternalUseModal();
      }}
    >
      <form
        className="admin-inventory-modal inventory-action-modal"
        onSubmit={handleInternalUseSubmit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="internal-use-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="admin-inventory-modal-header">
          <div>
            <span className="admin-inventory-eyebrow">INTERNAL STORE USE</span>
            <h3 id="internal-use-dialog-title">Use {internalUseItem.item}</h3>
            <p>Available on hand: {internalUseItem.quantity} {internalUseItem.unit} · Moves the cost from your inventory value to a running cost.</p>
          </div>
          <button
            type="button"
            onClick={closeInternalUseModal}
            disabled={isSaving}
            aria-label="Close store use form"
          >
            ×
          </button>
        </div>
        <fieldset style={{ border: "none", padding: 0, margin: "0 0 0.75rem 0" }}>
          <legend style={{ fontSize: "12px", fontWeight: 700, color: "#4a2c11", marginBottom: "6px" }}>
            1. Quick-Pick Reason *
          </legend>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "8px" }}>
            {quickPicks.map((pick) => {
              const selected = internalUseAccount === pick.code;
              return (
                <button
                  key={pick.code}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setInternalUseAccount(pick.code)}
                  style={{
                    textAlign: "left",
                    padding: "10px 11px",
                    minHeight: "52px",
                    borderRadius: "9px",
                    border: selected ? "2px solid #603b26" : "1px solid #8b5e3c",
                    background: selected ? "#fff7ed" : "#ffffff",
                    color: "#382518",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                  }}
                >
                  <strong style={{ fontSize: "12px", display: "flex", alignItems: "center", gap: "5px" }}>
                    <span aria-hidden="true">{selected ? "●" : "○"}</span>
                    {pick.title}
                  </strong>
                  <span style={{ fontSize: "11px", color: "#6b5847" }}>{pick.subtitle}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
        <label htmlFor="internal-use-account" className="inventory-restock-field" style={{ marginBottom: "0.75rem" }}>
          What it was used for
          <select
            id="internal-use-account"
            value={internalUseAccount}
            onChange={(event) => setInternalUseAccount(event.target.value)}
          >
            {accountOptions.map((opt) => (
              <option key={opt.code} value={opt.code}>{opt.label}</option>
            ))}
          </select>
          <small style={{ color: "#6b5847" }}>
            {(accountOptions.find((opt) => opt.code === internalUseAccount) || accountOptions[0]).hint}
          </small>
        </label>
        <label htmlFor="internal-use-qty" className="inventory-restock-field">
          Quantity ({internalUseItem.unit})
          <input
            id="internal-use-qty"
            type="number"
            inputMode="decimal"
            min="0.000001"
            max={Number(internalUseItem.quantity || 0) || undefined}
            step="any"
            value={internalUseQty}
            onChange={(event) => setInternalUseQty(event.target.value)}
            placeholder={`Max ${internalUseItem.quantity}`}
            required
          />
        </label>
        <label htmlFor="internal-use-note" className="inventory-restock-field" style={{ marginTop: "0.75rem" }}>
          Note / Crew / Shift — Optional
          <input
            id="internal-use-note"
            type="text"
            maxLength={420}
            value={internalUseNote}
            onChange={(event) => setInternalUseNote(event.target.value)}
            placeholder="e.g. Afternoon crew meal, kitchen sanitation refill, LPG tank opened"
          />
        </label>
        {actionError && <p className="inventory-form-error" role="alert">{actionError}</p>}
        <div className="admin-inventory-modal-actions">
          <button
            type="button"
            className="modal-cancel"
            onClick={closeInternalUseModal}
            disabled={isSaving}
          >
            Cancel
          </button>
          <button type="submit" className="modal-save" disabled={isSaving}>
            {isSaving ? "Recording…" : "Record Store Use"}
          </button>
        </div>
      </form>
    </div>
  );
}
