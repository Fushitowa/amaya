import { Router } from "express";
import pool from "../database.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { findPendingMigrations } from "../utils/migrationStatus.js";
import { guardEnabled } from "../services/securityGuard.js";

const router = Router();
router.use(requireAuth, requireRole("admin"));

const STARTED_AT = Date.now();
const SLOW_DB_MS = 250;

function check(key, label, status, detail) {
  return { key, label, status, detail };
}

function isMissingTable(error) {
  return error?.code === "ER_NO_SUCH_TABLE" || error?.errno === 1146;
}

// A health bar for the owner: one score out of 100 plus the plain-words checks behind it.
// "ok" counts fully, "warn" counts half, "fail" counts nothing. No secrets or key values are
// ever returned, only whether each setting is present.
router.get("/health", async (_request, response) => {
  const checks = [];
  let dbMs = null;

  try {
    const startedAt = process.hrtime.bigint();
    await pool.query("SELECT 1");
    dbMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
    checks.push(check(
      "database",
      "Database",
      dbMs > SLOW_DB_MS ? "warn" : "ok",
      dbMs > SLOW_DB_MS ? `Connected but slow (${dbMs} ms).` : `Connected (${dbMs} ms).`,
    ));
  } catch (error) {
    console.error("System health: database check failed:", error.message);
    checks.push(check("database", "Database", "fail", "Could not reach the database."));
  }

  const dbUp = checks[0].status !== "fail";

  if (dbUp) {
    try {
      const pending = await findPendingMigrations(pool);
      checks.push(check(
        "migrations",
        "Database updates",
        pending.length ? "warn" : "ok",
        pending.length ? `${pending.length} update${pending.length === 1 ? "" : "s"} waiting to be applied.` : "Everything is up to date.",
      ));
    } catch {
      checks.push(check("migrations", "Database updates", "warn", "Could not read the update history."));
    }

    try {
      const [rows] = await pool.query(
        "SELECT SUM(is_active = 1) AS active, SUM(is_active = 0) AS disabled FROM users WHERE role = 'staff'",
      );
      const active = Number(rows[0]?.active || 0);
      const disabled = Number(rows[0]?.disabled || 0);
      checks.push(check(
        "cashiers",
        "Cashier accounts",
        active > 0 ? "ok" : "warn",
        active > 0
          ? `${active} can sign in${disabled ? `, ${disabled} disabled` : ""}.`
          : "No active cashier account. Nobody can use the POS.",
      ));
    } catch {
      checks.push(check("cashiers", "Cashier accounts", "warn", "Could not count cashier accounts."));
    }

    try {
      const [rows] = await pool.query(
        "SELECT COUNT(*) AS total FROM security_ip_blocks WHERE blocked_until IS NULL OR blocked_until > NOW()",
      );
      const blocked = Number(rows[0]?.total || 0);
      checks.push(check(
        "security",
        "Security guard",
        guardEnabled() ? "ok" : "warn",
        guardEnabled()
          ? `On. ${blocked} address${blocked === 1 ? " is" : "es are"} blocked right now.`
          : "Switched off. Suspicious addresses are not being blocked.",
      ));
    } catch (error) {
      checks.push(check(
        "security",
        "Security guard",
        guardEnabled() && isMissingTable(error) ? "warn" : guardEnabled() ? "ok" : "warn",
        guardEnabled() ? "On." : "Switched off. Suspicious addresses are not being blocked.",
      ));
    }
  }

  const gcashReady = Boolean(process.env.PAYMONGO_SECRET_KEY) && Boolean(process.env.PAYMONGO_WEBHOOK_SECRET);
  checks.push(check(
    "gcash",
    "GCash payments",
    gcashReady ? "ok" : "warn",
    gcashReady ? "PayMongo is set up." : "PayMongo keys are not set, so GCash cannot be detected automatically.",
  ));

  const memory = process.memoryUsage();
  const heapUsedMb = Math.round(memory.heapUsed / 1048576);
  const memoryMb = Math.round(memory.rss / 1048576);
  checks.push(check(
    "memory",
    "Server memory",
    memoryMb > 700 ? "warn" : "ok",
    `${memoryMb} MB in use.`,
  ));

  const points = checks.reduce((sum, item) => sum + (item.status === "ok" ? 1 : item.status === "warn" ? 0.5 : 0), 0);
  const score = Math.round((points / checks.length) * 100);
  const anyFail = checks.some((item) => item.status === "fail");
  const anyWarn = checks.some((item) => item.status === "warn");

  response.json({
    overall: anyFail ? "down" : anyWarn ? "degraded" : "healthy",
    score,
    checkedAt: new Date().toISOString(),
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    databaseMs: dbMs,
    memory: { rssMb: memoryMb, heapUsedMb },
    environment: process.env.NODE_ENV || "development",
    checks,
  });
});

export default router;
