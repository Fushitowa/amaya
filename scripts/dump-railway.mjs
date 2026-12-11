// Dumps the Railway MySQL database to backups/amaya-railway-<timestamp>.sql (read-only on Railway).
//
// Usage (PowerShell, from the AMAYA folder):
//   node scripts/dump-railway.mjs
//
// Asks for host, port, user, database and password. The password is typed hidden and never saved.
// Output format matches the earlier "Node dump" files (DROP/CREATE + chunked INSERTs).
import { createRequire } from "node:module";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "api", "package.json"));
const mysql = require("mysql2/promise");

function ask(label, { hidden = false, fallback = "" } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (t) => { if (t.includes(label)) rl.output.write(t); };
    rl.question(`${label}${fallback ? ` [${fallback}]` : ""}: `, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a.trim() || fallback);
    });
  });
}

const host = await ask("Host", { fallback: "tramway.proxy.rlwy.net" });
const port = Number(await ask("Port", { fallback: "32235" }));
const user = await ask("User", { fallback: "root" });
const database = await ask("Database", { fallback: "amaya" });
const password = await ask("Password (hidden)", { hidden: true });

const conn = await mysql.createConnection({
  host, port, user, password, database,
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
  connectTimeout: 20000,
});
await conn.query("SET time_zone = '+00:00'");
await conn.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");

const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 13);
const dir = path.join(root, "backups");
await mkdir(dir, { recursive: true });
const file = path.join(dir, `amaya-railway-${stamp}.sql`);
const out = createWriteStream(file, { encoding: "utf8" });
const write = (s) => new Promise((r) => (out.write(s) ? r() : out.once("drain", r)));

await write(`-- Amaya Railway backup (Node dump)\n-- Taken ${new Date().toISOString()}\n-- Source: ${database}\n`);
await write(`-- Restore: mysql -u root -p amaya < this-file.sql\n`);
await write(`SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\nSET UNIQUE_CHECKS=0;\nSET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';\n\n`);

const [tableRows] = await conn.query("SHOW FULL TABLES");
const tables = tableRows.map((r) => ({ name: Object.values(r)[0], type: Object.values(r)[1] }));
const counts = {};

for (const t of tables.filter((x) => x.type === "BASE TABLE")) {
  const [[create]] = await conn.query(`SHOW CREATE TABLE \`${t.name}\``);
  await write(`DROP TABLE IF EXISTS \`${t.name}\`;\n${create["Create Table"]};\n\n`);
  const [rows, fields] = await conn.query(`SELECT * FROM \`${t.name}\``);
  counts[t.name] = rows.length;
  const cols = fields.map((f) => `\`${f.name}\``).join(", ");
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200).map((r) => `(${fields.map((f) => conn.escape(r[f.name])).join(", ")})`);
    await write(`INSERT INTO \`${t.name}\` (${cols}) VALUES\n${chunk.join(",\n")};\n`);
  }
  await write("\n");
}
for (const v of tables.filter((x) => x.type === "VIEW")) {
  const [[create]] = await conn.query(`SHOW CREATE VIEW \`${v.name}\``);
  await write(`DROP VIEW IF EXISTS \`${v.name}\`;\n${create["Create View"].replace(/DEFINER=`[^`]*`@`[^`]*` /, "")};\n\n`);
}
await write(`SET FOREIGN_KEY_CHECKS=1;\nSET UNIQUE_CHECKS=1;\n-- Dump completed ${new Date().toISOString()}\n`);
await new Promise((r) => out.end(r));
await conn.query("ROLLBACK");
await conn.end();

const total = Object.values(counts).reduce((a, b) => a + b, 0);
console.log(`\nDone: ${Object.keys(counts).length} tables, ${total} rows`);
console.log(`Saved: ${file}`);
