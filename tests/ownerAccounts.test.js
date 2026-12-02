import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import bcrypt from "../api/node_modules/bcryptjs/index.js";
import pool from "../api/src/database.js";
import { MIGRATIONS } from "../api/src/migrationList.js";
import { OWNER_ACCOUNTS, isAllowedAccount } from "../api/src/utils/ownerAccounts.js";
import { isOwnerName } from "../src/utils/ownerName.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

// The real owner passwords are long random ones that nobody checks in. The test database gets a
// known password for the length of this file and the real hashes go back afterwards.
const TEST_PASSWORD = "Owner-Test-Password-1";

describe("Owner accounts: dex, markie and amaya are the only admins", () => {
  let server;
  let savedHashes = [];
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("Owners");
  let rogue;
  let cashier;

  before(async () => {
    process.env.OWNER_LOCK = "on";
    [savedHashes] = await pool.query("SELECT id, password_hash FROM users WHERE role = 'admin' AND username IN ('dex', 'markie', 'amaya')");
    await pool.query("UPDATE users SET password_hash = ? WHERE role = 'admin' AND username IN ('dex', 'markie', 'amaya')", [await bcrypt.hash(TEST_PASSWORD, 4)]);
    server = await startTestServer();
    rogue = await tracker.createUser({ role: "admin", displayName: `Rogue ${tag}`, username: `rogue_${tag}`.toLowerCase(), password: `RoguePass_${tag}` });
    cashier = await tracker.createUser({ role: "staff", displayName: `Owners Cashier ${tag}`, password: `CashPass_${tag}` });
  });

  after(async () => {
    delete process.env.OWNER_LOCK;
    try {
      for (const row of savedHashes) await pool.query("UPDATE users SET password_hash = ? WHERE id = ?", [row.password_hash, row.id]);
      await tracker.cleanup();
    } finally {
      try {
        if (server) await server.close();
      } finally {
        await pool.end();
      }
    }
  });

  it("lists exactly the three owners and registers the migration that creates them", async () => {
    assert.deepEqual(OWNER_ACCOUNTS.map((account) => account.username), ["dex", "markie", "amaya"]);
    assert.ok(MIGRATIONS.includes("062_owner_accounts.sql"));
    const sql = await readFile(new URL("../database/migrations/062_owner_accounts.sql", import.meta.url), "utf8");
    for (const name of ["dex (admin)", "markie (admin)", "amaya (admin)"]) assert.ok(sql.includes(name));
    assert.match(sql, /NOT IN \('dex', 'markie', 'amaya'\)/);
  });

  it("lets staff through and only owner usernames through as admin", () => {
    assert.equal(isAllowedAccount({ role: "staff", username: "staff" }), true);
    assert.equal(isAllowedAccount({ role: "admin", username: "DEX" }), true);
    assert.equal(isAllowedAccount({ role: "admin", username: "admin" }), false);
    assert.equal(isAllowedAccount({ role: "admin", username: "hacker" }), false);
  });

  it("shows owner names in red by their (admin) suffix", () => {
    assert.equal(isOwnerName("dex (admin)"), true);
    assert.equal(isOwnerName("Amaya (Admin) "), true);
    assert.equal(isOwnerName("Cashier 1"), false);
    assert.equal(isOwnerName("admin things"), false);
  });

  it("no longer accepts the starting password \"admin\"", async () => {
    const res = await server.requestJson("/api/auth/login", { method: "POST", body: { username: "dex", password: "admin" } });
    assert.equal(res.status, 401);
  });

  it("has an active row for each owner and the old shared admin switched off", async () => {
    const [rows] = await pool.query("SELECT username, display_name, is_active FROM users WHERE role = 'admin' AND username IN ('dex', 'markie', 'amaya')");
    assert.deepEqual(rows.map((row) => row.username).sort(), ["amaya", "dex", "markie"]);
    assert.deepEqual(rows.map((row) => row.display_name).sort(), ["amaya (admin)", "dex (admin)", "markie (admin)"]);
    assert.ok(rows.every((row) => Number(row.is_active) === 1));
    const [[legacy]] = await pool.query("SELECT is_active FROM users WHERE role = 'admin' AND username = 'admin' LIMIT 1");
    assert.ok(!legacy || Number(legacy.is_active) === 0);
  });

  it("signs each owner in with their own username and shows their (admin) name", async () => {
    for (const account of OWNER_ACCOUNTS) {
      const res = await server.requestJson("/api/auth/login", { method: "POST", body: { username: account.username, password: TEST_PASSWORD } });
      assert.equal(res.status, 200, `${account.username}: ${res.text}`);
      assert.equal(res.data.user.role, "admin");
      assert.equal(res.data.user.displayName, account.displayName);
      const health = await server.requestJson("/api/system/health", { token: res.data.token });
      assert.equal(health.status, 200);
    }
  });

  it("refuses the old shared admin sign-in and a wrong owner password", async () => {
    const old = await server.requestJson("/api/auth/login", { method: "POST", body: { username: "admin", password: "admin" } });
    assert.equal(old.status, 401);
    const wrong = await server.requestJson("/api/auth/login", { method: "POST", body: { username: "markie", password: "not-it" } });
    assert.equal(wrong.status, 401);
  });

  it("refuses any other admin row, at sign-in and for a token it already holds", async () => {
    const login = await server.requestJson("/api/auth/login", { method: "POST", body: { username: rogue.username, password: rogue.password } });
    assert.equal(login.status, 401);
    const withToken = await server.requestJson("/api/system/health", { token: rogue.token });
    assert.equal(withToken.status, 403);
  });

  it("still lets cashiers sign in and still keeps them out of owner-only routes", async () => {
    const login = await server.requestJson("/api/auth/login", { method: "POST", body: { username: "staff", password: cashier.password, cashierId: cashier.id } });
    assert.equal(login.status, 200);
    const owner = await server.requestJson("/api/system/health", { token: cashier.token });
    assert.equal(owner.status, 403);
  });
});
