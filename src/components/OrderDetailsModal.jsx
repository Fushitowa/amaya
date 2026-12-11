import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Banknote,
  CalendarDays,
  Check,
  ChevronDown,
  Clock,
  CreditCard,
  Hash,
  Info,
  Lock,
  MessageSquare,
  Minus,
  Plus,
  Printer,
  RotateCcw,
  ShieldAlert,
  User,
  Utensils,
  Wallet,
  X,
} from "lucide-react";

import {
  getPaymentMethodLabel,
  getPaymentStatusLabel,
  useOrders,
  WALK_IN_CUSTOMER_NAME,
} from "../context/OrdersContext.jsx";
import { findProductById, resolveProductSizes, useMenu } from "../context/MenuContext.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { useBusiness } from "../context/BusinessContext.jsx";
import { createClientRequestId } from "../utils/clientRequestId.js";
import { apiRequest } from "../utils/api.js";
import {
  formatAuditTimestamp,
  formatConsumptionQuantity,
  getDefaultVoidStockAction,
  ITEM_REVERT_REASON_PRESETS,
  VOID_REASON_PRESETS,
} from "../utils/orderDetailsHelpers.js";
import { peso } from "../utils/staffActivityFormatters.js";
import { usePrefersReducedMotion } from "../utils/usePrefersReducedMotion.js";

import "../assets/css/order-details-modal.css";
import "../assets/css/order-details-modal-mobile.css";

const SELF_REVERT_GRACE_MS = 5 * 60 * 1000;
// Called only from the revert button's click handler, never during render.
const currentTimeMs = () => Date.now();

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const PHONE_QUERY = "(max-width: 780px)";

// True on phone-width screens, where secondary sections fold away.
function useIsPhone() {
  const [isPhone, setIsPhone] = useState(
    () => typeof window !== "undefined" && window.matchMedia(PHONE_QUERY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(PHONE_QUERY);
    const sync = () => setIsPhone(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return isPhone;
}

// On phones a secondary section becomes a collapsed row; everywhere else it renders as before.
function PhoneFold({ phone, title, className = "", children }) {
  if (!phone) return children;
  return (
    <details className={`odm-fold ${className}`}>
      <summary className="odm-fold-summary">
        <span>{title}</span>
        <ChevronDown size={20} aria-hidden="true" />
      </summary>
      <div className="odm-fold-body">{children}</div>
    </details>
  );
}

function OrderDetailsModal({
  order,
  portal = "admin",
  darkMode = false,
  productImageByName,
  canVoid = false,
  canViewCostBreakdown = false,
  onConfirmOrder,
  onVoidOrder,
  onRevertOrderItem,
  onPrintReceipt,
  triggerRef,
  onClosed,
}) {
  const { products = [] } = useMenu() || {};
  const { user: currentUser } = useAuth() || {};
  const ordersContext = useOrders();
  const { businessSettings } = useBusiness() || {};
  const prefersReducedMotion = usePrefersReducedMotion();
  const isPhone = useIsPhone();

  const revertOrderItemFn = onRevertOrderItem || ordersContext?.revertOrderItem;

  const dialogRef = useRef(null);
  const closeTimerRef = useRef(null);
  const revertRequestIdRef = useRef(null);

  const [isClosing, setIsClosing] = useState(false);
  const [viewMode, setViewMode] = useState("details");
  const [voidReason, setVoidReason] = useState("");
  const [stockAction, setStockAction] = useState(() => getDefaultVoidStockAction(order?.status));
  const [revertTargetItem, setRevertTargetItem] = useState(null);
  const [revertQty, setRevertQty] = useState(1);
  const [revertReason, setRevertReason] = useState("");
  const [revertStockAction, setRevertStockAction] = useState(() => getDefaultVoidStockAction(order?.status));
  const [authorizationPassword, setAuthorizationPassword] = useState("");
  const [revertOpenedAt, setRevertOpenedAt] = useState(0);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [fetchedState, setFetchedState] = useState({
    orderId: null,
    data: null,
    loading: false,
    error: "",
  });

  const orderId = order?.id || null;

  const finishClose = useCallback(() => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    const triggerEl = triggerRef?.current;
    if (triggerEl && typeof triggerEl.focus === "function") {
      window.requestAnimationFrame(() => triggerEl.focus({ preventScroll: true }));
    }
    onClosed?.();
  }, [onClosed, triggerRef]);

  const requestClose = useCallback(() => {
    if (isClosing || actionBusy) return;
    setIsClosing(true);
    closeTimerRef.current = window.setTimeout(
      finishClose,
      prefersReducedMotion ? 125 : 155,
    );
  }, [actionBusy, finishClose, isClosing, prefersReducedMotion]);

  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
  }, []);

  // Set focus inside dialog cleanly after mount without setting autoFocus on the close button
  useEffect(() => {
    if (!orderId) return undefined;
    const raf = window.requestAnimationFrame(() => {
      dialogRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [orderId]);

  const fetchOrderDetails = ordersContext?.fetchOrderDetails;

  // Double-rAF + entrance settle gating before loading deep audit details & consumptions
  useEffect(() => {
    if (!orderId) return undefined;
    let active = true;
    let raf1 = 0;
    let raf2 = 0;
    let settleTimer = 0;

    const loadDetails = async () => {
      try {
        const loader = fetchOrderDetails
          ? fetchOrderDetails
          : (id) => apiRequest(`/orders/${encodeURIComponent(id)}`);
        const data = await loader(orderId);
        if (!active) return;
        setFetchedState({ orderId, data, loading: false, error: "" });
      } catch (err) {
        if (!active) return;
        setFetchedState({
          orderId,
          data: null,
          loading: false,
          error: err?.message || "Could not load full audit trail.",
        });
      }
    };

    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        settleTimer = window.setTimeout(
          loadDetails,
          prefersReducedMotion ? 16 : 190,
        );
      });
    });

    return () => {
      active = false;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.clearTimeout(settleTimer);
    };
  }, [fetchOrderDetails, orderId, prefersReducedMotion]);

  // Escape & focus trap
  useEffect(() => {
    if (!orderId) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
        return;
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusables = [...dialogRef.current.querySelectorAll(FOCUSABLE_SELECTOR)]
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!focusables.length) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [orderId, requestClose]);

  const resolvedDetails = fetchedState.orderId === orderId ? fetchedState.data : null;
  const displayOrder = useMemo(() => {
    if (!order) return null;
    return resolvedDetails ? { ...order, ...resolvedDetails } : order;
  }, [order, resolvedDetails]);

  if (!displayOrder) return null;

  const isCancelled = displayOrder.status === "Cancelled";
  const isConfirmed = Boolean(displayOrder.confirmed || displayOrder.confirmedAt || displayOrder.confirmedByName);
  const orderItems = displayOrder.items || [];
  const totalUnits = orderItems.reduce((sum, entry) => sum + Number(entry.quantity || 0), 0);
  const orderTotal = Number(displayOrder.total || 0);
  const paymentMethod = displayOrder.paymentMethod || "Cash";
  const gcashReference = paymentMethod === "GCash" ? /GCash ref (\d{13})(?!\d)/i.exec(String(displayOrder.notes || ""))?.[1] || null : null;
  const statusEvents = Array.isArray(displayOrder.statusEvents) ? displayOrder.statusEvents : [];
  const consumptions = Array.isArray(displayOrder.consumptions) ? displayOrder.consumptions : [];
  const operationalIngredients =
    consumptions.length > 0
      ? consumptions
      : Array.isArray(displayOrder.ingredientsUsed)
        ? displayOrder.ingredientsUsed
        : [];

  const totalCost = orderItems.reduce((sum, item) => {
    const unitCost = Number(item.unitCost ?? item.unitCostSnapshot ?? 0);
    return sum + unitCost * Number(item.quantity || 0);
  }, 0);
  const uncostedLineCount = orderItems.filter(
    (item) => item.unitCost === null && item.unitCostSnapshot === null,
  ).length;
  const grossProfit = Math.max(0, orderTotal - totalCost);
  const marginPct = orderTotal > 0 ? (grossProfit / orderTotal) * 100 : 0;

  const handleConfirmOrderClick = async () => {
    if (!onConfirmOrder || actionBusy) return;
    setActionBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const updated = await onConfirmOrder(displayOrder);
      if (updated) {
        setFetchedState({ orderId, data: updated, loading: false, error: "" });
      }
      setActionNotice(`Order ${displayOrder.id} confirmed.`);
    } catch (err) {
      setActionError(err?.message || "Could not confirm order.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleEnterVoidMode = () => {
    setActionError("");
    setActionNotice("");
    setStockAction(
      getDefaultVoidStockAction(
        displayOrder.status,
        businessSettings?.defaultVoidStockAction || "restore",
      ),
    );
    setVoidReason("");
    setViewMode("void-confirm");
  };

  const handleVoidSubmit = async (event) => {
    event.preventDefault();
    if (!onVoidOrder || actionBusy) return;
    const trimmed = voidReason.trim();
    if (trimmed.length < 3 || trimmed.length > 255) {
      setActionError("Enter a void reason between 3 and 255 characters.");
      return;
    }
    setActionBusy(true);
    setActionError("");
    try {
      const updated = await onVoidOrder(displayOrder, {
        reason: trimmed,
        restoreStock: stockAction === "restore",
      });
      if (updated) {
        setFetchedState({ orderId, data: updated, loading: false, error: "" });
      }
      setViewMode("details");
      setActionNotice(
        stockAction === "restore"
          ? `Order ${displayOrder.id} cancelled and stock restored.`
          : `Order ${displayOrder.id} cancelled with spoilage recorded.`,
      );
    } catch (err) {
      setActionError(err?.message || "Failed to void order.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleEnterItemRevertMode = (item) => {
    setActionError("");
    setActionNotice("");
    revertRequestIdRef.current = createClientRequestId("rev");
    setRevertTargetItem(item);
    setRevertQty(Math.max(1, Number(item.quantity || 1)));
    setRevertReason("");
    setAuthorizationPassword("");
    setRevertOpenedAt(currentTimeMs());
    setRevertStockAction(
      getDefaultVoidStockAction(
        displayOrder.status,
        businessSettings?.defaultVoidStockAction || "restore",
      ),
    );
    setViewMode("item-revert-confirm");
  };

  const isOwnerConfirmed = Boolean(displayOrder.ownerConfirmed || displayOrder.ownerConfirmedAt);
  const isCrossCashierPending =
    displayOrder.status === "Pending" &&
    displayOrder.createdById != null &&
    currentUser?.id != null &&
    Number(displayOrder.createdById) !== Number(currentUser.id);
  // Mirrors SELF_REVERT_GRACE_SECONDS (api/src/services/ordersReversalService.js). Asks for the
  // password 30 s early so a slightly fast/slow tablet clock never blocks the revert.
  const createdAtMs = displayOrder.createdAt ? new Date(displayOrder.createdAt).getTime() : NaN;
  const isOwnPendingPastGrace =
    displayOrder.status === "Pending" &&
    !isCrossCashierPending &&
    Number.isFinite(createdAtMs) &&
    revertOpenedAt - createdAtMs > SELF_REVERT_GRACE_MS - 30_000;
  const needsAdminOnlyForRevert = portal !== "admin" && isOwnerConfirmed;
  const needsPeerOrAdminForRevert =
    portal !== "admin" &&
    !isOwnerConfirmed &&
    (displayOrder.status !== "Pending" || isCrossCashierPending || isOwnPendingPastGrace);
  const needsAuthorizationPasswordForRevert = needsAdminOnlyForRevert || needsPeerOrAdminForRevert;
  const maxRevertQty = Math.max(1, Number(revertTargetItem?.quantity || 1));
  const willCancelFullOrderOnRevert =
    Boolean(revertTargetItem) &&
    orderItems.length === 1 &&
    revertQty === Number(revertTargetItem.quantity || 1);

  const handleItemRevertSubmit = async (event) => {
    event.preventDefault();
    if (!revertOrderItemFn || !revertTargetItem || actionBusy) return;
    const trimmed = revertReason.trim();
    if (trimmed.length < 3 || trimmed.length > 255) {
      setActionError("Enter a revert reason between 3 and 255 characters.");
      return;
    }
    if (needsAuthorizationPasswordForRevert && !authorizationPassword.trim()) {
      setActionError(
        needsAdminOnlyForRevert
          ? "Admin password is required to revert an item on an owner-confirmed order."
          : "Peer staff or admin password is required to authorize reverting this item.",
      );
      return;
    }
    if (!revertRequestIdRef.current) {
      revertRequestIdRef.current = createClientRequestId("rev");
    }
    setActionBusy(true);
    setActionError("");
    try {
      const updated = await revertOrderItemFn(displayOrder.id, revertTargetItem.id, {
        quantity: revertQty,
        reason: trimmed,
        restoreStock: revertStockAction === "restore",
        authorizationPassword: needsAuthorizationPasswordForRevert ? authorizationPassword : undefined,
        clientRequestId: revertRequestIdRef.current,
      });
      if (updated) {
        setFetchedState({ orderId, data: updated, loading: false, error: "" });
      }
      revertRequestIdRef.current = null;
      const itemTitle = revertTargetItem.title;
      const revertedCount = revertQty;
      setViewMode("details");
      setRevertTargetItem(null);
      setAuthorizationPassword("");
      setActionNotice(
        updated?.status === "Cancelled"
          ? `Reverted ${revertedCount}× ${itemTitle} — Order ${displayOrder.id} cancelled and ${revertStockAction === "restore" ? "stock restored" : "spoilage recorded"}.`
          : `Reverted ${revertedCount}× ${itemTitle} from Order ${displayOrder.id}${revertStockAction === "restore" ? " and restored stock." : " with spoilage recorded."}`,
      );
    } catch (err) {
      setActionError(err?.message || "Failed to revert item.");
    } finally {
      setActionBusy(false);
    }
  };

  const statusClass = String(displayOrder.status || "Pending").toLowerCase();
  const isWaitingDetails = fetchedState.orderId !== orderId;

  return (
    <div
      className={`odm-backdrop ${darkMode ? "dark-mode" : ""} ${isClosing ? "is-closing" : ""}`}
      onClick={requestClose}
      role="presentation"
    >
      <div
        ref={dialogRef}
        className="odm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="odm-dialog-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="odm-header">
          <div className="odm-header-left">
            {(viewMode === "void-confirm" || viewMode === "item-revert-confirm") && (
              <button
                type="button"
                className="odm-icon-btn"
                onClick={() => {
                  setViewMode("details");
                  setActionError("");
                  setAuthorizationPassword("");
                }}
                aria-label="Back to order details"
              >
                <ArrowLeft size={18} strokeWidth={2.2} aria-hidden="true" />
              </button>
            )}
            <div className="odm-title-wrap">
              <div className="odm-title-row">
                <h3 id="odm-dialog-title">
                  {viewMode === "void-confirm"
                    ? `Void / Cancel Order #${displayOrder.id}`
                    : viewMode === "item-revert-confirm"
                      ? `Revert Item · Order #${displayOrder.id}`
                      : `Order #${displayOrder.id}`}
                </h3>
                {displayOrder.status ? (
                  <span className={`odm-status-pill ${statusClass}`}>{displayOrder.status}</span>
                ) : (
                  <span className="odm-status-pill">Loading...</span>
                )}
              </div>
              <p className="odm-subtitle">
                {displayOrder.customer || displayOrder.customerName || WALK_IN_CUSTOMER_NAME}
                {" · "}
                {formatAuditTimestamp(displayOrder.createdAt)}
              </p>
            </div>
          </div>

          <button
            type="button"
            className="odm-icon-btn"
            onClick={requestClose}
            aria-label="Close order details"
            disabled={actionBusy}
          >
            <X size={18} strokeWidth={2.3} aria-hidden="true" />
          </button>
        </header>

        <div className="odm-body">
          {actionError && (
            <div className="odm-alert error" role="alert">
              <AlertTriangle size={17} aria-hidden="true" />
              <span>{actionError}</span>
            </div>
          )}

          {actionNotice && (
            <div className="odm-alert success" role="status">
              <Check size={17} aria-hidden="true" />
              <span>{actionNotice}</span>
            </div>
          )}

          {isCancelled && viewMode === "details" && (
            <div className="odm-alert void-banner">
              <ShieldAlert size={18} aria-hidden="true" />
              <div>
                <strong>Order Cancelled (Voided)</strong>
                {displayOrder.voidReason ? ` — Reason: ${displayOrder.voidReason}` : ""}
                {displayOrder.voidedByName ? ` · Voided by ${displayOrder.voidedByName}` : ""}
                {displayOrder.voidedAt ? ` on ${formatAuditTimestamp(displayOrder.voidedAt)}` : ""}
              </div>
            </div>
          )}

          {viewMode === "void-confirm" ? (
            <form className="odm-void-panel" onSubmit={handleVoidSubmit}>
              <div className="odm-void-summary">
                <div>
                  <span>ORDER NUMBER</span>
                  <strong>#{displayOrder.id}</strong>
                </div>
                <div>
                  <span>CURRENT STATUS</span>
                  <strong>{displayOrder.status}</strong>
                </div>
                <div>
                  <span>RECORDED AMOUNT</span>
                  <strong>{peso(orderTotal)}</strong>
                </div>
              </div>

              <div>
                <div className="odm-section-head">
                  <h4>Select Void Reason</h4>
                </div>
                <div className="odm-preset-group" role="group" aria-label="Common void reasons">
                  {VOID_REASON_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`odm-chip-btn ${voidReason === preset ? "is-active" : ""}`}
                      onClick={() => setVoidReason(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "0.82rem", fontWeight: 700 }}>
                  Void Reason (Required, 3–255 characters)
                </span>
                <textarea
                  className="odm-textarea"
                  value={voidReason}
                  maxLength={255}
                  placeholder="Explain why this order is being cancelled..."
                  onChange={(e) => setVoidReason(e.target.value)}
                  required
                />
                <small style={{ color: "#7b6659", fontSize: "0.74rem", textAlign: "right" }}>
                  {voidReason.trim().length} / 255
                </small>
              </label>

              <div>
                <div className="odm-section-head">
                  <h4>Inventory Handling</h4>
                </div>
                <div className="odm-radio-grid">
                  <label className={`odm-radio-card ${stockAction === "restore" ? "is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="voidStockAction"
                      value="restore"
                      checked={stockAction === "restore"}
                      onChange={() => setStockAction("restore")}
                    />
                    <div>
                      <strong>Restore Stock to Inventory</strong>
                      <small>
                        Best for unprepped Pending orders. Returns deducted recipe ingredients back to inventory.
                      </small>
                    </div>
                  </label>

                  <label className={`odm-radio-card ${stockAction === "spoilage" ? "is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="voidStockAction"
                      value="spoilage"
                      checked={stockAction === "spoilage"}
                      onChange={() => setStockAction("spoilage")}
                    />
                    <div>
                      <strong>Record Spoilage (Keep Deducted)</strong>
                      <small>
                        Best when drink/food was already prepared. Logs a spoilage entry without adding stock back.
                      </small>
                    </div>
                  </label>
                </div>
              </div>

              <div className="odm-void-footer">
                <button
                  type="button"
                  className="odm-btn neutral"
                  onClick={() => {
                    setViewMode("details");
                    setActionError("");
                  }}
                  disabled={actionBusy}
                >
                  Back to Order
                </button>
                <button
                  type="submit"
                  className="odm-btn danger-solid"
                  disabled={actionBusy || voidReason.trim().length < 3}
                >
                  {actionBusy ? "Voiding Order..." : "Confirm Void Order"}
                </button>
              </div>
            </form>
          ) : viewMode === "item-revert-confirm" && revertTargetItem ? (
            <form className="odm-void-panel" onSubmit={handleItemRevertSubmit}>
              <div className="odm-void-summary">
                <div>
                  <span>PRODUCT TO REVERT</span>
                  <strong>{revertTargetItem.title}</strong>
                  <small className="odm-revert-meta">
                    {[
                      revertTargetItem.flavor || null,
                      revertTargetItem.size || "Regular",
                      revertTargetItem.sugarLevel || null,
                      revertTargetItem.addons?.length ? `+${revertTargetItem.addons.join(", ")}` : null,
                    ].filter(Boolean).join(" · ")}
                  </small>
                </div>
                <div>
                  <span>QUANTITY TO REVERT</span>
                  <div className="odm-qty-stepper" role="group" aria-label="Revert quantity">
                    <button
                      type="button"
                      className="odm-stepper-btn"
                      onClick={() => setRevertQty((q) => Math.max(1, q - 1))}
                      disabled={actionBusy || revertQty <= 1}
                      aria-label="Decrease quantity to revert"
                    >
                      <Minus size={14} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                    <strong className="odm-stepper-val">
                      {revertQty} <small>/ {maxRevertQty}</small>
                    </strong>
                    <button
                      type="button"
                      className="odm-stepper-btn"
                      onClick={() => setRevertQty((q) => Math.min(maxRevertQty, q + 1))}
                      disabled={actionBusy || revertQty >= maxRevertQty}
                      aria-label="Increase quantity to revert"
                    >
                      <Plus size={14} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div>
                  <span>LINE AMOUNT REVERTED</span>
                  <strong>{peso(Number(revertTargetItem.price || 0) * revertQty)}</strong>
                  <small className="odm-revert-meta">{peso(Number(revertTargetItem.price || 0))} each</small>
                </div>
              </div>

              {willCancelFullOrderOnRevert && (
                <div className="odm-alert void-banner" role="note">
                  <AlertTriangle size={17} aria-hidden="true" />
                  <div>
                    <strong>Last item on order:</strong> Reverting all {revertQty} unit{revertQty === 1 ? "" : "s"} of this product will cancel the full order (#{displayOrder.id}) and restore its ingredients.
                  </div>
                </div>
              )}

              <div>
                <div className="odm-section-head">
                  <h4>Select Revert Reason</h4>
                </div>
                <div className="odm-preset-group" role="group" aria-label="Common revert reasons">
                  {ITEM_REVERT_REASON_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`odm-chip-btn ${revertReason === preset ? "is-active" : ""}`}
                      onClick={() => setRevertReason(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "0.82rem", fontWeight: 700 }}>
                  Revert Reason (Required, 3–255 characters)
                </span>
                <textarea
                  className="odm-textarea"
                  value={revertReason}
                  maxLength={255}
                  placeholder="Explain why this item is being reverted..."
                  onChange={(e) => setRevertReason(e.target.value)}
                  required
                />
                <small className="odm-char-counter">
                  {revertReason.trim().length} / 255
                </small>
              </label>

              <div>
                <div className="odm-section-head">
                  <h4>Inventory Handling</h4>
                </div>
                <div className="odm-radio-grid">
                  <label className={`odm-radio-card ${revertStockAction === "restore" ? "is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="revertStockAction"
                      value="restore"
                      checked={revertStockAction === "restore"}
                      onChange={() => setRevertStockAction("restore")}
                    />
                    <div>
                      <strong>Restore Ingredients / Stock to Inventory</strong>
                      <small>
                        Returns the item&apos;s proportional recipe ingredients or unit stock back into inventory.
                      </small>
                    </div>
                  </label>

                  <label className={`odm-radio-card ${revertStockAction === "spoilage" ? "is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="revertStockAction"
                      value="spoilage"
                      checked={revertStockAction === "spoilage"}
                      onChange={() => setRevertStockAction("spoilage")}
                    />
                    <div>
                      <strong>Record Spoilage</strong>
                      <small>
                        Keeps ingredients deducted and records wastage/spoilage on the inventory and ledger trail.
                      </small>
                    </div>
                  </label>
                </div>
              </div>

              {portal !== "admin" && (
                needsAuthorizationPasswordForRevert ? (
                  <div className="odm-admin-auth-box">
                    <div className="odm-admin-auth-head">
                      <Lock size={15} strokeWidth={2.3} aria-hidden="true" />
                      <strong>
                        {needsAdminOnlyForRevert
                          ? "Admin Password Required (Owner-Confirmed Order)"
                          : `Peer Staff or Admin Password Required (${isCrossCashierPending ? "Cross-Cashier Pending" : isOwnPendingPastGrace ? "Placed over 5 minutes ago" : displayOrder.status} Order)`}
                      </strong>
                    </div>
                    <p className="odm-admin-auth-note">
                      {needsAdminOnlyForRevert
                        ? "This order's sales have already been confirmed by the Owner. Only an admin may revert items on an owner-confirmed order."
                        : "Owner away from the counter? Enter another active peer staff member's or admin's password to confirm this revert. Everything is logged for Admin review."}
                    </p>
                    <label className="odm-password-label">
                      <span>{needsAdminOnlyForRevert ? "Admin Password" : "Peer Staff or Admin Password"}</span>
                      <input
                        type="password"
                        className="odm-input"
                        value={authorizationPassword}
                        onChange={(e) => setAuthorizationPassword(e.target.value)}
                        placeholder={needsAdminOnlyForRevert ? "Enter admin password" : "Enter peer staff or admin password"}
                        autoComplete="current-password"
                        required
                      />
                    </label>
                  </div>
                ) : (
                  <div className="odm-alert info" role="note">
                    <Info size={17} aria-hidden="true" />
                    <span>
                      Your own Pending order reverts directly with full inventory restoration and audit logging—no password needed.
                    </span>
                  </div>
                )
              )}

              <div className="odm-void-footer">
                <button
                  type="button"
                  className="odm-btn neutral"
                  onClick={() => {
                    revertRequestIdRef.current = null;
                    setViewMode("details");
                    setActionError("");
                    setAuthorizationPassword("");
                  }}
                  disabled={actionBusy}
                >
                  Back to Order
                </button>
                <button
                  type="submit"
                  className="odm-btn danger-solid"
                  disabled={
                    actionBusy ||
                    revertReason.trim().length < 3 ||
                    (needsAuthorizationPasswordForRevert && !authorizationPassword.trim())
                  }
                >
                  {actionBusy
                    ? "Reverting Item..."
                    : willCancelFullOrderOnRevert
                      ? "Revert & Cancel Order"
                      : "Confirm Item Revert"}
                </button>
              </div>
            </form>
          ) : (
            <div className="odm-layout">
              <div>
                <div className="odm-section-head">
                  <h4>Ordered Items</h4>
                  <span className="odm-count-badge">
                    {totalUnits} {totalUnits === 1 ? "unit" : "units"}
                  </span>
                </div>

                <ul className="odm-item-list">
                  {orderItems.length ? orderItems.map((item, index) => {
                    const normTitle = String(item.title || "").trim().toLowerCase();
                    const image = productImageByName instanceof Map
                      ? (productImageByName.get(item.title) ?? productImageByName.get(normTitle))
                      : (productImageByName?.[item.title] ?? productImageByName?.[normTitle]);
                    const unitPrice = Number(item.price || 0);
                    const qty = Number(item.quantity || 0);
                    const lineTotal = unitPrice * qty;
                    const catalogItem =
                      (item.productId != null && findProductById(products, item.productId)) ||
                      products.find((p) => (p.name || p.title) === item.title);
                    const fallbackSizeLabel = catalogItem
                      ? resolveProductSizes(catalogItem)[0]?.label
                      : null;
                    const description = [
                      item.flavor || null,
                      item.size && item.size !== "Regular"
                        ? item.size
                        : fallbackSizeLabel || item.size || "Regular",
                      item.sugarLevel || null,
                      item.addons?.length ? `+${item.addons.join(", ")}` : null,
                    ].filter(Boolean).join(" · ");

                    return (
                      <li className="odm-item" key={`${item.id || item.title}-${index}`}>
                        <span className="odm-item-thumb" aria-hidden="true">
                          {image ? (
                            <img src={image} alt="" />
                          ) : (
                            <span className="odm-item-thumb-fallback">
                              {String(item.title || "?").charAt(0)}
                            </span>
                          )}
                        </span>

                        <div className="odm-item-text">
                          <strong>{item.title}</strong>
                          <span className="odm-item-desc">{description}</span>
                          <span className="odm-item-unit">{peso(unitPrice)} each</span>
                          {(item.notes || item.instructions) && (
                            <span className="odm-item-note">Note: {item.notes || item.instructions}</span>
                          )}
                        </div>

                        <span className="odm-qty-pill" aria-label={`Quantity ${qty}`}>
                          {qty}×
                        </span>

                        <strong className="odm-item-total">{peso(lineTotal)}</strong>

                        {!isCancelled && item.id != null && revertOrderItemFn && (
                          <button
                            type="button"
                            className="odm-item-revert-btn"
                            onClick={() => handleEnterItemRevertMode(item)}
                            disabled={actionBusy}
                            aria-label={`Revert ${item.title}`}
                          >
                            <RotateCcw size={13} strokeWidth={2.2} aria-hidden="true" />
                            <span>Revert</span>
                          </button>
                        )}
                      </li>
                    );
                  }) : (
                    <li className="odm-item">
                      <span className="odm-item-desc">No items recorded for this order.</span>
                    </li>
                  )}
                </ul>

                <div className="odm-costs">
                  <div className="odm-cost-row">
                    <span>Subtotal</span>
                    <strong>{peso(displayOrder.subtotal ?? orderTotal)}</strong>
                  </div>
                  {Number(displayOrder.discountAmount || 0) > 0 && (
                    <div className="odm-cost-row">
                      <span>Discount{displayOrder.discountLabel ? ` (${displayOrder.discountLabel})` : ""}</span>
                      <strong>-{peso(displayOrder.discountAmount)}</strong>
                    </div>
                  )}
                  <div className="odm-cost-row">
                    <span>
                      {Number(displayOrder.taxAmount || 0) > 0
                        ? "Tax / VAT"
                        : "Tax (VAT 0%)"}
                    </span>
                    <strong>{peso(displayOrder.taxAmount ?? 0)}</strong>
                  </div>
                  <div className="odm-cost-row">
                    <span>Payment Method</span>
                    <span className="odm-method-pill">
                      {paymentMethod === "GCash" ? (
                        <Wallet size={12} strokeWidth={2.2} aria-hidden="true" />
                      ) : paymentMethod === "Card" ? (
                        <CreditCard size={12} strokeWidth={2.2} aria-hidden="true" />
                      ) : (
                        <Banknote size={12} strokeWidth={2.2} aria-hidden="true" />
                      )}
                      {getPaymentMethodLabel(displayOrder)} · {getPaymentStatusLabel(displayOrder)}
                    </span>
                  </div>
                  {paymentMethod === "GCash" && (
                    <div className="odm-cost-row">
                      <span>GCash Reference</span>
                      <strong>{gcashReference || "Not recorded"}</strong>
                    </div>
                  )}
                  {String(paymentMethod).toLowerCase() === "cash" ? (
                    <>
                      <div className="odm-cost-row">
                        <span>Cash Tendered</span>
                        <strong>{peso(displayOrder.cashTendered ?? displayOrder.cash_tendered ?? orderTotal)}</strong>
                      </div>
                      <div className="odm-cost-row">
                        <span>Change Due</span>
                        <strong>
                          {Number(displayOrder.changeDue ?? displayOrder.change_due ?? 0) === 0 &&
                          Math.abs(Number(displayOrder.cashTendered ?? displayOrder.cash_tendered ?? orderTotal) - Number(orderTotal)) < 0.01 ? (
                            <>
                              ₱0.00 <span className="odm-tag-exact">(Exact Cash)</span>
                            </>
                          ) : (
                            peso(displayOrder.changeDue ?? displayOrder.change_due ?? 0)
                          )}
                        </strong>
                      </div>
                    </>
                  ) : (
                    <div className="odm-cost-row">
                      <span>Settlement</span>
                      <strong style={{ fontSize: "0.82rem", color: "#6b7280" }}>Exact · Electronic (No change)</strong>
                    </div>
                  )}
                </div>

                <div className={`odm-total-banner ${isCancelled ? "is-voided" : ""}`}>
                  <span className="odm-total-label">
                    <Wallet size={16} strokeWidth={2.2} aria-hidden="true" />
                    {isCancelled ? "Voided Order Amount" : "Collected Total"}
                  </span>
                  <strong>{peso(orderTotal)}</strong>
                </div>

                <PhoneFold phone={isPhone} title={canViewCostBreakdown ? "Cost & ingredients" : "Ingredients used"} className="odm-fold--cogs">
                {canViewCostBreakdown ? (
                  <section className="odm-cogs-card" aria-label="Ingredient COGS and Margin Breakdown">
                    <div className="odm-section-head">
                      <h4>Cost &amp; Ingredient Breakdown ({portal === "admin" ? "Admin" : ""})</h4>
                      {uncostedLineCount > 0 && (
                        <span className="odm-status-pill pending">
                          {uncostedLineCount} uncosted item{uncostedLineCount === 1 ? "" : "s"}
                        </span>
                      )}
                    </div>

                    <div className="odm-cogs-grid">
                      <div className="odm-cogs-stat">
                        <span>Estimated COGS</span>
                        <strong>{peso(totalCost)}</strong>
                      </div>
                      <div className="odm-cogs-stat">
                        <span>Gross Profit</span>
                        <strong>{isCancelled ? "₱0.00" : peso(grossProfit)}</strong>
                      </div>
                      <div className="odm-cogs-stat">
                        <span>Gross Margin</span>
                        <strong>{isCancelled ? "0.0%" : `${marginPct.toFixed(1)}%`}</strong>
                      </div>
                    </div>

                    {isWaitingDetails ? (
                      <p className="odm-subtitle">Loading ingredient deduction ledger...</p>
                    ) : consumptions.length > 0 ? (
                      <div className="odm-consumption-bars-wrap">
                        <div className="odm-consumption-ruler" aria-hidden="true">
                          <span>Ingredient</span>
                          <span>Source</span>
                          <span>Used Amount</span>
                          <span>Line Cost</span>
                        </div>
                        <div className="odm-consumption-bar-list" role="list" aria-label="Ingredient deductions">
                          {consumptions.map((entry, idx) => {
                            const ingredientName =
                              entry.inventoryName ||
                              entry.itemName ||
                              entry.productName ||
                              entry.name ||
                              "Ingredient";
                            const rawCost = entry.totalCost ?? entry.lineCost ?? 0;
                            const costDisplay =
                              rawCost > 0 && rawCost < 0.01
                                ? "<₱0.01"
                                : peso(rawCost);
                            return (
                              <div className="odm-consumption-bar-row" key={entry.id || idx} role="listitem">
                                <div className="odm-consumption-bar-main">
                                  <span className="odm-consumption-bar-idx">#{String(idx + 1).padStart(2, "0")}</span>
                                  <div className="odm-consumption-bar-info">
                                    <strong className="odm-consumption-bar-title">{ingredientName}</strong>
                                    {entry.reversedAt && <span className="odm-tag-reversed">Restored</span>}
                                  </div>
                                </div>
                                <div className="odm-consumption-bar-source">
                                  <span className="odm-consumption-source-tag">{entry.source || "Recipe"}</span>
                                </div>
                                <div className="odm-consumption-bar-qty">
                                  <span className="odm-consumption-qty-chip">
                                    {formatConsumptionQuantity(entry.quantityUsed ?? entry.quantity, entry.unit)}
                                  </span>
                                </div>
                                <div className="odm-consumption-bar-cost">
                                  <strong>{costDisplay}</strong>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <p className="odm-subtitle">No ingredient deductions recorded for this order.</p>
                    )}
                  </section>
                ) : (
                  <section className="odm-cogs-card" aria-label="Ingredients used">
                    <div className="odm-section-head">
                      <h4>Ingredients Used</h4>
                    </div>

                    {isWaitingDetails ? (
                      <p className="odm-subtitle">Loading ingredients used...</p>
                    ) : operationalIngredients.length > 0 ? (
                      <div className="odm-consumption-bars-wrap is-operational-only">
                        <div className="odm-consumption-ruler" aria-hidden="true">
                          <span>Ingredient</span>
                          <span>Source</span>
                          <span>Used Amount</span>
                        </div>
                        <div className="odm-consumption-bar-list" role="list" aria-label="Ingredients used">
                          {operationalIngredients.map((entry, idx) => {
                            const ingredientName =
                              entry.inventoryName ||
                              entry.itemName ||
                              entry.productName ||
                              entry.name ||
                              "Ingredient";
                            return (
                              <div className="odm-consumption-bar-row" key={entry.id || idx} role="listitem">
                                <div className="odm-consumption-bar-main">
                                  <span className="odm-consumption-bar-idx">#{String(idx + 1).padStart(2, "0")}</span>
                                  <div className="odm-consumption-bar-info">
                                    <strong className="odm-consumption-bar-title">{ingredientName}</strong>
                                    {entry.reversedAt && <span className="odm-tag-reversed">Restored</span>}
                                  </div>
                                </div>
                                <div className="odm-consumption-bar-source">
                                  <span className="odm-consumption-source-tag">{entry.source || "Recipe"}</span>
                                </div>
                                <div className="odm-consumption-bar-qty">
                                  <span className="odm-consumption-qty-chip">
                                    {formatConsumptionQuantity(entry.quantityUsed ?? entry.quantity, entry.unit)}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <p className="odm-subtitle">No ingredient deductions recorded for this order.</p>
                    )}
                  </section>
                )}
                </PhoneFold>
              </div>

              <aside className="odm-aside">
                <div className="odm-confirm-row">
                {isCancelled ? (
                  <span className="odm-confirm-badge cancelled">
                    <ShieldAlert size={15} strokeWidth={2.4} aria-hidden="true" />
                    Order Cancelled / Voided
                  </span>
                ) : isConfirmed ? (
                  <span className="odm-confirm-badge confirmed">
                    <Check size={15} strokeWidth={3} aria-hidden="true" />
                    Order Confirmed
                  </span>
                ) : (
                  <span className="odm-confirm-badge pending">
                    <Clock size={15} strokeWidth={2.4} aria-hidden="true" />
                    Pending Confirmation
                  </span>
                )}

                {!isCancelled && !isConfirmed && typeof onConfirmOrder === "function" && (
                  <button
                    type="button"
                    className="odm-btn secondary"
                    onClick={handleConfirmOrderClick}
                    disabled={actionBusy}
                  >
                    <Check size={15} strokeWidth={2.4} aria-hidden="true" />
                    {actionBusy ? "Confirming..." : "Confirm Order"}
                  </button>
                )}
                </div>

                <PhoneFold phone={isPhone} title="Order info" className="odm-fold--meta">
                <dl className="odm-meta">
                  <div>
                    <dt><Hash size={13} strokeWidth={2.2} aria-hidden="true" /> Order ID</dt>
                    <dd>{displayOrder.id}</dd>
                  </div>
                  <div>
                    <dt><User size={13} strokeWidth={2.2} aria-hidden="true" /> Customer</dt>
                    <dd>{displayOrder.customer || displayOrder.customerName || WALK_IN_CUSTOMER_NAME}</dd>
                  </div>
                  <div>
                    <dt><User size={13} strokeWidth={2.2} aria-hidden="true" /> Created By</dt>
                    <dd>{displayOrder.createdBy || displayOrder.cashier || "Staff"}</dd>
                  </div>
                  {displayOrder.confirmedByName && (
                    <div>
                      <dt><Check size={13} strokeWidth={2.2} aria-hidden="true" /> Confirmed By</dt>
                      <dd>{displayOrder.confirmedByName}</dd>
                    </div>
                  )}
                  {displayOrder.paidByName && (
                    <div>
                      <dt><Wallet size={13} strokeWidth={2.2} aria-hidden="true" /> Paid By</dt>
                      <dd>{displayOrder.paidByName}</dd>
                    </div>
                  )}
                  {displayOrder.completedByName && (
                    <div>
                      <dt><Check size={13} strokeWidth={2.2} aria-hidden="true" /> Completed By</dt>
                      <dd>{displayOrder.completedByName}</dd>
                    </div>
                  )}
                  <div>
                    <dt><Utensils size={13} strokeWidth={2.2} aria-hidden="true" /> Order Type</dt>
                    <dd>{displayOrder.type || "Counter"}</dd>
                  </div>
                  <div>
                    <dt><CalendarDays size={13} strokeWidth={2.2} aria-hidden="true" /> Created</dt>
                    <dd>{formatAuditTimestamp(displayOrder.createdAt)}</dd>
                  </div>
                  {displayOrder.sessionId != null && (
                    <div>
                      <dt><Clock size={13} strokeWidth={2.2} aria-hidden="true" /> Shift Session</dt>
                      <dd>#{displayOrder.sessionId}</dd>
                    </div>
                  )}
                  <div>
                    <dt><MessageSquare size={13} strokeWidth={2.2} aria-hidden="true" /> Notes</dt>
                    <dd>{displayOrder.notes || "None"}</dd>
                  </div>
                </dl>
                </PhoneFold>

                <PhoneFold phone={isPhone} title="Status history" className="odm-fold--timeline">
                <div className="odm-timeline">
                  <div className="odm-section-head">
                    <h4>Status Audit Trail</h4>
                  </div>
                  {isWaitingDetails ? (
                    <p className="odm-subtitle">Loading status events...</p>
                  ) : statusEvents.length > 0 ? (
                    <ul className="odm-timeline-list">
                      {statusEvents.map((ev) => (
                        <li
                          key={ev.id}
                          className={`odm-timeline-item ${ev.toStatus === "Cancelled" ? "is-cancelled" : ""}`}
                        >
                          <strong>
                            {ev.fromStatus ? `${ev.fromStatus} -> ${ev.toStatus}` : `Created (${ev.toStatus})`}
                          </strong>
                          <span>
                            {ev.actorName}
                            {ev.reason ? ` · ${ev.reason}` : ""}
                          </span>
                          <small>{formatAuditTimestamp(ev.createdAt)}</small>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="odm-subtitle">
                      {fetchedState.error || "Order status history will appear as transitions occur."}
                    </p>
                  )}
                </div>
                </PhoneFold>

                <div className="odm-actions">
                  {typeof onPrintReceipt === "function" && (
                    <button
                      type="button"
                      className="odm-btn primary"
                      onClick={() => onPrintReceipt(displayOrder)}
                    >
                      <Printer size={15} strokeWidth={2.2} aria-hidden="true" />
                      Print Receipt
                    </button>
                  )}

                  {canVoid && !isCancelled && typeof onVoidOrder === "function" && (
                    <button
                      type="button"
                      className="odm-btn danger-outline"
                      onClick={handleEnterVoidMode}
                    >
                      <ShieldAlert size={15} strokeWidth={2.2} aria-hidden="true" />
                      Void / Cancel Order
                    </button>
                  )}

                  <button
                    type="button"
                    className="odm-btn neutral"
                    onClick={requestClose}
                  >
                    Close
                  </button>
                </div>
              </aside>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default OrderDetailsModal;
