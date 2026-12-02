import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

describe("System health route (owner only)", () => {
  let server;
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("Health");
  let admin;
  let cashier;

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin", displayName: `Health Owner ${tag}` });
    cashier = await tracker.createUser({ role: "staff", displayName: `Health Cashier ${tag}`, password: `HealthPass_${tag}` });
  });

  after(async () => {
    try {
      await tracker.cleanup();
    } finally {
      try {
        if (server) await server.close();
      } finally {
        await pool.end();
      }
    }
  });

  it("refuses a sign-out visitor and a cashier", async () => {
    const anonymous = await server.requestJson("/api/system/health");
    assert.equal(anonymous.status, 401);
    const asCashier = await server.requestJson("/api/system/health", { token: cashier.token });
    assert.equal(asCashier.status, 403);
  });

  it("gives the owner a score, the checks behind it, and no secret values", async () => {
    const res = await server.requestJson("/api/system/health", { token: admin.token });
    assert.equal(res.status, 200, res.text);
    assert.ok(["healthy", "degraded", "down"].includes(res.data.overall));
    assert.ok(res.data.score >= 0 && res.data.score <= 100);
    const keys = res.data.checks.map((item) => item.key);
    for (const key of ["database", "migrations", "cashiers", "gcash", "memory"]) {
      assert.ok(keys.includes(key), `missing check ${key}`);
    }
    assert.equal(res.data.checks.find((item) => item.key === "database").status !== "fail", true);
    const body = JSON.stringify(res.data);
    for (const name of ["PAYMONGO_SECRET_KEY", "JWT_SECRET", "DB_PASSWORD"]) {
      const value = process.env[name];
      if (value) assert.ok(!body.includes(value), `${name} value must never be returned`);
    }
  });
});
