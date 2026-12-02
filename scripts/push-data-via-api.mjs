// TEMPORARY companion of api/src/routes/dataImport.js: sends the local database to a hosted Amaya API,
// table by table, then compares row counts.
// Env: IMPORT_API (https://.../api), IMPORT_TOKEN, OWNER_USER, OWNER_PASSWORD.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "api", "package.json"));
const mysql = require("mysql2/promise");
require("dotenv").config({ path: path.join(root, "api", ".env") });

const API = String(process.env.IMPORT_API || "").replace(/\/$/, "");
const TOKEN = process.env.IMPORT_TOKEN || "";
const OWNER_USER = process.env.OWNER_USER || "";
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "";
const SKIP = new Set(["schema_migrations", "security_events", "security_ip_blocks"]);
const CHUNK_BYTES = 2_500_000;
const CHUNK_ROWS = 400;

if (!API || TOKEN.length < 32 || !OWNER_USER || !OWNER_PASSWORD) {
  console.error("Set IMPORT_API, IMPORT_TOKEN (32+ characters), OWNER_USER and OWNER_PASSWORD.");
  process.exit(1);
}

async function call(method, route, { body, token } = {}) {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-import-token": TOKEN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${route} -> ${response.status} ${data.message || ""}`);
  return data;
}

async function login() {
  const data = await call("POST", "/auth/login", { body: { username: OWNER_USER, password: OWNER_PASSWORD } });
  return data.token;
}

function encode(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return { __base64: value.toString("base64") };
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

const source = await mysql.createConnection({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.SOURCE_DB_NAME || process.env.DB_NAME || "amaya",
  dateStrings: true,
  supportBigNumbers: true,
  bigNumberStrings: true,
});
await source.query("SET time_zone = '+00:00'");

const [tableRows] = await source.query(
  "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
);
// users goes last: replacing it ends the session this script is signed in with.
const names = tableRows.map((row) => row.name).filter((name) => !SKIP.has(name));
const tables = [...names.filter((name) => name !== "users"), ...names.filter((name) => name === "users")];

let token = await login();
const expected = {};
for (const table of tables) {
  const [columnRows] = await source.query(
    "SELECT COLUMN_NAME AS name, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
    [table],
  );
  const columns = columnRows.filter((column) => !/(virtual|stored) generated/i.test(column.extra || "")).map((column) => column.name);
  const [rows] = await source.query(`SELECT ${columns.map((name) => `\`${name}\``).join(", ")} FROM \`${table}\``);
  expected[table] = rows.length;

  let batch = [];
  let bytes = 0;
  let first = true;
  const flush = async () => {
    await call("POST", "/system/data-import/table", { token, body: { table, columns, rows: batch, first } });
    first = false;
    batch = [];
    bytes = 0;
  };
  if (!rows.length) {
    await call("POST", "/system/data-import/table", { token, body: { table, columns, rows: [], first: true } });
  }
  for (const row of rows) {
    const values = columns.map((name) => encode(row[name]));
    batch.push(values);
    bytes += JSON.stringify(values).length;
    if (bytes >= CHUNK_BYTES || batch.length >= CHUNK_ROWS) await flush();
  }
  if (batch.length) await flush();
  console.log(`${table.padEnd(34)} ${String(rows.length).padStart(6)} rows`);
}

token = await login();
const { counts } = await call("GET", "/system/data-import/counts", { token });
let mismatches = 0;
for (const table of tables) {
  if (counts[table] !== expected[table]) {
    mismatches += 1;
    console.log(`MISMATCH ${table}: local ${expected[table]}, hosted ${counts[table]}`);
  }
}
console.log(mismatches ? `${mismatches} table(s) do not match.` : `All ${tables.length} tables match the local copy.`);
await source.end();
process.exitCode = mismatches ? 1 : 0;
