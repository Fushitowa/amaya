// Security guard: blocks suspicious IP addresses automatically and keeps a security audit trail.
//
// Every suspicious action earns its IP "strikes" (weights below). Reaching STRIKE_LIMIT inside a
// 15-minute window blocks the address; each repeat block lasts longer (30 min up to 7 days).
// Unmistakable attack probes (/.env, /wp-admin, SQL injection in the URL, scanner tools) block on
// the first try. Blocks live in security_ip_blocks so they survive restarts, and in memory so the
// check on every request costs no database query.
//
// Never blocked: loopback, addresses in IP_ALLOWLIST, and private LAN addresses (a store running on
// its own Wi-Fi must not lock out its own cashiers) unless IP_GUARD_BLOCK_PRIVATE=1.
// IP_GUARD=off turns blocking off entirely (events are still logged).
//
// Separately, each login account gets its own lock after repeated wrong passwords, so an attacker
// spreading guesses over many IP addresses is still slowed down (NIST SP 800-63B section 3.2.2).
import { createHash } from "node:crypto";
import net from "node:net";
import pool from "../database.js";
import { markChanged } from "../utils/changeFeed.js";

const STRIKE_WINDOW_MS = 15 * 60 * 1000;
export const STRIKE_LIMIT = 10;
export const BLOCK_MINUTES = [30, 120, 720, 1440, 10080];
const MAX_TRACKED = 10_000;
const EVENTS_PER_IP_PER_MINUTE = 30;
const EVENT_RETENTION_DAYS = 90;
const ENDED_BLOCK_RETENTION_DAYS = 30;

export const STRIKE_WEIGHTS = {
  login_failed: 1,
  cashier_switch_failed: 1,
  invalid_token: 2,
  rate_limited: 2,
  unknown_route: 1,
  attack_probe: STRIKE_LIMIT,
};

const BLOCK_REASONS = {
  login_failed: "Too many wrong passwords",
  cashier_switch_failed: "Too many wrong cashier passwords",
  invalid_token: "Forged or tampered sign-in tokens",
  rate_limited: "Flooding the server with requests",
  unknown_route: "Scanning for hidden pages",
  attack_probe: "Attack attempt detected",
};

const ACCOUNT_FAILS_PER_LOCK = 5;
export const ACCOUNT_LOCK_MINUTES = [1, 5, 15, 30, 60];

const strikesByIp = new Map();
const blockedUntilByIp = new Map();
const eventBudgetByIp = new Map();
const accountState = new Map();
const seenBadTokens = new Map();
let tablesMissingWarned = false;

// --- addresses ---------------------------------------------------------------------------------

export function normalizeIp(raw) {
  let ip = String(raw || "").trim();
  if (ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  return ip.slice(0, 45);
}

export function clientIp(request) {
  return normalizeIp(request?.ip || request?.socket?.remoteAddress || "");
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce((acc, part) => (acc * 256) + Number(part), 0);
}

function inIpv4Cidr(ip, cidr) {
  const [base, bitsRaw] = cidr.split("/");
  const bits = Number(bitsRaw);
  if (!net.isIPv4(ip) || !net.isIPv4(base) || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const blockSize = 2 ** (32 - bits);
  return Math.floor(ipv4ToInt(ip) / blockSize) === Math.floor(ipv4ToInt(base) / blockSize);
}

function isLoopback(ip) {
  return ip === "::1" || ip.startsWith("127.");
}

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    return ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"].some((cidr) => inIpv4Cidr(ip, cidr));
  }
  const lower = ip.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80");
}

let allowlistSource = null;
let allowlistEntries = [];
function allowlist() {
  const source = String(process.env.IP_ALLOWLIST || "");
  if (source !== allowlistSource) {
    allowlistSource = source;
    allowlistEntries = source.split(",").map((entry) => normalizeIp(entry)).filter(Boolean);
  }
  return allowlistEntries;
}

export function isAllowlisted(ip) {
  return allowlist().some((entry) => (entry.includes("/") ? inIpv4Cidr(ip, entry) : entry === ip));
}

export function guardEnabled() {
  return String(process.env.IP_GUARD || "on").toLowerCase() !== "off";
}

/** Whether this address may ever be blocked. */
export function isBlockable(ip) {
  if (!ip || !net.isIP(ip) || isLoopback(ip) || isAllowlisted(ip)) return false;
  if (isPrivate(ip) && process.env.IP_GUARD_BLOCK_PRIVATE !== "1") return false;
  return true;
}

function trimMap(map) {
  while (map.size > MAX_TRACKED) map.delete(map.keys().next().value);
}

function isMissingTable(error) {
  return error?.code === "ER_NO_SUCH_TABLE" || error?.errno === 1146;
}

function warnOnce(error) {
  if (isMissingTable(error)) {
    if (!tablesMissingWarned) {
      tablesMissingWarned = true;
      console.warn("Security guard tables are missing (migration 060). Blocks work in memory only until it is applied.");
    }
    return;
  }
  console.warn("Security guard database write failed:", error.message);
}

// --- audit trail -------------------------------------------------------------------------------

function withinEventBudget(ip) {
  const minute = Math.floor(Date.now() / 60_000);
  const budget = eventBudgetByIp.get(ip);
  if (!budget || budget.minute !== minute) {
    eventBudgetByIp.set(ip, { minute, count: 1 });
    trimMap(eventBudgetByIp);
    return true;
  }
  budget.count += 1;
  return budget.count <= EVENTS_PER_IP_PER_MINUTE;
}

/** Writes one row to the security log. Never throws; one IP cannot flood the log. */
export async function recordSecurityEvent(request, eventType, { detail = null, userId = null, ip = null } = {}) {
  const address = ip || clientIp(request);
  if (!withinEventBudget(address)) return;
  try {
    await pool.execute(
      `INSERT INTO security_events (ip, event_type, detail, method, path, user_agent, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        address,
        String(eventType).slice(0, 40),
        detail == null ? null : String(detail).slice(0, 255),
        request?.method ? String(request.method).slice(0, 10) : null,
        request?.originalUrl ? String(request.originalUrl).split("?")[0].slice(0, 255) : null,
        request?.get ? String(request.get("user-agent") || "").slice(0, 255) || null : null,
        userId == null ? (request?.authUser?.sub ? Number(request.authUser.sub) : null) : Number(userId),
      ],
    );
  } catch (error) {
    warnOnce(error);
  }
}

// --- strikes and blocks ------------------------------------------------------------------------

/** Remaining block for an address in ms (Infinity for a permanent block), or 0 if not blocked. */
export function activeBlockMs(ip) {
  const until = blockedUntilByIp.get(ip);
  if (!until) return 0;
  const remaining = until - Date.now();
  if (remaining > 0) return remaining;
  blockedUntilByIp.delete(ip);
  return 0;
}

export function currentStrikes(ip) {
  const now = Date.now();
  const list = (strikesByIp.get(ip) || []).filter((strike) => now - strike.at < STRIKE_WINDOW_MS);
  if (list.length) strikesByIp.set(ip, list);
  else strikesByIp.delete(ip);
  return list.reduce((sum, strike) => sum + strike.weight, 0);
}

async function notifyOwnersOfBlock(ip, reason, minutes) {
  const length = minutes == null ? "until you unblock it" : minutes >= 1440 ? `for ${Math.round(minutes / 1440)} day(s)` : minutes >= 60 ? `for ${Math.round(minutes / 60)} hour(s)` : `for ${minutes} minutes`;
  try {
    await pool.execute(
      `INSERT INTO notifications (user_id, event_key, type, title, message)
       SELECT id, ?, 'security', 'Suspicious address blocked', ? FROM users WHERE role = 'admin' AND is_active = TRUE
       ON DUPLICATE KEY UPDATE event_key = VALUES(event_key)`,
      [`security-block-${ip}-${Date.now()}`.slice(0, 120), `${ip} was blocked ${length}: ${reason}. See Settings > Security.`.slice(0, 500)],
    );
    markChanged();
  } catch (error) {
    warnOnce(error);
  }
}

/**
 * Blocks an address. Automatic blocks grow with each offense (BLOCK_MINUTES); a manual block uses
 * the given minutes, or never ends when minutes is null.
 */
export async function blockIp(ip, reason, { manual = false, minutes = undefined, request = null } = {}) {
  const address = normalizeIp(ip);
  blockedUntilByIp.set(address, Date.now() + BLOCK_MINUTES[0] * 60_000);
  trimMap(blockedUntilByIp);
  strikesByIp.delete(address);

  let blockMinutes = manual ? (minutes ?? null) : BLOCK_MINUTES[0];
  try {
    const [[existing]] = await pool.execute("SELECT offense_count FROM security_ip_blocks WHERE ip = ?", [address]);
    if (!manual) {
      const offenses = Number(existing?.offense_count || 0);
      blockMinutes = BLOCK_MINUTES[Math.min(offenses, BLOCK_MINUTES.length - 1)];
    }
    await pool.execute(
      `INSERT INTO security_ip_blocks (ip, reason, blocked_until, offense_count, is_manual)
       VALUES (?, ?, IF(? IS NULL, NULL, DATE_ADD(NOW(), INTERVAL ? MINUTE)), 1, ?)
       ON DUPLICATE KEY UPDATE reason = VALUES(reason), blocked_until = VALUES(blocked_until),
                               offense_count = offense_count + 1, is_manual = VALUES(is_manual)`,
      [address, String(reason).slice(0, 160), blockMinutes, blockMinutes, manual ? 1 : 0],
    );
  } catch (error) {
    warnOnce(error);
  }
  blockedUntilByIp.set(address, blockMinutes == null ? Infinity : Date.now() + blockMinutes * 60_000);
  await recordSecurityEvent(request, "ip_blocked", {
    ip: request ? null : address,
    detail: `${address}: ${reason} (${blockMinutes == null ? "permanent" : `${blockMinutes} min`}${manual ? ", manual" : ""})`,
  });
  if (!manual) await notifyOwnersOfBlock(address, reason, blockMinutes);
  return { ip: address, minutes: blockMinutes };
}

export async function unblockIp(ip, request = null) {
  const address = normalizeIp(ip);
  blockedUntilByIp.delete(address);
  strikesByIp.delete(address);
  let removed = 0;
  try {
    const [result] = await pool.execute("DELETE FROM security_ip_blocks WHERE ip = ?", [address]);
    removed = result.affectedRows;
  } catch (error) {
    warnOnce(error);
  }
  await recordSecurityEvent(request, "ip_unblocked", { detail: address });
  return removed > 0;
}

/**
 * Adds strikes for a suspicious action and blocks the address once it reaches STRIKE_LIMIT.
 * Returns true when this strike caused a block.
 */
export async function addStrike(request, kind, detail = null) {
  const ip = clientIp(request);
  // Counted and decided synchronously, so the very next request from this address already sees
  // the block; the database writes follow.
  let reachedLimit = false;
  if (guardEnabled() && isBlockable(ip) && !activeBlockMs(ip)) {
    const list = strikesByIp.get(ip) || [];
    list.push({ at: Date.now(), weight: STRIKE_WEIGHTS[kind] ?? 1 });
    strikesByIp.set(ip, list);
    trimMap(strikesByIp);
    reachedLimit = currentStrikes(ip) >= STRIKE_LIMIT;
  }
  const eventWrite = recordSecurityEvent(request, kind, { detail });
  if (!reachedLimit) {
    await eventWrite;
    return false;
  }
  const blocking = blockIp(ip, BLOCK_REASONS[kind] || "Suspicious activity", { request });
  await Promise.all([eventWrite, blocking]);
  return true;
}

/** A sign-in token that failed verification. Each distinct bad token counts once, so one stale
 *  token left in a browser after a secret change cannot get a whole store blocked. */
export function noteInvalidToken(request, token, error) {
  // Only a token that fails its signature or format check is suspicious; an expired one is normal.
  if (error?.name !== "JsonWebTokenError") return;
  const key = `${clientIp(request)}:${createHash("sha256").update(String(token)).digest("hex").slice(0, 24)}`;
  if (seenBadTokens.has(key)) return;
  seenBadTokens.set(key, Date.now());
  trimMap(seenBadTokens);
  addStrike(request, "invalid_token", String(error?.message || "invalid token").slice(0, 120)).catch(() => {});
}

/** Reloads active blocks from the database (startup and once a minute). */
export async function loadBlocks() {
  try {
    const [rows] = await pool.query(
      `SELECT ip, blocked_until IS NULL AS permanent, TIMESTAMPDIFF(SECOND, NOW(), blocked_until) AS secondsLeft
         FROM security_ip_blocks
        WHERE blocked_until IS NULL OR blocked_until > NOW()`,
    );
    const next = new Map();
    for (const row of rows) {
      next.set(normalizeIp(row.ip), Number(row.permanent) ? Infinity : Date.now() + Number(row.secondsLeft) * 1000);
    }
    blockedUntilByIp.clear();
    for (const [ip, until] of next) blockedUntilByIp.set(ip, until);
    return next.size;
  } catch (error) {
    warnOnce(error);
    return blockedUntilByIp.size;
  }
}

/** Drops security events older than 90 days and ended automatic blocks older than 30 days. */
export async function purgeSecurityData() {
  try {
    await pool.query(`DELETE FROM security_events WHERE created_at < NOW() - INTERVAL ${EVENT_RETENTION_DAYS} DAY LIMIT 5000`);
    await pool.query(
      `DELETE FROM security_ip_blocks
        WHERE is_manual = 0 AND blocked_until IS NOT NULL AND blocked_until < NOW() - INTERVAL ${ENDED_BLOCK_RETENTION_DAYS} DAY`,
    );
  } catch (error) {
    warnOnce(error);
  }
}

// --- per-account sign-in locks -----------------------------------------------------------------

export function accountLockRemainingMs(accountKey) {
  const state = accountState.get(accountKey);
  if (!state?.lockedUntil) return 0;
  const remaining = state.lockedUntil - Date.now();
  return remaining > 0 ? remaining : 0;
}

/** Counts a wrong password for an account. Returns the new lock length in minutes, or 0. */
export function noteAccountFailure(accountKey) {
  const state = accountState.get(accountKey) || { fails: 0, lockouts: 0, lockedUntil: 0 };
  state.fails += 1;
  let lockedMinutes = 0;
  if (state.fails >= ACCOUNT_FAILS_PER_LOCK) {
    lockedMinutes = ACCOUNT_LOCK_MINUTES[Math.min(state.lockouts, ACCOUNT_LOCK_MINUTES.length - 1)];
    state.lockouts += 1;
    state.fails = 0;
    state.lockedUntil = Date.now() + lockedMinutes * 60_000;
  }
  accountState.set(accountKey, state);
  trimMap(accountState);
  return lockedMinutes;
}

export function noteAccountSuccess(accountKey) {
  accountState.delete(accountKey);
}

// --- middleware --------------------------------------------------------------------------------

/** First middleware: refuses blocked addresses before anything else runs. */
export function ipGuard(request, response, next) {
  if (!guardEnabled()) return next();
  const remaining = activeBlockMs(clientIp(request));
  if (!remaining) return next();
  if (Number.isFinite(remaining)) response.set("Retry-After", String(Math.ceil(remaining / 1000)));
  return response.status(403).json({
    message: "Access from your network has been blocked for security reasons. If you are staff, contact the store owner.",
    code: "IP_BLOCKED",
  });
}

const PROBE_PATH = /(?:^|\/)(?:\.env|\.git|\.svn|\.hg|\.aws|\.ssh|\.htaccess|\.htpasswd|\.ds_store|wp-admin|wp-login|wp-content|wp-includes|xmlrpc|phpmyadmin|phpunit|pma|myadmin|adminer|cgi-bin|server-status|actuator|boaform|hnap1|id_rsa|docker-compose|backup\.(?:sql|zip|tar|gz))(?:$|[/?.])|\.(?:php\d?|asp|aspx|jsp|cgi|pl|sql|bak|old|swp)(?:$|[?/])/i;
const PROBE_PAYLOAD = /(?:\.\.[/\\]|\/etc\/passwd|\bunion\b[\s+]+(?:all[\s+]+)?\bselect\b|\binformation_schema\b|\bsleep\s*\(\s*\d|\bbenchmark\s*\(|<\s*script\b|javascript:|'\s*or\s+'?\d+'?\s*=\s*'?\d|\$\{jndi:)/i;
const SCANNER_AGENT = /\b(?:sqlmap|nikto|nmap|masscan|zgrab|nuclei|wpscan|dirbuster|gobuster|feroxbuster|ffuf|acunetix|nessus|openvas|hydra|wfuzz|jaeles|commix|netsparker)\b/i;

export function describeAttackProbe(request) {
  const raw = String(request.originalUrl || request.url || "");
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const path = decoded.split("?")[0];
  if (PROBE_PATH.test(path)) return `probed ${path.slice(0, 120)}`;
  if (PROBE_PAYLOAD.test(decoded) || PROBE_PAYLOAD.test(raw)) return `attack payload in URL ${raw.slice(0, 120)}`;
  const agent = String(request.get?.("user-agent") || "");
  if (SCANNER_AGENT.test(agent)) return `attack tool ${agent.slice(0, 80)}`;
  return null;
}

/** Answers attack probes with a plain 404 and blocks the sender. */
export function attackProbeGuard(request, response, next) {
  const probe = describeAttackProbe(request);
  if (!probe) return next();
  addStrike(request, "attack_probe", probe).catch(() => {});
  return response.status(404).json({ message: "Not found." });
}

/** express-rate-limit handler: a refused request is also a strike. */
export function rateLimitHandler(request, response, _next, options) {
  addStrike(request, "rate_limited", `${request.method} ${String(request.originalUrl || "").split("?")[0].slice(0, 120)}`).catch(() => {});
  response.status(options.statusCode).json({ message: "Too many requests. Please wait a few minutes and try again." });
}

/** Test hook: forget every strike, block and account lock held in memory. */
export function resetSecurityGuardMemory() {
  strikesByIp.clear();
  blockedUntilByIp.clear();
  eventBudgetByIp.clear();
  accountState.clear();
  seenBadTokens.clear();
}
