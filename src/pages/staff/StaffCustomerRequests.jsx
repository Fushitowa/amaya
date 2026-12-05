import { useCallback, useEffect, useState } from "react";
import { Check, Clock3, Menu, Phone, RefreshCw, ShoppingBag, X } from "lucide-react";
import Sidebar from "../../components/Sidebar.jsx";
import StaffNotificationBell from "../../components/StaffNotificationBell.jsx";
import { apiRequest } from "../../utils/api.js";
import { formatManilaDateTime } from "../../../shared/manilaDate.js";
import "../../assets/css/staff/staff-orders.css";
import "../../assets/css/sidebar.css";
import "../../assets/css/sidebar-collapse.css";
import "../../assets/css/staff/customer-requests.css";

const FILTERS = ["pending", "confirmed", "declined"];
const peso = (amount) => `₱${Number(amount || 0).toFixed(2)}`;

export default function StaffCustomerRequests() {
  const [requests, setRequests] = useState([]);
  const [status, setStatus] = useState("pending");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [updatingId, setUpdatingId] = useState(null);
  const [notice, setNotice] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => window.matchMedia("(max-width: 800px)").matches);

  const loadRequests = useCallback(async () => {
    setLoading(true);
    try {
      const result = await apiRequest(`/orders/customer-requests?status=${status}`);
      setRequests(Array.isArray(result?.items) ? result.items : []);
      setError("");
    } catch (loadError) {
      setError(loadError?.message || "Could not load website pickup requests.");
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    const timer = window.setTimeout(() => loadRequests(), 0);
    return () => window.clearTimeout(timer);
  }, [loadRequests]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 800px)");
    const sync = () => setIsMobile(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const reviewRequest = async (request, nextStatus) => {
    setUpdatingId(request.id);
    setNotice("");
    try {
      await apiRequest(`/orders/customer-requests/${request.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status: nextStatus }),
      });
      setNotice(`${request.requestNumber} marked ${nextStatus}.`);
      await loadRequests();
    } catch (reviewError) {
      setError(reviewError?.message || "Could not update the pickup request.");
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <div className={`staff-orders-page customer-requests-page ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${isMobile ? "is-mobile" : ""} ${mobileNavOpen ? "mobile-nav-open" : ""}`}>
      {mobileNavOpen && <div className="so-backdrop" onClick={() => setMobileNavOpen(false)} aria-hidden="true" />}
      <Sidebar role="staff" activeTab="customerRequests" sidebarCollapsed={sidebarCollapsed} onToggle={() => (isMobile ? setMobileNavOpen(false) : setSidebarCollapsed((current) => !current))} />
      <main className="so-main customer-requests-main">
        <header className="so-appbar customer-requests-appbar">
          {isMobile && <button type="button" className="so-icon-btn" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation"><Menu size={23} /></button>}
          <div className="customer-requests-title"><span>Storefront</span><h1>Website pickup requests</h1></div>
          <button type="button" className="customer-requests-refresh" onClick={loadRequests} disabled={loading} aria-label="Refresh requests"><RefreshCw size={17} /></button>
          <StaffNotificationBell />
        </header>

        <section className="customer-requests-content">
          <div className="customer-requests-intro">
            <div><strong>Requests from your customer website</strong><p>Confirm availability with the customer. A request is unpaid and does not reserve stock; ring it through the POS when taking payment.</p></div>
            <span><ShoppingBag size={18} /> {requests.length} {status} {requests.length === 1 ? "request" : "requests"}</span>
          </div>

          <div className="customer-request-filters" role="tablist" aria-label="Request status">
            {FILTERS.map((filter) => <button key={filter} type="button" role="tab" aria-selected={status === filter} className={status === filter ? "is-active" : ""} onClick={() => setStatus(filter)}>{filter}</button>)}
          </div>

          {notice && <p className="customer-request-notice" role="status">{notice}</p>}
          {error && <div className="customer-request-error" role="alert">{error}<button type="button" onClick={loadRequests}>Try again</button></div>}
          {loading ? <div className="customer-request-empty"><RefreshCw size={20} className="is-spinning" /><p>Loading requests…</p></div> : null}
          {!loading && !error && requests.length === 0 ? <div className="customer-request-empty"><ShoppingBag size={26} /><strong>No {status} requests</strong><p>New website pickup requests will appear here.</p></div> : null}

          <div className="customer-request-list">
            {!loading && requests.map((request) => (
              <article className="customer-request-card" key={request.id}>
                <div className="customer-request-card-head">
                  <div><span className="customer-request-number">{request.requestNumber}</span><h2>{request.customerName}</h2><small><Clock3 size={13} /> {formatManilaDateTime(request.createdAt)}</small></div>
                  <strong className={`customer-request-status ${request.status}`}>{request.status}</strong>
                </div>
                <a className="customer-request-phone" href={`tel:${request.customerPhone}`}><Phone size={15} /> {request.customerPhone}</a>
                <div className="customer-request-items">
                  {request.items.map((item, index) => <div key={`${item.productId}-${index}`}><span><b>{item.quantity}×</b> {item.name}{item.size && item.size !== "Regular" ? ` · ${item.size}` : ""}{item.addons?.length ? ` · ${item.addons.map((addon) => addon.label).join(", ")}` : ""}</span><strong>{peso(item.lineTotal)}</strong></div>)}
                </div>
                {request.notes && <p className="customer-request-notes"><b>Customer note:</b> {request.notes}</p>}
                <div className="customer-request-card-foot"><strong>Subtotal <span>{peso(request.subtotal)}</span></strong>
                  {request.status === "pending" && <div><button type="button" className="request-decline" disabled={updatingId === request.id} onClick={() => reviewRequest(request, "declined")}><X size={15} /> Decline</button><button type="button" className="request-confirm" disabled={updatingId === request.id} onClick={() => reviewRequest(request, "confirmed")}><Check size={15} /> Confirm</button></div>}
                  {request.status !== "pending" && request.reviewNote && <small>{request.reviewNote}</small>}
                </div>
              </article>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
