import net from "node:net";
import { Router } from "express";
import pool from "../database.js";
import { httpError, requireAuth, requireRole } from "../middleware/auth.js";
import {
  blockIp,
  clientIp,
  guardEnabled,
  isAllowlisted,
  isBlockable,
  normalizeIp,
  unblockIp,
} from "../services/securityGuard.js";

const router = Router();
router.use(requireAuth, requireRole("admin"));

const MANUAL_BLOCK_MINUTES = new Set([60, 1440, 10080, 43200]);

function isMissingTable(error) {
  return error?.code === "ER_NO_SUCH_TABLE" || error?.errno === 1146;
}

router.get("/overview", async (request, response) => {
  const yourIp = clientIp(request);
  const base = {
    guardEnabled: guardEnabled(),
    yourIp,
    yourIpAllowlisted: isAllowlisted(yourIp),
    yourIpBlockable: isBlockable(yourIp),
  };
  try {
    const [blocks] = await pool.query(
      `SELECT ip, reason, offense_count AS offenseCount, is_manual AS isManual, created_at AS firstBlockedAt,
              updated_at AS lastBlockedAt, blocked_until AS blockedUntil,
              (blocked_until IS NULL OR blocked_until > NOW()) AS active
         FROM security_ip_blocks
        WHERE blocked_until IS NULL OR blocked_until > NOW() - INTERVAL 7 DAY
        ORDER BY active DESC, updated_at DESC
        LIMIT 100`,
    );
    const [events] = await pool.query(
      `SELECT e.id, e.ip, e.event_type AS type, e.detail, e.method, e.path, e.created_at AS createdAt,
              u.display_name AS userName, u.role AS userRole
         FROM security_events e
         LEFT JOIN users u ON u.id = e.user_id
        ORDER BY e.id DESC
        LIMIT 100`,
    );
    const [counts] = await pool.query(
      `SELECT event_type AS type, COUNT(*) AS total
         FROM security_events
        WHERE created_at >= NOW() - INTERVAL 1 DAY
        GROUP BY event_type`,
    );
    response.json({
      ...base,
      ready: true,
      blocks: blocks.map((row) => ({
        ip: row.ip,
        reason: row.reason,
        offenseCount: Number(row.offenseCount),
        isManual: Boolean(row.isManual),
        active: Boolean(Number(row.active)),
        firstBlockedAt: row.firstBlockedAt,
        lastBlockedAt: row.lastBlockedAt,
        blockedUntil: row.blockedUntil,
      })),
      events: events.map((row) => ({
        id: Number(row.id),
        ip: row.ip,
        type: row.type,
        detail: row.detail,
        method: row.method,
        path: row.path,
        createdAt: row.createdAt,
        userName: row.userName || null,
        userRole: row.userRole || null,
      })),
      last24h: Object.fromEntries(counts.map((row) => [row.type, Number(row.total)])),
    });
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    response.json({ ...base, ready: false, blocks: [], events: [], last24h: {} });
  }
});

router.post("/blocks", async (request, response) => {
  const ip = normalizeIp(request.body?.ip);
  if (!net.isIP(ip)) throw httpError(400, "Enter a valid IPv4 or IPv6 address.");
  if (ip === clientIp(request)) throw httpError(400, "That is your own current address. Blocking it would lock you out.");
  if (isAllowlisted(ip)) throw httpError(400, "That address is on the trusted list (IP_ALLOWLIST) and cannot be blocked.");
  const rawMinutes = request.body?.minutes;
  const minutes = rawMinutes === null || rawMinutes === "permanent" ? null : Number(rawMinutes);
  if (minutes !== null && !MANUAL_BLOCK_MINUTES.has(minutes)) throw httpError(400, "Choose 1 hour, 1 day, 7 days, 30 days, or permanent.");
  const reason = String(request.body?.reason || "Blocked by the owner").trim().slice(0, 160) || "Blocked by the owner";
  const result = await blockIp(ip, reason, { manual: true, minutes, request });
  response.status(201).json({ blocked: true, ...result });
});

router.delete("/blocks/:ip", async (request, response) => {
  const ip = normalizeIp(request.params.ip);
  if (!net.isIP(ip)) throw httpError(400, "Enter a valid IPv4 or IPv6 address.");
  const removed = await unblockIp(ip, request);
  response.json({ unblocked: true, removed });
});

export default router;
