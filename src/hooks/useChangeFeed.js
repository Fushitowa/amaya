import { useEffect } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { apiRequest } from "../utils/api.js";
import { createChangeFeed, DATA_CHANGED_EVENT } from "../utils/changeFeed.js";

/**
 * One change feed per signed-in portal tab. When the API's change counter moves, it dispatches
 * DATA_CHANGED_EVENT on window; the orders, menu, inventory and notification contexts refetch on it.
 */
export function useChangeFeed() {
  const { user } = useAuth() || {};
  const userId = user?.id ?? null;

  useEffect(() => {
    if (!userId) return undefined;
    const feed = createChangeFeed({
      fetchSnapshot: () => apiRequest("/changes"),
      onChange: (snapshot) => window.dispatchEvent(new CustomEvent(DATA_CHANGED_EVENT, { detail: snapshot })),
      isHidden: () => document.visibilityState === "hidden",
    });
    return () => feed.stop();
  }, [userId]);
}
