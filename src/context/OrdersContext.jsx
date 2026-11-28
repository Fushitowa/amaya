/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { apiRequest } from "../utils/api.js";
import { useAuth } from "./AuthContext.jsx";
import {
  notifyOrderCompleted,
  notifyOrderCreated,
  notifyReceiptPrinted,
} from "../utils/notifications.js";
import { formatManilaTime, manilaDayNumber } from "../../shared/manilaDate.js";
import { DATA_CHANGED_EVENT, SAFETY_NET_REFRESH_MS } from "../utils/changeFeed.js";

const OrdersContext = createContext(null);

export const PAYMENT_STATUS_PAID = "Paid";
export const DEFAULT_PAYMENT_METHOD = "Cash";
export const WALK_IN_CUSTOMER_NAME = "Walk-in Customer";
export const WALK_IN_INITIALS = "WC";
export const ORDER_STATUS_FLOW = ["Pending", "Preparing", "Completed"];

export function getNextAllowedStatuses(currentStatus) {
  if (currentStatus === "Cancelled") return [];
  const index = ORDER_STATUS_FLOW.indexOf(currentStatus);
  return index < 0 || index === ORDER_STATUS_FLOW.length - 1
    ? []
    : ORDER_STATUS_FLOW.slice(index + 1);
}

export function canTransitionTo(currentStatus, nextStatus) {
  return getNextAllowedStatuses(currentStatus).includes(nextStatus);
}

export function normalizeOrderCustomer(order) {
  return order && typeof order === "object"
    ? { ...order, customer: order.customer || WALK_IN_CUSTOMER_NAME }
    : order;
}

export function normalizeOrderPayment(order) {
  if (!order || typeof order !== "object") return order;
  const isCancelled = order.status === "Cancelled";
  const payment = isCancelled
    ? (order.payment && order.payment !== PAYMENT_STATUS_PAID ? order.payment : "Voided")
    : (order.payment || PAYMENT_STATUS_PAID);
  return {
    ...order,
    payment,
    paymentMethod: order.paymentMethod || DEFAULT_PAYMENT_METHOD,
    paidAt: isCancelled ? null : (order.paidAt || order.createdAt || null),
  };
}

function mergeOrdersWithActiveQueue(recentOrders = [], activeQueue = []) {
  const byId = new Map();
  for (const order of activeQueue) {
    if (order?.id) byId.set(order.id, order);
  }
  for (const order of recentOrders) {
    if (order?.id && !byId.has(order.id)) {
      byId.set(order.id, order);
    }
  }
  return [...byId.values()].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

export function OrdersProvider({ children }) {
  const [orders, setOrders] = useState([]);
  const [activeQueueOrders, setActiveQueueOrders] = useState([]);
  const [loadedUserId, setLoadedUserId] = useState(null);
  const [ordersError, setOrdersError] = useState("");
  const { user } = useAuth();
  const userId = user?.id ?? null;

  const loadOrdersBundle = useCallback(async (signal = undefined) => {
    const reqOpts = signal ? { signal } : {};
    const [saved, activeQueue] = await Promise.all([
      apiRequest("/orders", reqOpts),
      apiRequest("/orders/active-queue", reqOpts).catch((err) => {
        if (err?.name === "AbortError") throw err;
        return [];
      }),
    ]);
    const normalizedRecent = (Array.isArray(saved) ? saved : []).map((order) =>
      normalizeOrderPayment(normalizeOrderCustomer(order)),
    );
    const normalizedQueue = (Array.isArray(activeQueue) ? activeQueue : []).map((order) =>
      normalizeOrderPayment(normalizeOrderCustomer(order)),
    );
    const merged = mergeOrdersWithActiveQueue(normalizedRecent, normalizedQueue);
    return { merged, normalizedQueue };
  }, []);

  const refreshOrders = useCallback(async () => {
    if (!userId) return [];
    try {
      const { merged, normalizedQueue } = await loadOrdersBundle();
      setOrders(merged);
      setActiveQueueOrders(normalizedQueue);
      setLoadedUserId(userId);
      setOrdersError("");
      return merged;
    } catch (error) {
      setLoadedUserId(userId);
      setOrdersError(error?.message || "Could not load orders.");
      throw error;
    }
  }, [loadOrdersBundle, userId]);

  useEffect(() => {
    if (!userId) return undefined;
    let active = true;
    let controller = null;
    const refresh = () => {
      if (controller) controller.abort();
      controller = new AbortController();
      loadOrdersBundle(controller.signal)
        .then(({ merged, normalizedQueue }) => {
          if (!active) return;
          setOrders(merged);
          setActiveQueueOrders(normalizedQueue);
          setLoadedUserId(userId);
          setOrdersError("");
        })
        .catch((error) => {
          if (error?.name === "AbortError") return;
          console.error("Could not load orders:", error.message);
          if (active) {
            setLoadedUserId(userId);
            setOrdersError(error?.message || "Could not load orders.");
          }
        });
    };
    const onInterval = () => {
      if (document.visibilityState === "hidden") return;
      refresh();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    refresh();
    // Refetch when the server's change feed moves (was: every 15 s whether or not anything
    // changed); the slow interval only covers edits made outside the API.
    const interval = window.setInterval(onInterval, SAFETY_NET_REFRESH_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener(DATA_CHANGED_EVENT, refresh);
    window.addEventListener("amaya:session-changed", refresh);
    window.addEventListener("amaya:stock-mutated", refresh);
    return () => {
      active = false;
      if (controller) controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener(DATA_CHANGED_EVENT, refresh);
      window.removeEventListener("amaya:session-changed", refresh);
      window.removeEventListener("amaya:stock-mutated", refresh);
    };
  }, [loadOrdersBundle, userId]);

  const fetchOrderDetails = useCallback(async (orderNumber) => {
    const details = await apiRequest(`/orders/${encodeURIComponent(orderNumber)}`);
    return normalizeOrderPayment(normalizeOrderCustomer(details));
  }, []);

  const isCurrentUserLoaded = Boolean(userId && loadedUserId === userId);

  const value = useMemo(() => ({
    orders: user ? orders : [],
    activeQueueOrders: user ? activeQueueOrders : [],
    loading: Boolean(userId && !isCurrentUserLoaded),
    error: isCurrentUserLoaded ? ordersError : "",
    refreshOrders,
    fetchOrderDetails,
    addOrder: async (payload) => {
      const order = await apiRequest("/orders", { method: "POST", body: JSON.stringify(payload) });
      const normalized = normalizeOrderPayment(normalizeOrderCustomer(order));
      setOrders((current) => [normalized, ...current]);
      notifyOrderCreated(normalized);
      window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
      return normalized;
    },
    updateOrderStatus: async (id, status) => {
      const current = orders.find((entry) => entry.id === id);
      if (!current || !canTransitionTo(current.status, status)) return undefined;
      const updated = await apiRequest(`/orders/${encodeURIComponent(id)}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      const normalized = normalizeOrderPayment(normalizeOrderCustomer(updated));
      setOrders((items) => items.map((entry) => entry.id === id ? normalized : entry));
      if (status === "Completed") notifyOrderCompleted(normalized);
      return normalized;
    },
    printReceipt: (id) => {
      const order = orders.find((entry) => entry.id === id);
      if (order) notifyReceiptPrinted(order);
    },
    confirmOrder: async (id) => {
      const updated = await apiRequest(`/orders/${encodeURIComponent(id)}/confirm`, {
        method: "PATCH",
        body: "{}",
      });
      const normalized = normalizeOrderPayment(normalizeOrderCustomer(updated));
      setOrders((items) => items.map((entry) => entry.id === id ? normalized : entry));
      return normalized;
    },
    markOrderPaid: async (id, paymentMethod) => {
      const updated = await apiRequest(`/orders/${encodeURIComponent(id)}/payment`, {
        method: "PATCH",
        body: JSON.stringify({ paymentMethod }),
      });
      const normalized = normalizeOrderPayment(normalizeOrderCustomer(updated));
      setOrders((items) => items.map((entry) => entry.id === id ? normalized : entry));
      return normalized;
    },
    voidOrder: async (orderNumber, { reason, restoreStock }) => {
      const updated = await apiRequest(`/orders/${encodeURIComponent(orderNumber)}/void`, {
        method: "POST",
        body: JSON.stringify({ reason, restoreStock }),
      });
      const normalized = normalizeOrderPayment(normalizeOrderCustomer(updated));
      setOrders((items) => items.map((entry) => entry.id === orderNumber ? normalized : entry));
      window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
      return normalized;
    },
    revertOrderItem: async (orderNumber, itemId, { quantity, reason, restoreStock, authorizationPassword, adminPassword, clientRequestId } = {}) => {
      const updated = await apiRequest(
        `/orders/${encodeURIComponent(orderNumber)}/items/${encodeURIComponent(itemId)}/revert`,
        {
          method: "POST",
          body: JSON.stringify({
            quantity,
            reason,
            restoreStock,
            authorizationPassword: authorizationPassword ?? adminPassword,
            adminPassword: adminPassword ?? authorizationPassword,
            ...(clientRequestId ? { clientRequestId } : {}),
          }),
        },
      );
      const normalized = normalizeOrderPayment(normalizeOrderCustomer(updated));
      setOrders((items) => items.map((entry) => entry.id === orderNumber ? normalized : entry));
      window.dispatchEvent(new CustomEvent("amaya:stock-mutated"));
      return normalized;
    },
  }), [activeQueueOrders, fetchOrderDetails, isCurrentUserLoaded, orders, ordersError, refreshOrders, user, userId]);

  return <OrdersContext.Provider value={value}>{children}</OrdersContext.Provider>;
}

export function useOrders() {
  return useContext(OrdersContext);
}

export function getOrderTime(createdAt) {
  return formatManilaTime(createdAt);
}

// Compares Manila day numbers instead of two formatted date strings. The old version built two
// Intl formatters per order (~250 µs), so a 500-order dashboard refresh spent ~128 ms in here.
export function isToday(createdAt) {
  if (!createdAt) return false;
  const day = manilaDayNumber(createdAt);
  return Number.isFinite(day) && day === manilaDayNumber(Date.now());
}

export function isOrderPaid(order) {
  return Boolean(order && order.status !== "Cancelled" && order.payment === PAYMENT_STATUS_PAID);
}

export function getPaymentStatusLabel(order) {
  if (order?.status === "Cancelled") return "VOIDED";
  if (order?.payment === undefined && order?.status === undefined) return "PAID";
  return isOrderPaid(order) ? "PAID" : String(order?.payment ?? "UNPAID").toUpperCase();
}

export function getPaymentMethodLabel(order) {
  return String(order?.paymentMethod || DEFAULT_PAYMENT_METHOD).toUpperCase();
}
