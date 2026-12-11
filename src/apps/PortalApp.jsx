import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router-dom";
import RequireAuth from "../components/RequireAuth.jsx";
import ErrorBoundary from "../components/ErrorBoundary.jsx";
import Login from "../pages/Login.jsx";
import StaffMenu from "../pages/staff/StaffMenu.jsx";
import StaffOrder from "../pages/staff/StaffOrder.jsx";
import StaffCustomerRequests from "../pages/staff/StaffCustomerRequests.jsx";
import StaffDashboard from "../pages/staff/StaffDashboard.jsx";
import StaffSetting from "../pages/staff/StaffSetting.jsx";
import StaffReceipt from "../pages/staff/StaffReceipt.jsx";
import StaffQuantity from "../pages/staff/StaffQuantity.jsx";
import AdminDashboard from "../pages/admin/AdminDashboard.jsx";
import AdminInventory from "../pages/admin/AdminInventory.jsx";
import AdminWasteTracker from "../pages/admin/AdminWasteTracker.jsx";
import AdminExpenseCategory from "../pages/admin/AdminExpenseCategory.jsx";
import AdminExpenseBudgetOverview from "../pages/admin/AdminExpenseBudgetOverview.jsx";
import AdminStaff from "../pages/admin/AdminStaff.jsx";
import AdminAttendance from "../pages/admin/AdminAttendance.jsx";
import AdminPayroll from "../pages/admin/AdminPayroll.jsx";
import StaffExpenseRecord from "../pages/staff/StaffExpenseRecord.jsx";
import AdminMenuManagement from "../pages/admin/AdminMenuManagement.jsx";
import AdminCategories from "../pages/admin/AdminCategories.jsx";
import AdminReport from "../pages/admin/AdminReport.jsx";
import AdminFinances from "../pages/admin/AdminFinances.jsx";
import AdminSettings from "../pages/admin/AdminSettings.jsx";
import AdminEmployees from "../pages/admin/AdminEmployees.jsx";
import AdminArchive from "../pages/admin/AdminArchive.jsx";
import AdminNotifications from "../pages/admin/AdminNotifications.jsx";
import AdminSystemHealth from "../pages/admin/AdminSystemHealth.jsx";
import { SidebarProvider } from "../context/SidebarContext.jsx";
import { useChangeFeed } from "../hooks/useChangeFeed.js";

export default function PortalApp() {
  // Tells the data contexts when the server's data changed (see utils/changeFeed.js).
  useChangeFeed();
  return (
    <BrowserRouter>
      <SidebarProvider>
        <Routes>
          <Route path="/" element={<Navigate to="/login" replace />} />
          <Route path="/login" element={<Login />} />
          <Route path="/staff" element={<Navigate to="/staff/menu" replace />} />
          <Route element={<RequireAuth roles={["staff"]}><ErrorBoundary><Outlet /></ErrorBoundary></RequireAuth>}>
            <Route path="/staff/menu" element={<StaffMenu />} />
            <Route path="/staff/orders" element={<StaffOrder />} />
            <Route path="/staff/online-orders" element={<StaffCustomerRequests />} />
            <Route path="/staff/dashboard" element={<StaffDashboard />} />
            <Route path="/staff/settings" element={<StaffSetting />} />
            <Route path="/staff/order-confirmation" element={<Navigate to="/staff/menu" replace />} />
            <Route path="/staff/receipt" element={<StaffReceipt />} />
            <Route path="/staff/quantity" element={<StaffQuantity />} />
            <Route path="/staff/expenses/new" element={<StaffExpenseRecord />} />
          </Route>
          <Route element={<RequireAuth roles={["admin"]}><ErrorBoundary><Outlet /></ErrorBoundary></RequireAuth>}>
            <Route path="/admin" element={<AdminDashboard />} />
            <Route path="/admin/orders" element={<Navigate to="/admin" replace />} />
            <Route path="/admin/inventory" element={<AdminInventory />} />
            <Route path="/admin/inventory/waste-tracker" element={<AdminWasteTracker />} />
            <Route path="/admin/expenses-payroll" element={<AdminExpenseBudgetOverview />} />
            <Route path="/admin/expenses-payroll/staff" element={<AdminStaff />} />
            <Route path="/admin/attendance" element={<AdminAttendance />} />
            <Route path="/admin/expenses-payroll/payroll/:runId?" element={<AdminPayroll />} />
            <Route path="/admin/expenses-payroll/:category" element={<AdminExpenseCategory />} />
            <Route path="/admin/menu" element={<AdminMenuManagement />} />
            <Route path="/admin/employees" element={<AdminEmployees />} />
            <Route path="/admin/system-health" element={<AdminSystemHealth />} />
            <Route path="/admin/categories" element={<AdminCategories />} />
            <Route path="/admin/reports" element={<AdminReport />} />
            <Route path="/admin/finances" element={<AdminFinances />} />
            <Route path="/admin/archive" element={<AdminArchive />} />
            <Route path="/admin/notifications" element={<AdminNotifications />} />
            <Route path="/admin/settings" element={<AdminSettings />} />
          </Route>
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </SidebarProvider>
    </BrowserRouter>
  );
}
