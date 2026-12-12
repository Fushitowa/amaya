// The only people who may sign in as an admin (owner). Any other admin row in the database,
// however it got there, is refused at sign-in and on every request.
export const OWNER_ACCOUNTS = Object.freeze([
  Object.freeze({ username: "dex", displayName: "dex (admin)" }),
  Object.freeze({ username: "markie", displayName: "markie (admin)" }),
  Object.freeze({ username: "amaya", displayName: "amaya (admin)" }),
  Object.freeze({ username: "admin", displayName: "admin (admin)" }),
]);

export const OWNER_USERNAMES = new Set(OWNER_ACCOUNTS.map((account) => account.username));

// The test suite creates throwaway admins in its own *_test database, so the lock stays off there
// unless a test turns it on. Everywhere else, and always in production, the lock is on.
export function ownerLockActive() {
  if (process.env.OWNER_LOCK === "on") return true;
  if (process.env.NODE_ENV === "production") return true;
  if (process.env.NODE_ENV === "test" || /_test$/i.test(process.env.DB_NAME || "")) return false;
  return true;
}

/** Staff accounts always pass. An admin passes only when their username is one of the owners. */
export function isAllowedAccount(user) {
  if (!user || user.role !== "admin") return true;
  if (!ownerLockActive()) return true;
  return OWNER_USERNAMES.has(String(user.username || "").trim().toLowerCase());
}
