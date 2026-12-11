import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import pool from "./database.js";
import authRoutes from "./routes/auth.js";
import menuRoutes from "./routes/menu.js";
import orderRoutes from "./routes/orders.js";
import inventoryRoutes from "./routes/inventory.js";
import settingsRoutes from "./routes/settings.js";
import notificationRoutes, { runInventoryAlertCheck } from "./routes/notifications.js";
import archiveRoutes, { runArchivePurgeCheck } from "./routes/archive.js";
import decisionRoutes from "./routes/decisions.js";
import sessionRoutes from "./routes/sessions.js";
import reportRoutes from "./routes/reports.js";
import financesRoutes from "./routes/finances.js";
import payrollRoutes from "./routes/payroll.js";
import mediaRoutes from "./routes/media.js";
import changesRoutes from "./routes/changes.js";
import paymentRoutes from "./routes/payments.js";
import webhookRoutes from "./routes/webhooks.js";
import securityRoutes from "./routes/security.js";
import systemRoutes from "./routes/system.js";
import {
  addStrike,
  attackProbeGuard,
  ipGuard,
  loadBlocks,
  purgeSecurityData,
  rateLimitHandler,
} from "./services/securityGuard.js";
import { sweepExpiredGatewayPayments } from "./services/paymentSettlementService.js";
import { markChanged, markChangedOnWrite } from "./utils/changeFeed.js";
import { refreshLedgerBalanceCache } from "./utils/ledgerBalanceCache.js";
import { refreshSalesDayFacts } from "./services/salesFactsService.js";
import { refreshMovementCounts } from "./utils/movementCounts.js";
import { DB_UPDATE_REQUIRED_MESSAGE, findPendingMigrations, isSchemaBehindError } from "./utils/migrationStatus.js";

const app = express();
const port = Number(process.env.PORT || 3001);

const isProduction = process.env.NODE_ENV === "production";
const lanOriginRegex = /^http:\/\/(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?$/;
const configuredOrigins = (process.env.WEB_ORIGIN || "").split(",").map((origin) => origin.trim()).filter(Boolean);
const devOrigins = isProduction
  ? []
  : ["http://localhost:5173", "http://localhost:5174", "http://127.0.0.1:5173", "http://127.0.0.1:5174", lanOriginRegex];
const allowedOrigins = [...new Set([...configuredOrigins, ...devOrigins])];
// Behind a hosting proxy (Render, Railway) every request would otherwise look like it comes from the
// proxy's IP, so the rate limiters would count all visitors together. Set TRUST_PROXY=1 when hosted.
if (process.env.TRUST_PROXY) {
  app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);
}
app.use(helmet());
app.use(cors({
  origin: allowedOrigins,
  exposedHeaders: ["X-Export-Truncated", "X-Export-Total", "X-Export-Count"],
}));
// Blocked addresses are refused before any route runs (after CORS, so the portal can show the
// reason); attack probes are answered with a plain 404 and their sender is blocked.
app.use(ipGuard);
app.use(attackProbeGuard);

// PayMongo signs the raw request body, so its webhook is mounted before any JSON parser.
app.use("/api/webhooks", webhookRoutes);

const largeJsonParser = express.json({ limit: "9mb" });
const defaultJsonParser = express.json({ limit: "1mb" });
app.use("/api/menu", largeJsonParser);
app.use("/api/inventory", largeJsonParser);
app.use(defaultJsonParser);

app.get("/", (_request, response) => {
  response.json({ name: "Amaya API", status: "running", health: "/api/health" });
});

app.get("/api/health", async (_request, response) => {
  try {
    const [rows] = await pool.query("SELECT 1 AS connected");
    const pendingMigrations = await findPendingMigrations(pool).catch(() => []);
    response.json({
      status: "ok",
      connected: Boolean(rows[0]?.connected),
      // Migration names describe the schema, so the public hosted API keeps them to itself.
      ...(isProduction ? {} : { pendingMigrations }),
      // The API answers, but features built on pending migrations will fail until they are applied.
      migrationsCurrent: pendingMigrations.length === 0,
    });
  } catch (error) {
    console.error("Database health check failed:", error.message);
    response.status(503).json({ status: "error", message: "Could not connect to the database." });
  }
});

// Every limiter answers a refused request through rateLimitHandler, which also counts it as a strike
// against the sender's address (enough of them blocks the address).
const limiter = (windowMs, limits) => rateLimit({
  windowMs,
  limit: process.env.NODE_ENV === "test" ? limits.test : (process.env.NODE_ENV === "production" ? limits.production : limits.development),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const loginLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 10, development: 15 });
const revertAuthLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 15, development: 30 });
const changePasswordLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 10, development: 15 });
const decisionsLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 30, development: 60 });
const exportCsvLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 20, development: 40 });
const customerRequestLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 12, development: 20 });
// The login screen loads the cashier tiles on every visit, so they get their own limiter rather
// than spending login attempts.
const cashierTilesLimiter = limiter(15 * 60 * 1000, { test: 1000, production: 120, development: 240 });
// Overall ceiling per address. Each open portal tab polls /api/changes every 4 s (75 requests per
// 5 minutes), so 1500 leaves room for a whole store of devices sharing one internet address.
const apiLimiter = limiter(5 * 60 * 1000, { test: 100000, production: 1500, development: 5000 });
app.use("/api", apiLimiter);
app.get("/api/auth/cashier-tiles", cashierTilesLimiter);
app.post("/api/auth/login", loginLimiter);
app.post("/api/auth/switch-cashier", loginLimiter);
app.post("/api/auth/change-password", changePasswordLimiter);
app.post("/api/orders/customer-requests", customerRequestLimiter);
app.post("/api/orders/:orderNumber/items/:itemId/revert", revertAuthLimiter);
app.use("/api/decisions", decisionsLimiter);
app.get("/api/reports/export.csv", exportCsvLimiter);
// Change feed: every write through the API moves one in-memory counter, and portal tabs poll
// GET /api/changes (O(1)) to learn when to refetch. Registered after the rate limiters (a refused
// request changes nothing) and before every router. See utils/changeFeed.js.
app.use("/api", markChangedOnWrite);
app.use("/api/changes", changesRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/archive", archiveRoutes);
app.use("/api/decisions", decisionRoutes);
app.use("/api/sessions", sessionRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/finances", financesRoutes);
app.use("/api/payroll", payrollRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/security", securityRoutes);
app.use("/api/system", systemRoutes);

// A miss under a real API section is usually a portal newer than this server (deploy skew), so only
// misses outside the API's sections count as someone scanning for hidden pages.
const API_SECTIONS = new Set([
  "health", "webhooks", "changes", "auth", "menu", "orders", "inventory", "settings", "notifications",
  "archive", "decisions", "sessions", "reports", "finances", "payroll", "media", "payments", "security", "system",
]);
const HARMLESS_MISSES = /^\/(?:favicon\.ico|robots\.txt|apple-touch-icon[\w.-]*\.png|\.well-known\/[\w./-]*)$/i;
app.use((request, response) => {
  const [, first, section] = request.path.split("/");
  const knownSection = first === "api" && API_SECTIONS.has(section);
  if (!knownSection && !HARMLESS_MISSES.test(request.path)) {
    addStrike(request, "unknown_route", `${request.method} ${request.path.slice(0, 120)}`).catch(() => {});
  }
  response.status(404).json({ message: knownSection ? `Route not found: ${request.method} ${request.path}` : "Not found." });
});

app.use((error, _request, response, _next) => {
  // Code newer than the database (a migration not applied yet): say so plainly instead of a generic
  // 500, so the owner knows to run Setup / Migrate rather than restarting.
  if (isSchemaBehindError(error)) {
    console.error(`API request failed: database is behind the code (${error.code}: ${error.sqlMessage || error.message}). Run 'npm run db:migrate'.`);
    return response.status(503).json({ message: DB_UPDATE_REQUIRED_MESSAGE, code: "DB_UPDATE_REQUIRED" });
  }
  const status = Number(error.status) || 500;
  if (status >= 500) console.error("API request failed:", error);
  response.status(status).json({
    message: status < 500 ? error.message : "An unexpected server error occurred.",
    ...(status < 500 && error.details ? { details: error.details } : {}),
  });
});

let monitorInterval = null;
const server = app.listen(port, () => {
  console.log(`Amaya API listening at http://localhost:${port}`);
  findPendingMigrations(pool)
    .then((pending) => {
      if (pending.length) {
        console.warn(
          `WARNING: ${pending.length} database migration(s) not applied: ${pending.join(", ")}. ` +
            "Features that depend on them will fail. Run 'npm run db:migrate' or press 'Update the database' in the control panel.",
        );
      }
    })
    .catch((error) => console.warn("Could not check database migrations:", error.message));
  const runBackgroundMonitors = () => {
    // Pick up blocks from the database (survives restarts) and drop old security records.
    loadBlocks().catch(() => {});
    purgeSecurityData().catch(() => {});
    runInventoryAlertCheck()
      .then(({ inactiveAlerts }) => {
        if (!inactiveAlerts) return;
        markChanged(); // new alert notifications were written outside any request
        console.log(`Inventory inactivity monitor found ${inactiveAlerts} newly inactive item(s).`);
      })
      .catch((error) => console.warn("Inventory inactivity monitor check failed:", error.message));
    runArchivePurgeCheck()
      .then(({ purgedMenuCount = 0, purgedInventoryCount = 0 } = {}) => {
        const purgedCount = purgedMenuCount + purgedInventoryCount;
        if (!purgedCount) return;
        markChanged(); // archived rows were deleted outside any request
        console.log(`Archive auto-purge removed ${purgedCount} expired item(s) older than 30 days.`);
      })
      .catch((error) => console.warn("Archive auto-purge check failed:", error.message));
    // Fold finished journal lines into the balance cache (migration 057), so account balances
    // read ~52 rows plus a minute or two of new lines. Quietly skipped until 057 is applied.
    refreshLedgerBalanceCache()
      .then(({ folded = 0 } = {}) => {
        if (folded >= 10_000) console.log(`Ledger balance cache caught up on ${folded} journal line(s).`);
      })
      .catch((error) => console.warn("Ledger balance cache refresh failed:", error.message));
    // Keep the daily sales facts (migration 058) current: drop days whose orders changed, then
    // compute missing closed days within a few seconds. Quietly skipped until 058 is applied.
    refreshSalesDayFacts()
      .then(({ backfilledDays = 0, remainingDays = 0 } = {}) => {
        if (backfilledDays >= 30) console.log(`Sales facts computed ${backfilledDays} day(s); ${remainingDays} left.`);
      })
      .catch((error) => console.warn("Sales facts refresh failed:", error.message));
    // Fold finished stock movements into per-day counts (migration 058) for the staff report.
    refreshMovementCounts()
      .catch((error) => console.warn("Stock movement counts refresh failed:", error.message));
    // GCash QR payments (migration 059): settle or close QRs whose time ran out, in case a
    // webhook was missed. Quietly skipped until 059 is applied.
    sweepExpiredGatewayPayments()
      .then(({ closed = 0, settled = 0 } = {}) => {
        if (closed || settled) console.log(`GCash payment sweep: ${settled} settled, ${closed} closed.`);
      })
      .catch((error) => console.warn("GCash payment sweep failed:", error.message));
  };
  runBackgroundMonitors();
  monitorInterval = setInterval(runBackgroundMonitors, 60_000);
  monitorInterval.unref();
});

let shuttingDown = false;
async function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  await new Promise((resolve) => server.close(() => resolve()));
  await pool.end();
}

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
