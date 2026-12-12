import { Link, useLocation } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  BarChart2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  ClipboardList,
  HandCoins,
  Folder,
  Landmark,
  LayoutGrid,
  LogOut,
  Package,
  Settings,
  ShoppingBag,
  Tags,
  Trash2,
  UserCog,
  Users,
  CalendarCheck,
  Utensils,
  Wallet,
  HeartPulse,
} from "lucide-react";

import amayaLogo from "../assets/images/amayalogo.png";
import adminAvatar from "../assets/images/icon/admin1.svg";
import SidebarLogoButton from "./SidebarLogoButton.jsx";
import AdminNotificationNavItem from "./AdminNotificationNavItem.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { isOwnerName } from "../utils/ownerName.js";
import { EXPENSE_NAV_CATEGORIES, EXPENSE_NAV_TREE, getExpenseNavCategory } from "../config/expenseNavigation.js";

const EXPENSES_BASE = "/admin/expenses-payroll";

// How the expense pages are grouped comes from the shared EXPENSE_NAV_TREE. A node with children
// is a folder that opens to show its pages (it is not a page itself).

const expenseGroupKey = (slug) => `expense-group-${slug}`;

// Where payroll is done (staff list, payroll runs) sits at the top of the Labor and Payroll folder,
// above the expense pages that show what it cost. `matchPrefix` keeps Payroll highlighted on a run.
const LABOR_TOOL_PAGES = [
  { key: "payroll-staff", to: `${EXPENSES_BASE}/staff`, label: "Staff", Icon: Users },
  { key: "payroll-runs", to: `${EXPENSES_BASE}/payroll`, label: "Payroll", Icon: HandCoins, matchPrefix: true },
];

const pathMatches = (item, pathname) =>
  pathname === item.to || Boolean(item.matchPrefix && pathname.startsWith(`${item.to}/`));

function expensePageItem(category) {
  return {
    key: `expense-${category.slug}`,
    to: `${EXPENSES_BASE}/${category.slug}`,
    label: category.label,
    Icon: Circle,
  };
}

function buildExpenseNavItems() {
  const placed = new Set();
  const items = EXPENSE_NAV_TREE.flatMap((node) => {
    const category = getExpenseNavCategory(node.slug);
    if (!category) return [];
    placed.add(node.slug);
    if (!node.children?.length) return [expensePageItem(category)];
    const pages = node.children.flatMap((childSlug) => {
      const child = getExpenseNavCategory(childSlug);
      if (!child) return [];
      placed.add(childSlug);
      return [expensePageItem(child)];
    });
    const tools = node.slug === "labor-and-payroll" ? LABOR_TOOL_PAGES : [];
    return [{ key: expenseGroupKey(node.slug), label: category.label, Icon: Folder, children: [...tools, ...pages] }];
  });
  // Any category not listed above still gets a page link, so a new category never disappears.
  EXPENSE_NAV_CATEGORIES.forEach((category) => {
    if (!placed.has(category.slug)) items.push(expensePageItem(category));
  });
  return items;
}

const isNavItemActive = (item, pathname) =>
  item.to ? pathMatches(item, pathname) : Boolean(item.children?.some((child) => isNavItemActive(child, pathname)));

// Which folders should be open for the current page.
function expandedForPath(pathname) {
  const open = {
    inventory: pathname.startsWith("/admin/inventory"),
    expensesPayroll: pathname.startsWith(EXPENSES_BASE),
  };
  EXPENSE_NAV_TREE.forEach((node) => {
    if (node.children?.some((slug) => pathname === `${EXPENSES_BASE}/${slug}`)) {
      open[expenseGroupKey(node.slug)] = true;
    }
  });
  if (LABOR_TOOL_PAGES.some((page) => pathMatches(page, pathname))) {
    open[expenseGroupKey("labor-and-payroll")] = true;
  }
  return open;
}

const NAV_BY_ROLE = {
  admin: [
    {
      label: "MAIN MENU",
      items: [
        { key: "dashboard", to: "/admin", label: "Dashboard", Icon: LayoutGrid },
        {
          key: "inventory",
          label: "Inventory",
          Icon: Package,
          children: [
            { key: "inventoryIngredients", to: "/admin/inventory", label: "Inventory Ingredients", Icon: ClipboardList },
            { key: "wasteTracker", to: "/admin/inventory/waste-tracker", label: "Waste & Spoilage Tracker", Icon: Trash2 },
          ],
        },
        {
          key: "expensesPayroll",
          label: "Expenses and Payroll",
          Icon: Wallet,
          children: [
            { key: "expense-budget-overview", to: EXPENSES_BASE, label: "Budget Overview", Icon: Wallet },
            ...buildExpenseNavItems(),
          ],
        },
        { key: "menu", to: "/admin/menu", label: "Menu Management", Icon: Utensils },
        { key: "attendance", to: "/admin/attendance", label: "Attendance", Icon: CalendarCheck },
      ],
    },
    {
      label: "MANAGEMENT",
      items: [
        { key: "employees", to: "/admin/employees", label: "Employee Management", Icon: UserCog },
        { key: "system-health", to: "/admin/system-health", label: "System Health", Icon: HeartPulse },
        { key: "categories", to: "/admin/categories", label: "Categories", Icon: Tags },
        { key: "reports", to: "/admin/reports", label: "Reports", Icon: BarChart2 },
        { key: "finances", to: "/admin/finances", label: "Finances", Icon: Landmark },
        { key: "archive", to: "/admin/archive", label: "Archive / Trash", Icon: Archive },
        { key: "notifications", label: "Notifications", notification: true },
        { key: "settings", to: "/admin/settings", label: "Settings", Icon: Settings },
      ],
    },
  ],
  staff: [
    {
      label: "MAIN MENU",
      items: [
        { key: "menu", to: "/staff/menu", label: "Menu", Icon: Utensils },
        { key: "dashboard", to: "/staff/dashboard", label: "Dashboard", Icon: LayoutGrid },
        { key: "orders", to: "/staff/orders", label: "Orders", Icon: ShoppingBag, countKey: true },
        { key: "customerRequests", to: "/staff/online-orders", label: "Website requests", Icon: ClipboardList },
      ],
    },
    {
      label: "ACCOUNT",
      items: [
        { key: "settings", to: "/staff/settings", label: "Settings", Icon: Settings },
      ],
    },
  ],
};

// Portrait iPads (820px) and phones are too narrow for the full sidebar: it gets squeezed
// into a rail with the brand text and section labels spilling out. Below this width the
// sidebar always renders as the proper collapsed icon rail.
const RAIL_QUERY = "(max-width: 900px)";

function useNarrowRail() {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia(RAIL_QUERY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(RAIL_QUERY);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return narrow;
}

function Sidebar({
  role = "admin",
  activeTab = "",
  orderCount = 0,
  sidebarCollapsed: sidebarCollapsedProp = false,
  onToggle,
  sections = NAV_BY_ROLE[role],
  logo = amayaLogo,
  className = "",
}) {
  const { logout, user } = useAuth();
  const narrowRail = useNarrowRail();
  const sidebarCollapsed = sidebarCollapsedProp || narrowRail;
  const ownerName = isOwnerName(user?.displayName) ? user.displayName : "";
  const location = useLocation();
  const [animatedItem, setAnimatedItem] = useState("");
  const [expandedNav, setExpandedNav] = useState(() => expandedForPath(location.pathname));
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef(null);

  // Opening a page by link, back button or URL opens its folder. It never closes other folders.
  const [navPath, setNavPath] = useState(location.pathname);
  if (navPath !== location.pathname) {
    setNavPath(location.pathname);
    const open = Object.entries(expandedForPath(location.pathname)).filter(([, isOpen]) => isOpen);
    if (open.length) setExpandedNav((current) => ({ ...current, ...Object.fromEntries(open) }));
  }

  useEffect(() => {
    if (!accountOpen) return undefined;
    const close = (e) => { if (e.type === "keydown" ? e.key === "Escape" : !accountRef.current?.contains(e.target)) setAccountOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, [accountOpen]);
  const resolvedSections = sections || NAV_BY_ROLE.admin;
  const portalLabel = role === "staff" ? "Staff Portal" : "Admin Portal";

  const replayNavMotion = (itemKey) => {
    setAnimatedItem("");
    window.requestAnimationFrame(() => setAnimatedItem(itemKey));
  };

  return (
    <aside
      className={`amaya-sidebar amaya-sidebar--${role}-frame ${role === "admin" ? "amaya-sidebar--admin-frame" : ""} ${sidebarCollapsed ? "amaya-sidebar--collapsed" : ""} ${className}`.trim()}
      aria-label={`${portalLabel} navigation`}
      aria-expanded={!sidebarCollapsed}
      data-collapsed={sidebarCollapsed ? "true" : "false"}
    >
      <div className="amaya-sidebar-brand">
        <SidebarLogoButton
          logo={logo}
          alt="Amaya's Drinks & Bites"
          collapsed={sidebarCollapsed}
          onToggle={onToggle}
        />
        <div className="amaya-sidebar-brand-text">
          <strong>Amaya</strong>
          <span>{portalLabel}</span>
        </div>
        <button
          type="button"
          className="sidebar-toggle-btn amaya-sidebar-toggle-btn amaya-sidebar-toggle"
          onClick={onToggle}
          aria-label={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
          title={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
        >
          {sidebarCollapsed ? (
            <ChevronRight size={18} strokeWidth={2.4} aria-hidden="true" />
          ) : (
            <ChevronLeft size={18} strokeWidth={2.4} aria-hidden="true" />
          )}
        </button>
      </div>

      <nav className="amaya-sidebar-nav" aria-label={`${portalLabel} menu`}>
        {resolvedSections.map((section) => (
          <div className="amaya-sidebar-section" key={section.label}>
            <span className="amaya-sidebar-section-label">{section.label}</span>
            {section.items.map((item) => {
              if (item.notification) {
                return <AdminNotificationNavItem key={item.key} active={item.key === activeTab} />;
              }
              if (item.children?.length) {
                const childIsActive = isNavItemActive(item, location.pathname);
                const isExpanded = Boolean(expandedNav[item.key]);
                return (
                  <div className={`amaya-sidebar-nav-group amaya-sidebar-nav-group--${item.key}`} key={item.key}>
                    <button
                      type="button"
                      className={`amaya-sidebar-link amaya-sidebar-group-toggle${childIsActive ? " active" : ""}${animatedItem === item.key ? " nav-clicked" : ""}`}
                      aria-expanded={isExpanded}
                      aria-controls={`${item.key}-submenu`}
                      onClick={() => {
                        setExpandedNav((current) => ({ ...current, [item.key]: !current[item.key] }));
                        replayNavMotion(item.key);
                      }}
                      title={item.label}
                    >
                      <item.Icon aria-hidden="true" />
                      <span className="amaya-sidebar-link-label">{item.label}</span>
                      <ChevronDown className="amaya-sidebar-link-chevron" aria-hidden="true" />
                    </button>
                    {isExpanded && (
                      <div className="amaya-sidebar-submenu" id={`${item.key}-submenu`}>
                        {item.children.map((child) => {
                          if (child.children?.length) {
                            const groupHasActive = isNavItemActive(child, location.pathname);
                            const groupOpen = Boolean(expandedNav[child.key]);
                            return (
                              <div className="amaya-sidebar-subgroup" key={child.key}>
                                <button
                                  type="button"
                                  className={`amaya-sidebar-link amaya-sidebar-sublink amaya-sidebar-group-toggle amaya-sidebar-subgroup-toggle${groupHasActive ? " has-active" : ""}`}
                                  aria-expanded={groupOpen}
                                  aria-controls={`${child.key}-submenu`}
                                  onClick={() => setExpandedNav((current) => ({ ...current, [child.key]: !current[child.key] }))}
                                  title={child.label}
                                >
                                  <child.Icon aria-hidden="true" />
                                  <span className="amaya-sidebar-link-label">{child.label}</span>
                                  <ChevronDown className="amaya-sidebar-link-chevron" aria-hidden="true" />
                                </button>
                                {groupOpen && (
                                  <div className="amaya-sidebar-submenu amaya-sidebar-submenu--nested" id={`${child.key}-submenu`}>
                                    {child.children.map((page) => {
                                      const pageActive = pathMatches(page, location.pathname);
                                      return (
                                        <Link
                                          key={page.key}
                                          to={page.to}
                                          className={`amaya-sidebar-link amaya-sidebar-sublink${pageActive ? " active" : ""}${animatedItem === page.key ? " nav-clicked" : ""}`}
                                          aria-current={pageActive ? "page" : undefined}
                                          onClick={() => replayNavMotion(page.key)}
                                          title={page.label}
                                        >
                                          <page.Icon aria-hidden="true" />
                                          <span className="amaya-sidebar-link-label">{page.label}</span>
                                        </Link>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          }
                          const childActive = pathMatches(child, location.pathname);
                          return (
                            <Link
                              key={child.key}
                              to={child.to}
                              className={`amaya-sidebar-link amaya-sidebar-sublink${childActive ? " active" : ""}${animatedItem === child.key ? " nav-clicked" : ""}`}
                              aria-current={childActive ? "page" : undefined}
                              onClick={() => replayNavMotion(child.key)}
                              title={child.label}
                            >
                              <child.Icon aria-hidden="true" />
                              <span className="amaya-sidebar-link-label">{child.label}</span>
                            </Link>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              }
              const isActive = item.key === activeTab;
              const count = item.countKey ? orderCount : null;
              const hasCount = Number.isFinite(count) && count > 0;

              return (
                <Link
                  key={item.key}
                  to={item.to}
                  className={`amaya-sidebar-link${isActive ? " active" : ""}${animatedItem === item.key ? " nav-clicked" : ""}`}
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => replayNavMotion(item.key)}
                  title={item.label}
                >
                  <item.Icon aria-hidden="true" />
                  <span className="amaya-sidebar-link-label">{item.label}</span>
                  {hasCount ? <em className="amaya-sidebar-link-count">{count}</em> : null}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="amaya-sidebar-bottom" ref={accountRef}>
        {role !== "admin" && (
          <>
        <a
          href={import.meta.env.VITE_CUSTOMER_URL || (typeof window !== "undefined" ? `${window.location.origin}/` : "/")}
          className="amaya-sidebar-link"
          title="Back to Website"
        >
          <ArrowLeft aria-hidden="true" />
          <span className="amaya-sidebar-link-label">Back to Website</span>
        </a>
        <Link
          to="/login"
          className="amaya-sidebar-link amaya-sidebar-link--logout"
          onClick={logout}
          title="Log Out"
        >
          <LogOut aria-hidden="true" />
          <span className="amaya-sidebar-link-label">Log Out</span>
        </Link>
        </>
        )}
        {role === "admin" && (
          <>
            {accountOpen && (
              <div className="amaya-sidebar-account-menu" role="menu">
                <a href={import.meta.env.VITE_CUSTOMER_URL || (typeof window !== "undefined" ? `${window.location.origin}/` : "/")} className="amaya-sidebar-link" role="menuitem">
                  <ArrowLeft aria-hidden="true" />
                  <span className="amaya-sidebar-link-label">Back to Website</span>
                </a>
                <Link to="/login" className="amaya-sidebar-link amaya-sidebar-link--logout" onClick={logout} role="menuitem">
                  <LogOut aria-hidden="true" />
                  <span className="amaya-sidebar-link-label">Log Out</span>
                </Link>
              </div>
            )}
            <button
              type="button"
              className="amaya-sidebar-profile amaya-sidebar-profile--button"
              title={ownerName ? `${ownerName} account` : "Administrator account"}
              aria-haspopup="menu"
              aria-expanded={accountOpen}
              onClick={() => setAccountOpen((o) => !o)}
            >
              <div className="amaya-sidebar-profile-avatar">
                <img src={adminAvatar} alt="" aria-hidden="true" />
                <i className="amaya-sidebar-profile-dot" aria-hidden="true" />
              </div>
              <div className="amaya-sidebar-profile-copy">
                <strong className={ownerName ? "owner-name" : undefined}>{ownerName || "Administrator"}</strong>
                <span>Owner access · signed in</span>
              </div>
              <ChevronUp className="amaya-sidebar-profile-chevron" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </aside>
  );
}

export default Sidebar;
