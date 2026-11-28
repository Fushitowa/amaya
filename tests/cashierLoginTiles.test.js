import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "../api/node_modules/bcryptjs/index.js";
import pool from "../api/src/database.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

// Staff login used to try the password against every active cashier's bcrypt hash (~0.24 s each at
// cost 12). With a cashier tile picked, the server checks exactly one hash.
describe("Cashier tiles and targeted login", () => {
  let server;
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("Tiles");
  let first;
  let second;
  let inactive;
  let admin;
  let compareCalls = 0;
  const realCompare = bcrypt.compare;

  before(async () => {
    server = await startTestServer();
    first = await tracker.createUser({ role: "staff", displayName: `Tile Ana ${tag}`, password: `AnaPass_${tag}` });
    second = await tracker.createUser({ role: "staff", displayName: `Tile Ben ${tag}`, password: `BenPass_${tag}` });
    inactive = await tracker.createUser({ role: "staff", displayName: `Tile Old ${tag}`, password: `OldPass_${tag}`, isActive: false });
    admin = await tracker.createUser({ role: "admin", displayName: `Tile Owner ${tag}` });
    bcrypt.compare = async (...args) => {
      compareCalls += 1;
      return realCompare.apply(bcrypt, args);
    };
  });

  after(async () => {
    bcrypt.compare = realCompare;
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

  async function countCompares(run) {
    compareCalls = 0;
    const result = await run();
    return { result, compares: compareCalls };
  }

  it("lists active cashiers by name only: no usernames, hashes, admins or inactive staff", async () => {
    const res = await server.requestJson("/api/auth/cashier-tiles");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    const mine = res.data.filter((tile) => String(tile.name).includes(tag));
    assert.deepEqual(mine.map((tile) => tile.name).sort(), [first.displayName, second.displayName].sort());
    for (const tile of res.data) assert.deepEqual(Object.keys(tile).sort(), ["id", "name"]);
    assert.ok(!res.data.some((tile) => tile.id === inactive.id || tile.id === admin.id));
  });

  it("signs a picked cashier in with exactly one bcrypt check", async () => {
    const { result, compares } = await countCompares(() => server.requestJson("/api/auth/login", {
      method: "POST",
      body: { username: "staff", password: second.password, cashierId: second.id },
    }));
    assert.equal(result.status, 200);
    assert.equal(result.data.user.id, second.id);
    assert.equal(compares, 1);
  });

  it("refuses a wrong password, or an inactive cashier, after one bcrypt check", async () => {
    const wrong = await countCompares(() => server.requestJson("/api/auth/login", {
      method: "POST",
      body: { username: "staff", password: "not-the-password", cashierId: second.id },
    }));
    assert.equal(wrong.result.status, 401);
    assert.equal(wrong.compares, 1);
    const retired = await countCompares(() => server.requestJson("/api/auth/login", {
      method: "POST",
      body: { username: "staff", password: inactive.password, cashierId: inactive.id },
    }));
    assert.equal(retired.result.status, 401);
    assert.equal(retired.compares, 1);
  });

  it("still accepts the old password-only staff login, which tries cashiers one by one", async () => {
    const { result, compares } = await countCompares(() => server.requestJson("/api/auth/login", {
      method: "POST",
      body: { username: "staff", password: second.password },
    }));
    assert.equal(result.status, 200);
    assert.equal(result.data.user.id, second.id);
    assert.ok(compares >= 2, `expected the loop to try earlier cashiers first, saw ${compares} compare(s)`);
  });

  it("switches cashier with one bcrypt check when the cashier is picked", async () => {
    const { result, compares } = await countCompares(() => server.requestJson("/api/auth/switch-cashier", {
      method: "POST",
      token: second.token,
      body: { password: first.password, cashierId: first.id },
    }));
    assert.equal(result.status, 200);
    assert.equal(result.data.user.id, first.id);
    assert.equal(compares, 1);
  });
});
