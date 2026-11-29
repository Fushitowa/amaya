import "./helpers/loadEnv.js";
import { it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const require = createRequire(new URL("../api/package.json", import.meta.url));
const mysql = require("mysql2/promise");

it("migration 039 resets only migration 038 backfills and preserves explicit confirmations", async () => {
  const database = `amaya_owner_confirmation_migration_test_${process.pid}`;
  const config = {
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
  };
  const admin = await mysql.createConnection(config);
  let connection;

  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    connection = await mysql.createConnection({ ...config, database, multipleStatements: true });
    await connection.query(`
      CREATE TABLE orders (
        id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
        payment_status VARCHAR(20) NOT NULL,
        order_status VARCHAR(20) NOT NULL,
        paid_at DATETIME NULL,
        created_at DATETIME NOT NULL,
        paid_by BIGINT UNSIGNED NULL,
        created_by BIGINT UNSIGNED NULL,
        owner_confirmed_at DATETIME NULL,
        owner_confirmed_by BIGINT UNSIGNED NULL,
        owner_confirmation_note VARCHAR(255) NULL
      ) ENGINE=InnoDB
    `);
    await connection.query(`
      INSERT INTO orders VALUES
        (1, 'Paid', 'Completed', '2026-01-02 09:00:00', '2026-01-02 08:00:00', 4, 3,
         '2026-01-02 09:00:00', 4, NULL),
        (2, 'Paid', 'Completed', NULL, '2026-01-02 08:00:00', NULL, 3,
         '2026-01-02 08:00:00', 3, NULL),
        (3, 'Paid', 'Completed', '2026-01-02 09:00:00', '2026-01-02 08:00:00', 4, 3,
         '2026-01-02 10:00:00', 9, NULL),
        (4, 'Paid', 'Completed', '2026-01-02 09:00:00', '2026-01-02 08:00:00', 4, 3,
         '2026-01-02 09:00:00', 4, 'Owner approved'),
        (5, 'Pending', 'Completed', '2026-01-02 09:00:00', '2026-01-02 08:00:00', 4, 3,
         '2026-01-02 09:00:00', 4, NULL),
        (6, 'Paid', 'Cancelled', '2026-01-02 09:00:00', '2026-01-02 08:00:00', 4, 3,
         '2026-01-02 09:00:00', 4, NULL)
    `);

    const migration = await readFile(
      new URL("../database/migrations/039_reset_orders_owner_confirmation_for_live_gate.sql", import.meta.url),
      "utf8",
    );
    await connection.query(migration);

    const [rows] = await connection.execute(
      "SELECT id, owner_confirmed_at, owner_confirmed_by FROM orders ORDER BY id",
    );
    assert.equal(rows[0].owner_confirmed_at, null, "paid time / cashier backfill should be reset");
    assert.equal(rows[0].owner_confirmed_by, null);
    assert.equal(rows[1].owner_confirmed_at, null, "created time / cashier fallback backfill should be reset");
    assert.equal(rows[1].owner_confirmed_by, null);
    assert.notEqual(rows[2].owner_confirmed_at, null, "explicit confirmation without a note must be preserved");
    assert.equal(Number(rows[2].owner_confirmed_by), 9);
    assert.notEqual(rows[3].owner_confirmed_at, null, "confirmation with a note must be preserved");
    assert.notEqual(rows[4].owner_confirmed_at, null, "unpaid orders must be untouched");
    assert.notEqual(rows[5].owner_confirmed_at, null, "cancelled orders must be untouched");
  } finally {
    if (connection) await connection.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  }
});
