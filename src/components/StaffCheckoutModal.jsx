import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CreditCard, Printer, X } from "lucide-react";

import cashIcon from "../assets/images/icon/cash.svg";
import gcashIcon from "../assets/images/icon/gcash.svg";
import { useAuth } from "../context/AuthContext.jsx";
import { useBusiness } from "../context/BusinessContext.jsx";
import { PAYMENT_STATUS_PAID, useOrders } from "../context/OrdersContext.jsx";
import { apiRequest } from "../utils/api.js";
import { createClientRequestId } from "../utils/clientRequestId.js";
import { computeOrderTotals } from "../../shared/costing.js";
import "../assets/css/staff/staff-checkout.css";

// `id` values are what the server stores; labels and hints are what the cashier reads.
const PAYMENT_METHODS = [
  { id: "Cash", label: "Cash", hint: "Bills and coins", icon: cashIcon },
  { id: "GCash", label: "GCash", hint: "They scan your QR", icon: gcashIcon },
  { id: "Card", label: "Card", hint: "Tap or swipe", icon: null },
];

const SERVICE_TYPES = [
  { id: "Dine-in", label: "Eat here" },
  { id: "Takeout", label: "Take out" },
  { id: "Counter", label: "Pick up at counter" },
];

const QUICK_CASH = [50, 100, 200, 500, 1000];

const peso = (value) => `₱${Number(value || 0).toFixed(2)}`;

// The POS terminal name staff set in Staff Settings; saved on the order so the receipt shows it.
function readStationName() {
  try {
    const prefs = JSON.parse(localStorage.getItem("amaya-staff-preferences") || "{}");
    return String(prefs.stationName || "").trim() || "POS Terminal #1";
  } catch {
    return "POS Terminal #1";
  }
}

// The VAT rate the server actually charged, worked back from the saved amounts.
function vatRateFromOrder(order) {
  const taxAmount = Number(order?.taxAmount || 0);
  const taxable = Number(order?.subtotal || 0) - Number(order?.discountAmount || 0);
  if (!(taxAmount > 0) || !(taxable > 0)) return 0;
  return Math.round((taxAmount / taxable) * 100);
}

/**
 * Checkout popup for the staff POS. Opens over the Menu page when the cashier
 * presses "Place Order & Checkout", takes payment, saves the order and then
 * goes to the receipt page.
 */
export default function StaffCheckoutModal({
  order = [],
  customerName: initialCustomer = "Walk-in Customer",
  orderType: initialType = "Dine-in",
  notes = "",
  onClose,
}) {
  const navigate = useNavigate();
  const { addOrder } = useOrders() || {};
  const { user } = useAuth() || {};
  const { businessSettings } = useBusiness() || {};

  const discountPresets = useMemo(
    () => (Array.isArray(businessSettings?.discountPresets) ? businessSettings.discountPresets : []),
    [businessSettings],
  );
  const vatEnabled = Boolean(businessSettings?.vatEnabled);
  const vatRatePercent = vatEnabled ? Number(businessSettings?.vatRatePercent || 0) : 0;
  const enforceShiftGate = Boolean(businessSettings?.enforceShiftGate);
  const requireKitchenNoteApproval = Boolean(businessSettings?.requireKitchenNoteApproval);

  const [customerName, setCustomerName] = useState(
    initialCustomer === "Walk-in Customer" ? "" : initialCustomer,
  );
  const [orderType, setOrderType] = useState(initialType);
  const [selectedPayment, setSelectedPayment] = useState("Cash");
  const [selectedDiscountLabel, setSelectedDiscountLabel] = useState("");
  const [cashTendered, setCashTendered] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [activeSession, setActiveSession] = useState(undefined);
  const [sessionError, setSessionError] = useState("");
  const [noteGuardWarning, setNoteGuardWarning] = useState("");
  const [noteGuardAcknowledged, setNoteGuardAcknowledged] = useState(false);
  const orderRequestIdRef = useRef(null);
  const dialogRef = useRef(null);
  const cashInputRef = useRef(null);

  // ---------------------------------------------------------- shift check
  const syncSession = useCallback(() => {
    let active = true;
    apiRequest("/sessions/current")
      .then((res) => {
        if (!active) return;
        setSessionError("");
        setActiveSession(res?.session || null);
      })
      .catch((error) => {
        if (!active) return;
        setActiveSession(undefined);
        setSessionError(error?.message || "The server did not answer.");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let cleanup = syncSession();
    const onSessionChanged = () => {
      cleanup?.();
      cleanup = syncSession();
    };
    window.addEventListener("amaya:session-changed", onSessionChanged);
    return () => {
      cleanup?.();
      window.removeEventListener("amaya:session-changed", onSessionChanged);
    };
  }, [syncSession]);

  // ------------------------------------------------- focus, Escape, restore
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const focusTimer = window.setTimeout(() => cashInputRef.current?.focus(), 60);
    return () => {
      window.clearTimeout(focusTimer);
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, []);

  const requestClose = useCallback(() => {
    if (!isSubmitting) onClose?.();
  }, [isSubmitting, onClose]);

  const handleDialogKeyDown = (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) return;
    const focusable = dialogRef.current.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // --------------------------------------------------------------- totals
  const activeDiscountPreset = useMemo(
    () => discountPresets.find((p) => p.label === selectedDiscountLabel) || null,
    [discountPresets, selectedDiscountLabel],
  );
  const { subtotal, discountAmount, taxAmount, grandTotal } = useMemo(
    () => computeOrderTotals({
      items: order,
      discountPct: activeDiscountPreset?.pct || 0,
      vatEnabled,
      vatRatePercent,
    }),
    [activeDiscountPreset, order, vatEnabled, vatRatePercent],
  );
  const shiftGateBlocked = enforceShiftGate && (activeSession === null || Boolean(sessionError));

  const totalItems = useMemo(
    () => order.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    [order],
  );

  const isCash = selectedPayment === "Cash";
  const hasTypedCash = String(cashTendered).trim() !== "";
  const tenderedAmount = isCash ? (hasTypedCash ? Number(cashTendered) : grandTotal) : grandTotal;
  const changeDue = Math.max(0, (Number.isFinite(tenderedAmount) ? tenderedAmount : 0) - grandTotal);
  const isShort = isCash && hasTypedCash && (Number.isNaN(tenderedAmount) || tenderedAmount < grandTotal);
  const shortBy = isShort ? grandTotal - (Number.isFinite(tenderedAmount) ? tenderedAmount : 0) : 0;
  const quickCash = QUICK_CASH.filter((amount) => amount >= grandTotal).slice(0, 4);

  const itemInstructionsSummary = useMemo(
    () => order
      .map((item) => {
        const noteText = String(item.instructions || item.notes || "").trim();
        return noteText ? `${item.title}: ${noteText}` : null;
      })
      .filter(Boolean)
      .join("; "),
    [order],
  );

  const canConfirm = order.length > 0 && !isShort && !isSubmitting && !shiftGateBlocked;

  // ---------------------------------------------------------------- save
  const handleConfirmOrder = async () => {
    if (!canConfirm) return;

    setSubmitError("");
    setIsSubmitting(true);

    const baseNotes = String(notes || "").trim();
    const combinedNotes = [
      baseNotes,
      itemInstructionsSummary && !baseNotes.includes(itemInstructionsSummary) ? itemInstructionsSummary : "",
    ]
      .filter(Boolean)
      .join(" | ");

    if (requireKitchenNoteApproval && combinedNotes && !noteGuardAcknowledged) {
      try {
        const guard = await apiRequest("/decisions/order-guard", {
          method: "POST",
          body: JSON.stringify({ note: combinedNotes, total: grandTotal }),
        });
        const answers = guard?.answers || {};
        const flaggedUnpaid = Boolean(answers.requests_unpaid_extra_addon?.value ?? answers.requests_unpaid_extra_addon?.answer);
        const flaggedAllergy = Boolean(answers.contains_allergy_or_dietary_warning?.value ?? answers.contains_allergy_or_dietary_warning?.answer);
        if (flaggedUnpaid || flaggedAllergy) {
          setIsSubmitting(false);
          setNoteGuardAcknowledged(true);
          setNoteGuardWarning(
            flaggedUnpaid
              ? "The kitchen note asks for extras that aren't on the bill. Check with the customer, then press the button again."
              : "The kitchen note mentions an allergy or diet need. Let the kitchen know, then press the button again.",
          );
          return;
        }
      } catch {
        // The note checker is optional; if it is down, checkout carries on.
      }
    }

    if (!orderRequestIdRef.current) {
      orderRequestIdRef.current = createClientRequestId("ord");
    }

    const stationName = readStationName();

    let savedOrder;
    if (addOrder) {
      try {
        savedOrder = await addOrder({
          items: order,
          customerName: customerName.trim() || "Walk-in Customer",
          type: orderType,
          paymentMethod: selectedPayment,
          discountLabel: activeDiscountPreset ? activeDiscountPreset.label : undefined,
          cashTendered: isCash ? tenderedAmount : grandTotal,
          notes: combinedNotes || undefined,
          stationName,
          clientRequestId: orderRequestIdRef.current,
        });
        orderRequestIdRef.current = null;
      } catch (error) {
        setIsSubmitting(false);
        setSubmitError(
          error?.message || "The order wasn't saved. Check that your shift is open and the items are in stock, then try again.",
        );
        return;
      }
    } else {
      orderRequestIdRef.current = null;
    }

    const orderId = savedOrder?.id || `AM-${String(Date.now()).slice(-6)}`;
    const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    const persistedTotal = num(savedOrder?.total, grandTotal);

    navigate("/staff/receipt", {
      state: {
        order: savedOrder?.items?.length ? savedOrder.items : order,
        customerName: savedOrder?.customer || customerName.trim() || "Walk-in Customer",
        orderType: savedOrder?.type || orderType,
        paymentMethod: savedOrder?.paymentMethod || selectedPayment,
        paymentStatus: savedOrder?.payment || PAYMENT_STATUS_PAID,
        cashTendered: isCash ? num(savedOrder?.cashTendered, tenderedAmount) : persistedTotal,
        changeDue: isCash ? num(savedOrder?.changeDue, changeDue) : 0,
        subtotal: num(savedOrder?.subtotal, subtotal),
        discountAmount: num(savedOrder?.discountAmount, discountAmount),
        discountLabel: savedOrder?.discountLabel || activeDiscountPreset?.label || "",
        taxAmount: num(savedOrder?.taxAmount, taxAmount),
        vatRatePercent: savedOrder ? vatRateFromOrder(savedOrder) : vatRatePercent,
        total: persistedTotal,
        orderId,
        cashierName: savedOrder?.cashier || user?.displayName || "Cashier 1",
        stationName: savedOrder?.station || stationName,
        createdAt: savedOrder?.createdAt,
        notes: combinedNotes || undefined,
      },
    });
  };

  // -------------------------------------------------------------- render
  const blockingMessage = sessionError
    ? "We couldn't check whether your shift is open."
    : shiftGateBlocked
      ? "Open your shift first. Use the Open Shift button at the top of the menu, then come back here."
      : "";

  let confirmHint = "";
  if (isShort) confirmHint = `They still need to pay ${peso(shortBy)}.`;
  else if (shiftGateBlocked) confirmHint = "Open your shift to take payment.";
  else if (!isCash) confirmHint = `Check the ${selectedPayment} payment went through first.`;

  return (
    <div className="pos-checkout-backdrop">
      <div
        ref={dialogRef}
        className="pos-checkout"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pos-checkout-title"
        onKeyDown={handleDialogKeyDown}
      >
        <header className="pos-checkout-head">
          <div>
            <h2 id="pos-checkout-title">Take payment</h2>
            <p>
              {totalItems} item{totalItems === 1 ? "" : "s"} for {customerName.trim() || "a walk-in customer"}
            </p>
          </div>
          <button type="button" className="pos-checkout-close" onClick={requestClose} aria-label="Close and go back to the order" disabled={isSubmitting}>
            <X size={20} strokeWidth={2.2} aria-hidden="true" />
          </button>
        </header>

        <div className="pos-checkout-body">
          <div className="pos-checkout-steps">
            {(blockingMessage || submitError || noteGuardWarning) && (
              <div className="pos-checkout-alerts">
                {blockingMessage && (
                  <div className="pos-checkout-alert is-stop" role="alert">
                    <span>{blockingMessage}</span>
                    {sessionError && (
                      <button type="button" onClick={() => { setSessionError(""); syncSession(); }}>Try again</button>
                    )}
                  </div>
                )}
                {submitError && (
                  <div className="pos-checkout-alert is-stop" role="alert">
                    <span>{submitError}</span>
                    <button type="button" onClick={() => setSubmitError("")} aria-label="Hide this message">Hide</button>
                  </div>
                )}
                {noteGuardWarning && (
                  <div className="pos-checkout-alert is-check" role="status">
                    <span>{noteGuardWarning}</span>
                  </div>
                )}
              </div>
            )}

            <section className="pos-step" aria-labelledby="pos-step-where">
              <h3 id="pos-step-where"><span className="pos-step-num" aria-hidden="true">1</span>Where will they eat?</h3>
              <div className="pos-choice-row" role="radiogroup" aria-labelledby="pos-step-where">
                {SERVICE_TYPES.map((type) => (
                  <button
                    key={type.id}
                    type="button"
                    role="radio"
                    aria-checked={orderType === type.id}
                    className={`pos-choice${orderType === type.id ? " is-on" : ""}`}
                    onClick={() => setOrderType(type.id)}
                  >
                    {type.label}
                  </button>
                ))}
              </div>
              <label className="pos-name-field">
                <span>Name or table number <em>(optional)</em></span>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="e.g. Ana, or Table 4"
                  autoComplete="off"
                />
              </label>
            </section>

            <section className="pos-step" aria-labelledby="pos-step-pay">
              <h3 id="pos-step-pay"><span className="pos-step-num" aria-hidden="true">2</span>How are they paying?</h3>
              <div className="pos-pay-row" role="radiogroup" aria-labelledby="pos-step-pay">
                {PAYMENT_METHODS.map((pm) => (
                  <button
                    key={pm.id}
                    type="button"
                    role="radio"
                    aria-checked={selectedPayment === pm.id}
                    className={`pos-pay${selectedPayment === pm.id ? " is-on" : ""}`}
                    onClick={() => setSelectedPayment(pm.id)}
                  >
                    <span className="pos-pay-icon" aria-hidden="true">
                      {pm.icon ? <img src={pm.icon} alt="" /> : <CreditCard size={20} strokeWidth={2} />}
                    </span>
                    <strong>{pm.label}</strong>
                    <small>{pm.hint}</small>
                  </button>
                ))}
              </div>
            </section>

            {isCash ? (
              <section className="pos-step" aria-labelledby="pos-step-cash">
                <h3 id="pos-step-cash"><span className="pos-step-num" aria-hidden="true">3</span>How much did they hand you?</h3>
                <div className="pos-cash-grid">
                  <div className="pos-cash-input-wrap">
                    <label className={`pos-cash-input${isShort ? " is-short" : ""}`}>
                      <span className="pos-visually-hidden">Cash received</span>
                      <b aria-hidden="true">₱</b>
                      <input
                        ref={cashInputRef}
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="0.01"
                        value={cashTendered}
                        onChange={(e) => setCashTendered(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") handleConfirmOrder(); }}
                        placeholder={grandTotal.toFixed(2)}
                        aria-invalid={isShort}
                        aria-describedby="pos-change-note"
                      />
                    </label>
                    <div className="pos-quick-cash" role="group" aria-label="Quick amounts">
                      <button
                        type="button"
                        className={!hasTypedCash || Math.abs(tenderedAmount - grandTotal) < 0.01 ? "is-on" : ""}
                        onClick={() => setCashTendered(String(grandTotal))}
                      >
                        Exact amount
                      </button>
                      {quickCash.map((amount) => (
                        <button
                          key={amount}
                          type="button"
                          className={hasTypedCash && Math.abs(tenderedAmount - amount) < 0.01 ? "is-on" : ""}
                          onClick={() => setCashTendered(String(amount))}
                        >
                          ₱{amount}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div id="pos-change-note" className={`pos-change-note${isShort ? " is-short" : ""}`} aria-live="polite">
                    <span>{isShort ? "Still needs" : "Give back"}</span>
                    <strong>{peso(isShort ? shortBy : changeDue)}</strong>
                    <small>{isShort ? "Ask for more cash" : changeDue > 0 ? "in change" : "No change needed"}</small>
                  </div>
                </div>
              </section>
            ) : (
              <section className="pos-step pos-step-nocash" aria-live="polite">
                <p>
                  No change to give for {selectedPayment}. Make sure the payment of <strong>{peso(grandTotal)}</strong> went through before you finish.
                </p>
              </section>
            )}
          </div>

          <aside className="pos-checkout-slip" aria-label="Order summary">
            <div className="pos-slip-paper">
              <h3>Their order</h3>
              <ul className="pos-slip-items">
                {order.length > 0 ? order.map((item, idx) => (
                  <li key={`${item.title}-${idx}`}>
                    <span className="pos-slip-qty">{item.quantity}×</span>
                    <span className="pos-slip-name">
                      {item.title}
                      <small>
                        {item.size || "Regular"}
                        {item.addons?.length ? `, with ${item.addons.join(", ")}` : ""}
                      </small>
                      {(item.instructions || item.notes) ? <em>“{item.instructions || item.notes}”</em> : null}
                    </span>
                    <span className="pos-slip-amt">{peso(Number(item.price || 0) * Number(item.quantity || 0))}</span>
                  </li>
                )) : <li className="pos-slip-empty">This order has no items. Close this and add some.</li>}
              </ul>

              {discountPresets.length > 0 && (
                <label className="pos-slip-discount">
                  <span>Discount</span>
                  <select value={selectedDiscountLabel} onChange={(e) => setSelectedDiscountLabel(e.target.value)}>
                    <option value="">None</option>
                    {discountPresets.map((preset) => (
                      <option key={preset.label} value={preset.label}>
                        {preset.label} ({preset.pct}% off)
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <dl className="pos-slip-sums">
                {(discountAmount > 0 || vatEnabled) && (
                  <div><dt>Items</dt><dd>{peso(subtotal)}</dd></div>
                )}
                {discountAmount > 0 && (
                  <div className="is-discount"><dt>{activeDiscountPreset?.label} discount</dt><dd>−{peso(discountAmount)}</dd></div>
                )}
                {vatEnabled && (
                  <div><dt>VAT {vatRatePercent}%</dt><dd>{peso(taxAmount)}</dd></div>
                )}
                <div className="pos-slip-total"><dt>Total to pay</dt><dd>{peso(grandTotal)}</dd></div>
              </dl>
            </div>
          </aside>
        </div>

        <footer className="pos-checkout-foot">
          <button type="button" className="pos-btn-ghost" onClick={requestClose} disabled={isSubmitting}>
            Back to order
          </button>
          <div className="pos-foot-right">
            {confirmHint && <span className="pos-foot-hint">{confirmHint}</span>}
            <button type="button" className="pos-btn-primary" onClick={handleConfirmOrder} disabled={!canConfirm}>
              <Printer size={18} strokeWidth={2.2} aria-hidden="true" />
              {isSubmitting ? "Saving order…" : `Paid ${peso(grandTotal)}, print receipt`}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
