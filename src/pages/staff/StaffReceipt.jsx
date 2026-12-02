import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import amayaLogo from "../../assets/images/amayalogo.png";
import { useAuth } from "../../context/AuthContext.jsx";
import { useTheme } from "../../context/ThemeContext.jsx";
import { formatBusinessTime, useBusiness, defaultBusinessSettings } from "../../context/BusinessContext.jsx";
import { getPaymentStatusLabel } from "../../context/OrdersContext.jsx";
import { notifyStaff } from "../../utils/notifications.js";
import { formatManilaDate, formatManilaTime } from "../../../shared/manilaDate.js";
import { encodeCode128 } from "../../utils/code128.js";
import "../../assets/css/staff/staff-receipt.css";

function StaffReceipt() {
  const navigate = useNavigate();
  const location = useLocation();
  const { businessSettings } = useBusiness() || {};
  const business = businessSettings || defaultBusinessSettings;

  const rawOrderState = location.state?.order;
  const orderRecord = useMemo(
    () => (rawOrderState && !Array.isArray(rawOrderState) && typeof rawOrderState === "object"
      ? rawOrderState
      : (location.state?.orderRecord || null)),
    [rawOrderState, location.state?.orderRecord],
  );
  const order = useMemo(() => {
    const rawItems = Array.isArray(rawOrderState)
      ? rawOrderState
      : (Array.isArray(orderRecord?.items) ? orderRecord.items : []);
    return rawItems.map((item) => ({
      ...item,
      title: item?.title || item?.name || item?.productName || "Item",
      price: Number(item?.price ?? item?.unitPrice ?? 0),
      quantity: Number(item?.quantity ?? 0),
    }));
  }, [rawOrderState, orderRecord]);

  const customerName = location.state?.customerName || orderRecord?.customer || orderRecord?.customerName || "Walk-in Customer";
  const orderType = location.state?.orderType || orderRecord?.type || orderRecord?.orderType || "Dine-in";
  const paymentMethod = location.state?.paymentMethod || orderRecord?.paymentMethod || orderRecord?.payment || "Cash";
  const rawPaymentStatus = location.state?.paymentStatus ?? orderRecord?.paymentStatus;
  const paymentStatus = rawPaymentStatus
    ? String(rawPaymentStatus).toUpperCase()
    : getPaymentStatusLabel({ payment: location.state?.payment ?? orderRecord?.payment });
  const subtotal = Number(location.state?.subtotal ?? orderRecord?.subtotal ?? 0);
  const discountAmount = Number(location.state?.discountAmount ?? orderRecord?.discountAmount ?? 0);
  const discountLabel = location.state?.discountLabel ?? orderRecord?.discountLabel ?? "";
  const taxAmount = Number(location.state?.taxAmount ?? orderRecord?.taxAmount ?? 0);
  // Prefer the rate the saved order was actually charged at (tax / taxable amount).
  const taxableAmount = subtotal - discountAmount;
  const savedVatRate = taxAmount > 0 && taxableAmount > 0 ? Math.round((taxAmount / taxableAmount) * 100) : null;
  const vatRatePercent = Number(location.state?.vatRatePercent ?? orderRecord?.vatRatePercent ?? savedVatRate ?? (business.vatEnabled ? (business.vatRatePercent ?? 12) : 0));
  const total = Number(location.state?.total ?? orderRecord?.total ?? Math.max(0, subtotal - discountAmount + taxAmount));
  const cashTendered = Number(location.state?.cashTendered ?? orderRecord?.cashTendered ?? total);
  const changeDue = Number(location.state?.changeDue ?? orderRecord?.changeDue ?? 0);
  const receiptFooterText = String(business.receiptFooter || "Thank you for visiting Amaya!").trim() || "Thank you for visiting Amaya!";

  // No fabricated order number: the receipt only ever shows a real one.
  const orderNumber = location.state?.orderId || orderRecord?.id || orderRecord?.orderNumber || "NEW";
  const printPreferences = useMemo(() => {
    if (location.state?.printPreferences) return location.state.printPreferences;
    try {
      return JSON.parse(localStorage.getItem("amaya-staff-preferences") || "{}");
    } catch {
      return {};
    }
  }, [location.state?.printPreferences]);
  const printerPaperSize = printPreferences.printerPaperSize === "58mm" ? "58mm" : "80mm";
  const receiptWidth = printerPaperSize === "58mm" ? "219px" : "300px";
  // The station saved with the order wins; local settings only fill in for test prints and old orders.
  const stationName = String(
    location.state?.stationName || orderRecord?.station || printPreferences.stationName || "POS Terminal #1",
  ).trim() || "POS Terminal #1";
  const barcode = useMemo(
    () => (orderNumber && orderNumber !== "NEW" ? encodeCode128(String(orderNumber)) : null),
    [orderNumber],
  );
  const { user } = useAuth() || {};
  const { darkMode } = useTheme() || {};
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 760px)").matches
  );

  useEffect(() => {
    const query = window.matchMedia("(max-width: 760px)");
    const sync = () => setIsMobile(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const cashierName = location.state?.cashierName || orderRecord?.cashier || orderRecord?.cashierName || user?.displayName || "Staff";

  const shouldAutoPrint = printPreferences.autoPrintReceipt !== undefined
    ? Boolean(printPreferences.autoPrintReceipt)
    : Boolean(business.autoPrintReceipt);
  useEffect(() => {
    if (!shouldAutoPrint || orderNumber === "NEW" || location.state?.testPrint) return undefined;
    const timer = window.setTimeout(() => window.print(), 400);
    return () => window.clearTimeout(timer);
  }, [location.state?.testPrint, orderNumber, shouldAutoPrint]);

  const createdAt = location.state?.createdAt || orderRecord?.createdAt;

  const date = useMemo(() => {
    const parsed = createdAt ? new Date(createdAt) : null;
    const target = parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
    return formatManilaDate(target);
  }, [createdAt]);

  const time = useMemo(() => {
    const parsed = createdAt ? new Date(createdAt) : null;
    const target = parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
    return formatManilaTime(target);
  }, [createdAt]);

  const handlePrint = () => {
    window.print();
    if (orderNumber && orderNumber !== "NEW" && !location.state?.testPrint) {
      notifyStaff("receipt_printed", {
        title: "Receipt printed",
        message: `Receipt printed for order #${orderNumber}`,
      });
    }
  };

  const slipArticle = (
    <article className="thermal-slip printable-receipt-area" style={{ "--receipt-width": receiptWidth, "--receipt-print-width": receiptWidth }}>
      <header className="slip-header">
        {printPreferences.printLogoOnReceipt !== false && <img src={amayaLogo} alt="Amaya Logo" className="slip-logo" />}
        <h2 className="slip-title">{business.businessName || "AMAYA DRINKS & BITES"}</h2>
        {business.address ? <p className="slip-meta-text">{business.address}</p> : null}
        {business.phone ? <p className="slip-meta-text">Contact: {business.phone}</p> : null}
        <p className="slip-meta-text">Store Hours: {formatBusinessTime(business.openingTime || "09:00")} - {formatBusinessTime(business.closingTime || "19:00")}</p>
      </header>

      <div className="slip-divider-dashed"></div>

      <div className="slip-meta-grid">
        <div className="slip-meta-row">
          <span>ORDER NO:</span>
          <strong>{orderNumber}</strong>
        </div>
        <div className="slip-meta-row">
          <span>DATE:</span>
          <span>{date}</span>
        </div>
        <div className="slip-meta-row">
          <span>TIME:</span>
          <span>{time}</span>
        </div>
        <div className="slip-meta-row">
          <span>STATION:</span>
          <strong>{stationName}</strong>
        </div>
        <div className="slip-meta-row">
          <span>CASHIER:</span>
          <strong>{cashierName}</strong>
        </div>
        <div className="slip-meta-row">
          <span>CUSTOMER:</span>
          <strong>{customerName}</strong>
        </div>
        <div className="slip-meta-row">
          <span>ORDER TYPE:</span>
          <strong>{String(orderType).toUpperCase()}</strong>
        </div>
        <div className="slip-meta-row">
          <span>PAYMENT METHOD:</span>
          <strong>{String(paymentMethod).toUpperCase()}</strong>
        </div>
        <div className="slip-meta-row">
          <span>PAYMENT STATUS:</span>
          <strong className="slip-paid">{paymentStatus}</strong>
        </div>
      </div>

      <div className="slip-divider-dashed"></div>

      <table className="slip-table">
        <thead>
          <tr>
            <th style={{ width: "32px" }}>QTY</th>
            <th>ITEM</th>
            <th className="th-right" style={{ width: "55px" }}>PRICE</th>
            <th className="th-right" style={{ width: "65px" }}>TOTAL</th>
          </tr>
        </thead>
        <tbody>
          {order.map((item, index) => (
            <tr key={`${item.title}-${index}`}>
              <td>{item.quantity}</td>
              <td>
                {item.title}
                {item.flavor && (
                  <span style={{ fontSize: "9.5px", color: "#666", display: "block" }}>
                    Flavor: {item.flavor}
                  </span>
                )}
                {item.size && item.size !== "Regular" && (
                  <span style={{ fontSize: "9.5px", color: "#666", display: "block" }}>
                    Size: {item.size}
                  </span>
                )}
                {item.addons && item.addons.length > 0 && (
                  <span style={{ fontSize: "9.5px", color: "#666", display: "block" }}>
                    +{item.addons.join(", ")}
                  </span>
                )}
              </td>
              <td className="td-right">₱{Number(item.price || 0).toFixed(2)}</td>
              <td className="td-right">
                ₱{(Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="slip-divider-dashed"></div>

      <div className="slip-calc">
        <div className="slip-calc-row">
          <span>Subtotal:</span>
          <span>₱{subtotal.toFixed(2)}</span>
        </div>
        {discountAmount > 0 && (
          <div className="slip-calc-row">
            <span>Discount{discountLabel ? ` (${discountLabel})` : ""}:</span>
            <span>-₱{discountAmount.toFixed(2)}</span>
          </div>
        )}
        <div className="slip-calc-row">
          <span>Tax / VAT ({taxAmount > 0 || business.vatEnabled ? `${vatRatePercent}%` : "0%"}):</span>
          <span>₱{taxAmount.toFixed(2)}</span>
        </div>
        <div className="slip-calc-row slip-calc-total">
          <strong>TOTAL AMOUNT:</strong>
          <strong>₱{total.toFixed(2)}</strong>
        </div>

        {String(paymentMethod).toLowerCase() === "cash" && (
          <>
            <div className="slip-calc-row" style={{ marginTop: "4px" }}>
              <span>Cash Tendered:</span>
              <span>₱{cashTendered.toFixed(2)}</span>
            </div>
            <div className="slip-calc-row" style={{ fontWeight: 700 }}>
              <span>Change Due:</span>
              <span>₱{changeDue.toFixed(2)}</span>
            </div>
          </>
        )}

        <div className="slip-calc-row slip-paid-row">
          <span>Payment Status:</span>
          <strong>{String(paymentStatus || "PAID").toUpperCase()}</strong>
        </div>
      </div>

      <div className="slip-divider-dashed"></div>

      <div className="slip-barcode-area">
        {barcode ? (
          <svg
            className="slip-barcode-svg"
            viewBox={`0 0 ${barcode.totalWidth} 40`}
            preserveAspectRatio="none"
            shapeRendering="crispEdges"
            role="img"
            aria-label={`Barcode for order ${orderNumber}`}
          >
            {barcode.bars.map((bar) => (
              <rect key={bar.x} x={bar.x} y="0" width={bar.width} height="40" fill="#000" />
            ))}
          </svg>
        ) : null}
        <span style={{ fontSize: "10px", color: "#666", letterSpacing: "1px" }}>*{orderNumber}*</span>
      </div>

      <footer className="slip-footer">
        <p style={{ margin: "2px 0", fontWeight: 700 }}>{receiptFooterText}</p>
        <p style={{ margin: "2px 0" }}>Freshly crafted drinks & savory bites.</p>
        <p style={{ margin: "2px 0", fontSize: "9px" }}>Please present this slip when claiming order.</p>
      </footer>
    </article>
  );

  // The right-hand journal page: the store's own thank-you note (Settings > Receipt footer),
  // written to the customer, plus a pencil note for the cashier about the cash.
  const hasCustomerName = customerName && customerName !== "Walk-in Customer";
  const firstItemTitle = order[0]?.title || "";
  const enjoyLine = order.length === 0
    ? ""
    : order.length === 1
      ? `Enjoy your ${firstItemTitle}.`
      : `Enjoy your ${firstItemTitle} and the ${order.length - 1 === 1 ? "other item" : `${order.length - 1} other items`}.`;
  const isPaid = String(paymentStatus).toUpperCase() === "PAID";
  const isCashPayment = String(paymentMethod).toLowerCase() === "cash";
  const cashierNote = isCashPayment
    ? changeDue > 0
      ? `Received ₱${cashTendered.toFixed(2)} cash. Give back ₱${changeDue.toFixed(2)} change.`
      : `Received ₱${cashTendered.toFixed(2)} cash, exact amount. No change to give.`
    : `Paid ₱${total.toFixed(2)} by ${paymentMethod}.`;

  const spreadView = (
    <main
      className={`staff-receipt-page journal-desk ${darkMode ? "dark-mode" : ""}`}
      style={{ "--receipt-width": receiptWidth, "--receipt-print-width": receiptWidth }}
    >
      <div className="journal-spread">
        <section className="journal-page journal-page-left" aria-label="Printed receipt">
          <div className="journal-slip-holder">
            <span className="journal-tape" aria-hidden="true" />
            {slipArticle}
          </div>
        </section>

        <section className="journal-page journal-page-right no-print" aria-label="Thank-you note">
          <p className="journal-entry-date">{date}, {time}</p>

          <div className="journal-note">
            {hasCustomerName ? <p className="journal-greeting">Dear {customerName},</p> : null}
            <h1 className="journal-thanks">{receiptFooterText}</h1>
            {enjoyLine ? <p className="journal-enjoy">{enjoyLine}</p> : null}
            <p className="journal-signature">
              <span className="journal-signature-name">{cashierName}</span>
              <span className="journal-signature-place">{business.businessName || "Amaya"}, {stationName}</span>
            </p>
          </div>

          <div className="journal-proof">
            <div className={`journal-stamp ${isPaid ? "is-paid" : "is-other"}`} aria-label={`${paymentStatus}, ₱${total.toFixed(2)}`}>
              <strong>{isPaid ? "Paid" : String(paymentStatus).toLowerCase()}</strong>
              <span>₱{total.toFixed(2)}</span>
            </div>
            <p className="journal-pencil">{cashierNote}</p>
          </div>

          {user?.role === "admin" ? (
            <p className="journal-settings-hint">
              The big note is your receipt footer. <Link to="/admin/settings">Change it in Settings</Link>.
            </p>
          ) : null}

          <nav className="journal-actions" aria-label="Receipt actions">
            <button type="button" className="journal-btn journal-btn-print" onClick={handlePrint}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="6 9 6 2 18 2 18 9" />
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                <rect x="6" y="14" width="12" height="8" />
              </svg>
              Print receipt
              <small>{printerPaperSize}</small>
            </button>
            <button type="button" className="journal-btn journal-btn-new" onClick={() => navigate("/staff/menu")}>
              New order
            </button>
            <Link to="/staff/orders" className="journal-btn journal-btn-link">
              Orders queue
            </Link>
          </nav>
        </section>
      </div>
    </main>
  );

  if (!isMobile) return spreadView;

  const itemCount = order.reduce((n, i) => n + Number(i.quantity || 0), 0);
  const isCash = String(paymentMethod).toLowerCase() === "cash";
  const details = [
    ["Order no.", orderNumber],
    ["Date", `${date} · ${time}`],
    ["Customer", customerName],
    ["Service", orderType],
    ["Payment", paymentMethod],
    ["Cashier", cashierName],
  ];

  return (
    <>
      <div className="rc-app">
        <header className="rc-appbar">
          <button type="button" className="rc-icon-btn" onClick={() => navigate("/staff/menu")} aria-label="Back to menu">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5" /><path d="m12 19-7-7 7-7" /></svg>
          </button>
          <h1>Receipt</h1>
        </header>

        <main className="rc-scroll">
          <section className="rc-hero">
            <span className="rc-check" aria-hidden="true">
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
            </span>
            <h2>{String(paymentStatus).toUpperCase() === "PAID" ? "Payment successful" : String(paymentStatus)}</h2>
            <strong className="rc-hero-amount">₱{total.toFixed(2)}</strong>
            <span className="rc-hero-sub">{itemCount} item{itemCount === 1 ? "" : "s"} · Order #{orderNumber}</span>
          </section>

          <section className="rc-card">
            <h3>Order details</h3>
            <dl className="rc-details">
              {details.map(([k, v]) => (
                <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
              ))}
            </dl>
          </section>

          <section className="rc-card">
            <h3>Items</h3>
            <ul className="rc-items">
              {order.map((item, index) => (
                <li key={`${item.title}-${index}`}>
                  <span className="rc-qty">{item.quantity}×</span>
                  <span className="rc-item-text">
                    <strong>{item.title}</strong>
                    <small>
                      {item.flavor ? `${item.flavor} · ` : ""}{item.size || "Regular"}
                      {item.addons && item.addons.length > 0 ? ` · +${item.addons.join(", ")}` : ""}
                    </small>
                  </span>
                  <span className="rc-item-price">₱{(Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2)}</span>
                </li>
              ))}
            </ul>
            <div className="rc-totals">
              <div><span>Subtotal</span><span>₱{subtotal.toFixed(2)}</span></div>
              {discountAmount > 0 && (
                <div><span>Discount{discountLabel ? ` (${discountLabel})` : ""}</span><span>-₱{discountAmount.toFixed(2)}</span></div>
              )}
              <div><span>Tax / VAT ({taxAmount > 0 || business.vatEnabled ? `${vatRatePercent}%` : "0%"})</span><span>₱{taxAmount.toFixed(2)}</span></div>
              {isCash && (
                <>
                  <div><span>Cash tendered</span><span>₱{cashTendered.toFixed(2)}</span></div>
                  <div><span>Change</span><span>₱{changeDue.toFixed(2)}</span></div>
                </>
              )}
              <div className="rc-grand"><span>Total</span><span>₱{total.toFixed(2)}</span></div>
            </div>
          </section>

          <p className="rc-thanks">{receiptFooterText}</p>
        </main>

        <footer className="rc-bottombar">
          <Link to="/staff/orders" className="rc-btn tonal">Orders</Link>
          <button type="button" className="rc-btn tonal" onClick={() => navigate("/staff/menu")}>New order</button>
          <button type="button" className="rc-btn filled" onClick={handlePrint}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="6 9 6 2 18 2 18 9" /><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><rect x="6" y="14" width="12" height="8" /></svg>
            Print
          </button>
        </footer>
      </div>

      {/* Thermal slip stays in the DOM for printing only */}
      <div className="rc-slip-print-only">{slipArticle}</div>
    </>
  );
}

export default StaffReceipt;
