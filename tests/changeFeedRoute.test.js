import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { createCleanupTracker, startTestServer } from "./helpers/testServer.js";

// GET /api/changes through the real routers: auth, payload, and the counter moving after a real
// write but not after reads.
describe("Change feed route (GET /api/changes)", () => {
  let server;
  const tracker = createCleanupTracker();

  before(async () => {
    server = await startTestServer();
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

  async function versionAfterSettling(token, previous) {
    // The counter moves on the response's 'finish' event; poll briefly instead of racing it.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const res = await server.requestJson("/api/changes", { token });
      if (previous === undefined || res.data.version !== previous) return res.data;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return (await server.requestJson("/api/changes", { token })).data;
  }

  it("needs a signed-in user", async () => {
    const res = await server.requestJson("/api/changes");
    assert.equal(res.status, 401);
  });

  it("returns { bootId, version } uncached, unchanged by reads and moved by a write", async () => {
    const staff = await tracker.createUser({ role: "staff" });
    const first = await server.requestJson("/api/changes", { token: staff.token });
    assert.equal(first.status, 200);
    assert.equal(typeof first.data.bootId, "string");
    assert.ok(Number.isInteger(first.data.version) && first.data.version >= 0);
    assert.match(first.headers.get("cache-control") || "", /no-store/);

    const read = await server.requestJson("/api/orders?limit=5", { token: staff.token });
    assert.equal(read.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const afterRead = await server.requestJson("/api/changes", { token: staff.token });
    assert.equal(afterRead.data.version, first.data.version, "a read must not move the counter");

    const write = await server.requestJson("/api/notifications/read-all", { method: "PATCH", token: staff.token, body: {} });
    assert.ok(write.status < 400, `write failed with ${write.status}`);
    const afterWrite = await versionAfterSettling(staff.token, first.data.version);
    assert.ok(afterWrite.version > first.data.version, "a write must move the counter");
    assert.equal(afterWrite.bootId, first.data.bootId);
  });
});
