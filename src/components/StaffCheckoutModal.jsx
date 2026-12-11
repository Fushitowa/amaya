import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CheckCircle2, CreditCard, Printer, QrCode, X } from "lucide-react";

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
];

const SERVICE_TYPES = [
  { id: "Dine-in", label: "Eat here" },
  { id: "Takeout", label: "Take out" },
  { id: "Counter", label: "Pick up at counter" },
];

const QUICK_CASH = [50, 100, 200, 500, 1000];

const peso = (value) => `₱${Number(value || 0).toFixed(2)}`;

// Manual GCash (no gateway): the shop's own QR image lives in /public, and the cashier types
// the 13-digit reference number from the customer's GCash receipt.
const SHOP_GCASH_QR_SRC = "/gcash-shop-qr.png";
const GCASH_REF_PATTERN = /^\d{13}$/;

const GCASH_POLL_MS = 3000;
const PAID_PAUSE_MS = 1200;

function formatCountdown(totalSeconds) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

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
  const { addOrder, fetchOrderDetails, refreshOrders } = useOrders() || {};
  const { user } = useAuth() || {};
  const { businessSettings } = useBusiness() || {};

  const vatEnabled = Boolean(businessSettings?.vatEnabled);
  const vatRatePercent = vatEnabled ? Number(businessSettings?.vatRatePercent || 0) : 0;
  const enforceShiftGate = Boolean(businessSettings?.enforceShiftGate);
  const requireKitchenNoteApproval = Boolean(businessSettings?.requireKitchenNoteApproval);

  const [customerName, setCustomerName] = useState(
    initialCustomer === "Walk-in Customer" ? "" : initialCustomer,
  );
  const [orderType, setOrderType] = useState(initialType);
  const [selectedPayment, setSelectedPayment] = useState("Cash");
  const [cashTendered, setCashTendered] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [activeSession, setActiveSession] = useState(undefined);
  const [sessionError, setSessionError] = useState("");
  const [noteGuardWarning, setNoteGuardWarning] = useState("");
  const [noteGuardAcknowledged, setNoteGuardAcknowledged] = useState(false);
  // GCash through PayMongo QR Ph: when the server has it on, GCash shows a QR and waits for
  // PayMongo to confirm the payment instead of trusting the cashier's "Paid" press.
  const [gcashGatewayEnabled, setGcashGatewayEnabled] = useState(false);
  const [gcashPayment, setGcashPayment] = useState(null);
  const [gcashSecondsLeft, setGcashSecondsLeft] = useState(0);
  const [gcashCancelArmed, setGcashCancelArmed] = useState(false);
  const [gcashBusy, setGcashBusy] = useState(false);
  const [gcashError, setGcashError] = useState("");
  const [gcashRef, setGcashRef] = useState("");
  const [shopQrMissing, setShopQrMissing] = useState(false);
  const gcashReceiptContextRef = useRef(null);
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

  // ------------------------------------------------------- GCash gateway
  useEffect(() => {
    let active = true;
    apiRequest("/payments/config")
      .then((res) => {
        if (active) setGcashGatewayEnabled(Boolean(res?.gcashGatewayEnabled));
      })
      .catch(() => {
        if (active) setGcashGatewayEnabled(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const gcashPaymentId = gcashPayment?.paymentId ?? null;
  const gcashStatus = gcashPayment?.status ?? null;
  const gcashWaiting = gcashStatus === "pending";

  // Ask the server every few seconds; it re-checks PayMongo while the QR is open.
  useEffect(() => {
    if (!gcashPaymentId || gcashStatus !== "pending") return undefined;
    let stopped = false;
    let timer;
    const tick = async () => {
      try {
        const res = await apiRequest(`/payments/${encodeURIComponent(gcashPaymentId)}`);
        if (stopped) return;
        setGcashPayment((prev) => (prev && prev.paymentId === res?.paymentId ? { ...prev, ...res } : prev));
      } catch {
        // A missed poll is fine: the next one (or the server's sweep) catches up.
      }
      if (!stopped) timer = window.setTimeout(tick, GCASH_POLL_MS);
    };
    timer = window.setTimeout(tick, GCASH_POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [gcashPaymentId, gcashStatus]);

  // Countdown to the QR's expiry.
  const gcashExpiresAt = gcashPayment?.expiresAt ?? null;
  useEffect(() => {
    if (!gcashExpiresAt || gcashStatus !== "pending") return undefined;
    const update = () => setGcashSecondsLeft((new Date(gcashExpiresAt).getTime() - Date.now()) / 1000);
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [gcashExpiresAt, gcashStatus]);

  // ------------------------------------------------- focus, Escape, restore
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const focusTimer = window.setTimeout(() => cashInputRef.current?.focus(), 60);
    return () => {
      window.clearTimeout(focusTimer);
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, []);

  // While a GCash QR is open the order is saved and its stock held: cancel the QR to leave.
  const gcashLocked = gcashWaiting || gcashStatus === "paid" || gcashBusy;
  const requestClose = useCallback(() => {
    if (!isSubmitting && !gcashLocked) onClose?.();
  }, [gcashLocked, isSubmitting, onClose]);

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
  const { subtotal, taxAmount, grandTotal } = useMemo(
    () => computeOrderTotals({
      items: order,
      vatEnabled,
      vatRatePercent,
    }),
    [order, vatEnabled, vatRatePercent],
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

  const useGcashGateway = selectedPayment === "GCash" && gcashGatewayEnabled;
  const useManualGcash = selectedPayment === "GCash" && !gcashGatewayEnabled;
  const gcashRefClean = gcashRef.replace(/\s+/g, "");
  const gcashRefValid = GCASH_REF_PATTERN.test(gcashRefClean);
  const canConfirm =
    order.length > 0 && !isShort && !isSubmitting && !shiftGateBlocked && (!useManualGcash || gcashRefValid);

  // ---------------------------------------------------------------- save
  const handleConfirmOrder = async () => {
    if (!canConfirm) return;

    setSubmitError("");
    setIsSubmitting(true);

    const baseNotes = String(notes || "").trim();
    const combinedNotes = [
      useManualGcash ? `GCash ref ${gcashRefClean}` : "",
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
    const orderPayload = {
      items: order,
      customerName: customerName.trim() || "Walk-in Customer",
      type: orderType,
      paymentMethod: selectedPayment,
      cashTendered: isCash ? tenderedAmount : grandTotal,
      notes: combinedNotes || undefined,
      stationName,
      clientRequestId: orderRequestIdRef.current,
    };

    if (useGcashGateway) {
      try {
        const res = await apiRequest("/payments/gcash", {
          method: "POST",
          body: JSON.stringify(orderPayload),
        });
        gcashReceiptContextRef.current = { combinedNotes, stationName };
        setGcashCancelArmed(false);
        setGcashError("");
        setGcashPayment(res);
        window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
      } catch (error) {
        setSubmitError(error?.message || "The GCash QR couldn't be made. Check the internet connection, then try again.");
      } finally {
        // A failed QR releases its order on the server, so the next try is a new order.
        orderRequestIdRef.current = null;
        setIsSubmitting(false);
      }
      return;
    }

    let savedOrder;
    if (addOrder) {
      try {
        savedOrder = await addOrder(orderPayload);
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

    goToReceipt(savedOrder, { combinedNotes, stationName });
  };

  function goToReceipt(savedOrder, { combinedNotes, stationName }) {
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
        discountAmount: 0,
        discountLabel: "",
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
  }

  // PayMongo confirmed the payment: show the tick, then go to the receipt with the saved order.
  useEffect(() => {
    if (gcashStatus !== "paid" || !gcashPayment?.orderNumber) return undefined;
    let active = true;
    const orderNumber = gcashPayment.orderNumber;
    const timer = window.setTimeout(async () => {
      const saved = fetchOrderDetails
        ? await fetchOrderDetails(orderNumber).catch(() => null)
        : null;
      if (!active) return;
      refreshOrders?.();
      window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
      goToReceipt(saved, gcashReceiptContextRef.current || { combinedNotes: "", stationName: readStationName() });
    }, PAID_PAUSE_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
    // goToReceipt reads current render values; this runs once per settled payment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gcashStatus, gcashPayment?.orderNumber]);

  const handleCancelGcash = async () => {
    if (!gcashPaymentId) return;
    if (!gcashCancelArmed) {
      setGcashCancelArmed(true);
      return;
    }
    setGcashBusy(true);
    setGcashError("");
    try {
      const res = await apiRequest(`/payments/${encodeURIComponent(gcashPaymentId)}/cancel`, {
        method: "POST",
        body: "{}",
      });
      setGcashPayment((prev) => (prev ? { ...prev, ...res } : prev));
      window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
    } catch (error) {
      setGcashError(error?.message || "The QR couldn't be cancelled. Try again.");
    } finally {
      setGcashCancelArmed(false);
      setGcashBusy(false);
    }
  };

  // Leave the closed QR screen and go back to the payment choices (a new QR is a new order).
  const resetGcashPayment = () => {
    setGcashPayment(null);
    setGcashCancelArmed(false);
    setGcashError("");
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
  else if (useGcashGateway) confirmHint = "The order is saved when the QR appears. It's paid only once GCash confirms.";
  else if (useManualGcash && !gcashRefValid) confirmHint = "Type the 13-digit GCash reference number to continue.";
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
          <button type="button" className="pos-checkout-close" onClick={requestClose} aria-label="Close and go back to the order" disabled={isSubmitting || gcashLocked}>
            <X size={20} strokeWidth={2.2} aria-hidden="true" />
          </button>
        </header>

        {gcashPayment ? (
          <GcashQrPanel
            payment={gcashPayment}
            secondsLeft={gcashSecondsLeft}
            cancelArmed={gcashCancelArmed}
            busy={gcashBusy}
            error={gcashError}
            onCancel={handleCancelGcash}
            onKeepWaiting={() => setGcashCancelArmed(false)}
            onBack={resetGcashPayment}
          />
        ) : (
        <>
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
            ) : useGcashGateway ? (
              <section className="pos-step pos-step-nocash" aria-live="polite">
                <p>
                  Press <strong>Show GCash QR</strong>. The customer scans it with GCash and pays <strong>{peso(grandTotal)}</strong>. The receipt opens by itself once the payment arrives.
                </p>
              </section>
            ) : useManualGcash ? (
              <section className="pos-step pos-gcash-manual" aria-live="polite">
                <div className="pos-gcash-manual-qr">
                  {shopQrMissing ? (
                    <p>The shop QR isn&apos;t set up yet. Ask the owner to add <code>gcash-shop-qr.png</code>.</p>
                  ) : (
                    <img src={SHOP_GCASH_QR_SRC} alt="Shop GCash QR code" onError={() => setShopQrMissing(true)} />
                  )}
                </div>
                <div className="pos-gcash-manual-info">
                  <h3>Ask them to scan and pay {peso(grandTotal)}</h3>
                  <p>Then look at their GCash receipt and type the 13-digit reference number below.</p>
                  <label className="pos-gcash-ref">
                    <span>GCash reference number</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={17}
                      value={gcashRef}
                      onChange={(e) => setGcashRef(e.target.value.replace(/[^\d\s]/g, ""))}
                      onKeyDown={(e) => { if (e.key === "Enter") handleConfirmOrder(); }}
                      placeholder="13 digits"
                      aria-invalid={gcashRefClean.length > 0 && !gcashRefValid}
                    />
                  </label>
                  {gcashRefClean.length > 0 && !gcashRefValid && (
                    <small className="pos-gcash-ref-error">{gcashRefClean.length} of 13 digits</small>
                  )}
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
                        {item.flavor ? `${item.flavor}, ` : ""}{item.size || "Regular"}
                        {item.addons?.length ? `, with ${item.addons.join(", ")}` : ""}
                      </small>
                      {(item.instructions || item.notes) ? <em>“{item.instructions || item.notes}”</em> : null}
                    </span>
                    <span className="pos-slip-amt">{peso(Number(item.price || 0) * Number(item.quantity || 0))}</span>
                  </li>
                )) : <li className="pos-slip-empty">This order has no items. Close this and add some.</li>}
              </ul>

              <dl className="pos-slip-sums">
                {vatEnabled && (
                  <div><dt>Items</dt><dd>{peso(subtotal)}</dd></div>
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
              {useGcashGateway
                ? <QrCode size={18} strokeWidth={2.2} aria-hidden="true" />
                : <Printer size={18} strokeWidth={2.2} aria-hidden="true" />}
              {isSubmitting
                ? useGcashGateway ? "Making QR…" : "Saving order…"
                : useGcashGateway ? `Show GCash QR · ${peso(grandTotal)}` : `Paid ${peso(grandTotal)}, print receipt`}
            </button>
          </div>
        </footer>
        </>
        )}
      </div>
    </div>
  );
}

function GcashQrPanel({ payment, secondsLeft, cancelArmed, busy, error, onCancel, onKeepWaiting, onBack }) {
  const { status } = payment;
  const closed = status === "expired" || status === "cancelled" || status === "failed";

  return (
    <div className="pos-gcash" aria-live="polite">
      {status === "pending" && (
        <>
          <div className="pos-gcash-qr">
            {payment.qrImageDataUri
              ? <img src={payment.qrImageDataUri} alt={`GCash QR code for ${peso(payment.amount)}`} />
              : <p>The QR can't be shown again here. Cancel it and make a new one.</p>}
          </div>
          <div className="pos-gcash-info">
            <h3>Ask them to scan with GCash</h3>
            <p className="pos-gcash-amount">{peso(payment.amount)}</p>
            <p className="pos-gcash-wait">
              <span className="pos-gcash-dot" aria-hidden="true" />
              Waiting for payment… <span>QR closes in {formatCountdown(secondsLeft)}</span>
            </p>
            <p className="pos-gcash-note">
              Don&apos;t hand over the order yet. This screen moves to the receipt by itself when GCash confirms.
            </p>
            {error && <p className="pos-gcash-error" role="alert">{error}</p>}
            <div className="pos-gcash-actions">
              {cancelArmed ? (
                <>
                  <span>Cancel this order and its QR?</span>
                  <button type="button" className="pos-btn-ghost" onClick={onKeepWaiting} disabled={busy}>Keep waiting</button>
                  <button type="button" className="pos-btn-danger" onClick={onCancel} disabled={busy}>
                    {busy ? "Cancelling…" : "Yes, cancel"}
                  </button>
                </>
              ) : (
                <button type="button" className="pos-btn-ghost" onClick={onCancel} disabled={busy}>Cancel QR</button>
              )}
            </div>
          </div>
        </>
      )}

      {status === "paid" && (
        <div className="pos-gcash-done">
          <CheckCircle2 size={56} strokeWidth={2} aria-hidden="true" />
          <h3>Payment received</h3>
          <p>{peso(payment.amount)} via GCash. Opening the receipt…</p>
        </div>
      )}

      {status === "needs_review" && (
        <div className="pos-gcash-done is-review">
          <h3>Payment needs an admin</h3>
          <p>
            GCash sent money for this QR, but it can&apos;t be matched to the order
            {payment.reviewReason ? ` (${payment.reviewReason})` : ""}. Don&apos;t hand over the order. Ask an admin to check it.
          </p>
          <button type="button" className="pos-btn-ghost" onClick={onBack}>Back to payment</button>
        </div>
      )}

      {closed && (
        <div className="pos-gcash-done is-closed">
          <h3>
            {status === "expired" ? "The QR expired" : status === "cancelled" ? "QR cancelled" : "The QR couldn't be made"}
          </h3>
          <p>No payment came in, so the order was cancelled and its stock put back. Make a new QR to try again.</p>
          <button type="button" className="pos-btn-primary" onClick={onBack}>Back to payment</button>
        </div>
      )}
    </div>
  );
}
