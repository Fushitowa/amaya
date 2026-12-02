// TEMPORARY: lets the owner copy the local database into this one, one table at a time.
// It answers 404 unless the IMPORT_TOKEN variable is set (32+ characters) and the request sends the
// same value in the x-import-token header, on top of a signed-in owner. Remove it once the copy is done.
import crypto from "node:crypto";
import { Router } from "express";
import pool from "../database.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();
const SKIP_TABLES = new Set(["schema_migrations", "security_events", "security_ip_blocks"]);

function tokenMatches(request) {
  const expected = Buffer.from(process.env.IMPORT_TOKEN || "");
  const given = Buffer.from(String(request.get("x-import-token") || ""));
  return expected.length >= 32 && expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

router.use((request, response, next) => {
  if (!tokenMatches(request)) return response.status(404).json({ message: "Route not found." });
  return next();
});
router.use(requireAuth, requireRole("admin"));

async function copyableColumns(connection, table) {
  const [rows] = await connection.query(
    "SELECT COLUMN_NAME AS name, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
    [table],
  );
  return new Set(rows.filter((row) => !/(virtual|stored) generated/i.test(row.extra || "")).map((row) => row.name));
}

router.get("/counts", async (_request, response) => {
  const [tables] = await pool.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'",
  );
  const counts = {};
  for (const { name } of tables) {
    if (SKIP_TABLES.has(name)) continue;
    const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${name}\``);
    counts[name] = Number(row.n);
  }
  response.json({ counts });
});

// Body: { table, columns: [names], rows: [[values]], first: true to empty the table before inserting }.
// A value written as { "__base64": "..." } is stored as bytes.
router.post("/table", async (request, response) => {
  const { table, columns, rows, first } = request.body || {};
  if (typeof table !== "string" || SKIP_TABLES.has(table) || !Array.isArray(columns) || !Array.isArray(rows)) {
    return response.status(400).json({ message: "Send a table, its columns and its rows." });
  }
  const connection = await pool.getConnection();
  try {
    const allowed = await copyableColumns(connection, table);
    if (!allowed.size) return response.status(400).json({ message: `Unknown table ${table}.` });
    if (!columns.every((name) => typeof name === "string" && allowed.has(name))) {
      return response.status(400).json({ message: `A column does not exist in ${table}.` });
    }
    await connection.query("SET time_zone = '+00:00'");
    await connection.query("SET FOREIGN_KEY_CHECKS = 0");
    await connection.query("SET UNIQUE_CHECKS = 0");
    await connection.query("SET sql_mode = CONCAT(@@sql_mode, ',NO_AUTO_VALUE_ON_ZERO')");
    await connection.beginTransaction();
    try {
      if (first) await connection.query(`DELETE FROM \`${table}\``);
      if (rows.length && columns.length) {
        const list = columns.map((name) => `\`${name}\``).join(", ");
        const values = rows.map((row) => row.map((value) => (value && typeof value === "object" && "__base64" in value ? Buffer.from(value.__base64, "base64") : value)));
        // Small inserts: the database refuses a statement bigger than its max_allowed_packet.
        let batch = [];
        let bytes = 0;
        const flush = async () => {
          if (!batch.length) return;
          await connection.query(`INSERT INTO \`${table}\` (${list}) VALUES ?`, [batch]);
          batch = [];
          bytes = 0;
        };
        for (const row of values) {
          const size = row.reduce((sum, value) => sum + (value === null ? 4 : Buffer.isBuffer(value) ? value.length * 2 : String(value).length + 4), 16);
          if (batch.length && bytes + size > 400_000) await flush();
          batch.push(row);
          bytes += size;
        }
        await flush();
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    }
    return response.json({ table, inserted: rows.length });
  } catch (error) {
    console.error(`Data import failed for ${table}:`, error.message);
    return response.status(500).json({ message: `Could not copy ${table}: ${error.message}` });
  } finally {
    try {
      await connection.query("SET FOREIGN_KEY_CHECKS = 1");
      await connection.query("SET UNIQUE_CHECKS = 1");
    } catch {
      // The connection is discarded below if it is broken.
    }
    connection.release();
  }
});

export default router;
