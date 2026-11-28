// Prints why a migration's foreign key failed. Used only when `npm run db:migrate` fails on a hosted DB.
import "dotenv/config";
import mysql from "mysql2/promise";

const c = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});
const [[v]] = await c.query("SELECT VERSION() AS v");
console.log("DEBUG server version:", v.v);
const [[last]] = await c.query("SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1");
console.log("DEBUG last applied migration:", last?.version);
try {
  const [st] = await c.query("SHOW ENGINE INNODB STATUS");
  const text = String(st[0].Status || "");
  const at = text.indexOf("LATEST FOREIGN KEY ERROR");
  console.log("DEBUG fk error:", at >= 0 ? text.slice(at, at + 1400) : "none recorded");
} catch (e) {
  console.log("DEBUG innodb status unavailable:", e.message);
}
const [[fk]] = await c.query("SELECT @@restrict_fk_on_non_standard_key AS r").catch(() => [[{ r: "n/a" }]]);
console.log("DEBUG restrict_fk_on_non_standard_key:", fk.r);
for (const t of ["users", "orders"]) {
  try {
    const [r] = await c.query(`SHOW CREATE TABLE ${t}`);
    console.log(`DEBUG ${t}:`, String(r[0]["Create Table"]).slice(0, 700));
  } catch (e) {
    console.log(`DEBUG ${t} missing:`, e.message);
  }
}
await c.end();
