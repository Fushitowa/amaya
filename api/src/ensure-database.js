import "dotenv/config";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

/**
 * Creates the (empty) application database when it does not exist yet.
 * A fresh clone has none: data dumps are gitignored, and the schema + seed data are built by
 * database/migrations. Safe to run repeatedly. Returns true when the database exists afterwards.
 */
export async function ensureDatabase() {
  const dbName = process.env.DB_NAME || "amaya";
  if (!/^[A-Za-z0-9_]+$/.test(dbName)) return false;
  try {
    const admin = await mysql.createConnection({
      host: process.env.DB_HOST || "127.0.0.1",
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || "root",
      password: process.env.DB_PASSWORD || "",
    });
    try {
      await admin.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
    } finally {
      await admin.end();
    }
    return true;
  } catch (error) {
    // Limited DB users may not be allowed to create databases; callers report any real problem.
    console.warn(`Could not auto-create database '${dbName}': ${error.message}`);
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ok = await ensureDatabase();
  process.exit(ok ? 0 : 1);
}
