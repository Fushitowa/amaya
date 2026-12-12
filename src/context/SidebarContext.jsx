import { useCallback, useMemo, useState } from "react";
import { SidebarContext } from "./SidebarContextValue.jsx";

export function SidebarProvider({ children }) {
  // Start as a rail on tablets (iPad landscape is ~1180px) so the page gets the room.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => typeof window !== "undefined" && window.innerWidth <= 1200,
  );

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => !collapsed);
  }, []);

  const value = useMemo(
    () => ({ sidebarCollapsed, toggleSidebar }),
    [sidebarCollapsed, toggleSidebar],
  );

  return (
    <SidebarContext.Provider value={value}>
      {children}
    </SidebarContext.Provider>
  );
}
