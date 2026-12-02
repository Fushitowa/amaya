// Copies the whole local Amaya database (menu, ingredients, product and ingredient images, orders,
// ledger, accounts) to another MySQL database, replacing what is there. Built for the Railway MySQL.
//
// Usage (PowerShell, from the AMAYA folder):
//   node scripts/push-data-to-railway.mjs
//
// It asks for the target host, port, user, password and database name. The password is typed
// hidden and is never written anywhere. Before it changes anything it saves a JSON backup of the
// target to database/backups/ (git-ignored) and asks you to type REPLACE.
//
// Left out on purpose: schema_migrations (the target keeps its own), security_events and
// security_ip_blocks (local test traffic, not business data).
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const require = createRequire(path.join(root, "api", "package.json"));
const mysql = require("mysql2/promise");
const dotenv = require("dotenv");
dotenv.config({ path: path.join(root, "api", ".env") });

const SKIP_TABLES = new Set(["schema_migrations", "security_events", "security_ip_blocks"]);
const MAX_CHUNK_BYTES = 1_000_000;
const CHUNK_ROWS = 500;
const nonInteractive = process.argv.includes("--yes");

function ask(question, { hidden = false, fallback = "" } = {}) {
  const fromEnv = process.env[`TARGET_${question.key}`];
  if (fromEnv !== undefined) return Promise.resolve(fromEnv);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => { if (text.includes(question.label)) rl.output.write(text); };
    }
    rl.question(`${question.label}${fallback ? ` [${fallback}]` : ""}: `, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim() || fallback);
    });
  });
}

async function connect(config) {
  const connection = await mysql.createConnection({
    ...config,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
  });
  await connection.query("SET time_zone = '+00:00'");
  return connection;
}

async function listTables(connection) {
  const [rows] = await connection.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
  );
  return rows.map((row) => row.name);
}

async function listColumns(connection, table) {
  const [rows] = await connection.query(
    "SELECT COLUMN_NAME AS name, DATA_TYPE AS type, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
    [table],
  );
  return rows.filter((column) => !/(virtual|stored) generated/i.test(column.extra || ""));
}

async function count(connection, table) {
  const [[row]] = await connection.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
  return Number(row.n);
}

function prepareValue(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

function sizeOf(row) {
  let size = 16;
  for (const value of row) size += value === null ? 4 : Buffer.isBuffer(value) ? value.length * 2 : String(value).length + 4;
  return size;
}

async function snapshot(connection, tables) {
  const dump = {};
  for (const table of tables) {
    const [rows] = await connection.query(`SELECT * FROM \`${table}\``);
    dump[table] = rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Buffer.isBuffer(value) ? { __base64: value.toString("base64") } : value])));
  }
  return dump;
}

async function main() {
  const source = await connect({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.SOURCE_DB_NAME || process.env.DB_NAME || "amaya",
  });

  console.log("Target database (nothing is typed to the screen for the password).");
  const host = await ask({ key: "HOST", label: "Host" });
  const port = Number(await ask({ key: "PORT", label: "Port" }, { fallback: "3306" }));
  const user = await ask({ key: "USER", label: "User" }, { fallback: "root" });
  const password = await ask({ key: "PASSWORD", label: "Password" }, { hidden: true });
  const database = await ask({ key: "DATABASE", label: "Database name" }, { fallback: "railway" });
  const target = await connect({ host, port, user, password, database });

  const sourceTables = await listTables(source);
  const targetTables = new Set(await listTables(target));
  const tables = sourceTables.filter((table) => targetTables.has(table) && !SKIP_TABLES.has(table));
  const missing = sourceTables.filter((table) => !targetTables.has(table) && !SKIP_TABLES.has(table));
  if (missing.length) {
    throw new Error(`The target is missing tables: ${missing.join(", ")}. Run the migrations on it first (deploy the API).`);
  }

  const { MIGRATIONS } = await import(pathToFileURL(path.join(root, "api", "src", "migrationList.js")).href);
  const [appliedRows] = await target.query("SELECT version FROM schema_migrations");
  const applied = new Set(appliedRows.map((row) => row.version));
  const notApplied = MIGRATIONS.filter((version) => !applied.has(version));
  if (notApplied.length) {
    throw new Error(`The target database is behind this code (missing: ${notApplied.join(", ")}). Deploy the API first so the target is up to date.`);
  }

  const [triggers] = await target.query("SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()");
  console.log(`\nTarget ${host}:${port}/${database}`);
  console.log("Table".padEnd(34), "local".padStart(8), "target now".padStart(12));
  const plan = [];
  for (const table of tables) {
    const local = await count(source, table);
    const remote = await count(target, table);
    plan.push({ table, local, remote });
    if (local || remote) console.log(table.padEnd(34), String(local).padStart(8), String(remote).padStart(12));
  }
  if (triggers.length) console.log(`\nNote: the target has ${triggers.length} trigger(s): ${triggers.map((t) => t.name).join(", ")}`);

  if (!nonInteractive) {
    const answer = await ask({ key: "CONFIRM", label: "\nThis REPLACES the target's data with the local copy. Type REPLACE to continue" });
    if (answer !== "REPLACE") {
      console.log("Cancelled. Nothing was changed.");
      await source.end();
      await target.end();
      return;
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(root, "database", "backups");
  await mkdir(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `railway-before-import-${stamp}.json`);
  await writeFile(backupFile, JSON.stringify(await snapshot(target, tables)));
  console.log(`\nBackup of the target saved: ${backupFile}`);

  const [[packet]] = await target.query("SELECT @@max_allowed_packet AS bytes");
  const [[sourcePacket]] = await source.query("SELECT @@max_allowed_packet AS bytes");
  const chunkBytes = Math.max(100_000, Math.min(MAX_CHUNK_BYTES, Number(packet.bytes) * 0.3, Number(sourcePacket.bytes) * 0.3));

  await target.query("SET FOREIGN_KEY_CHECKS = 0");
  await target.query("SET UNIQUE_CHECKS = 0");
  await target.query("SET sql_mode = CONCAT(@@sql_mode, ',NO_AUTO_VALUE_ON_ZERO')");
  await target.beginTransaction();
  try {
    for (const table of [...tables].reverse()) await target.query(`DELETE FROM \`${table}\``);
    for (const table of tables) {
      const sourceColumns = await listColumns(source, table);
      const targetColumnNames = new Set((await listColumns(target, table)).map((column) => column.name));
      const columns = sourceColumns.filter((column) => targetColumnNames.has(column.name)).map((column) => column.name);
      if (!columns.length) continue;
      const list = columns.map((name) => `\`${name}\``).join(", ");
      const [rows] = await source.query(`SELECT ${list} FROM \`${table}\``);
      let batch = [];
      let bytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        await target.query(`INSERT INTO \`${table}\` (${list}) VALUES ?`, [batch]);
        batch = [];
        bytes = 0;
      };
      for (const row of rows) {
        const values = columns.map((name) => prepareValue(row[name]));
        batch.push(values);
        bytes += sizeOf(values);
        if (bytes >= chunkBytes || batch.length >= CHUNK_ROWS) await flush();
      }
      await flush();
    }
    await target.commit();
  } catch (error) {
    await target.rollback().catch(() => {});
    console.error("\nThe copy failed and was rolled back. The target is unchanged.");
    throw error;
  } finally {
    await target.query("SET FOREIGN_KEY_CHECKS = 1");
    await target.query("SET UNIQUE_CHECKS = 1");
  }

  let mismatches = 0;
  console.log("\nCheck after the copy:");
  for (const { table, local } of plan) {
    const after = await count(target, table);
    if (after !== local) {
      mismatches += 1;
      console.log(`  MISMATCH ${table}: local ${local}, target ${after}`);
    }
  }
  console.log(mismatches ? `${mismatches} table(s) do not match.` : `All ${plan.length} tables match the local copy.`);
  await source.end();
  await target.end();
  process.exitCode = mismatches ? 1 : 0;
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
