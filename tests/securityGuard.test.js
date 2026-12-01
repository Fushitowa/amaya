import "./helpers/loadEnv.js";
import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import pool from "../api/src/database.js";
import {
  accountLockRemainingMs,
  activeBlockMs,
  addStrike,
  attackProbeGuard,
  blockIp,
  describeAttackProbe,
  ipGuard,
  isBlockable,
  noteAccountFailure,
  noteAccountSuccess,
  noteInvalidToken,
  resetSecurityGuardMemory,
  STRIKE_LIMIT,
  unblockIp,
} from "../api/src/services/securityGuard.js";

// Documentation addresses (RFC 5737): public-looking, never real.
const ATTACKER = "203.0.113.41";

function fakeRequest(ip, url = "/api/menu", userAgent = "Mozilla/5.0") {
  return {
    ip,
    method: "GET",
    originalUrl: url,
    url,
    socket: {},
    get: (name) => (String(name).toLowerCase() === "user-agent" ? userAgent : undefined),
  };
}

function fakeResponse() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(name, value) { this.headers[name] = value; return this; },
  };
}

function jwtError() {
  return Object.assign(new Error("invalid signature"), { name: "JsonWebTokenError" });
}

afterEach(() => {
  resetSecurityGuardMemory();
  delete process.env.IP_ALLOWLIST;
});

after(async () => {
  await pool.query("DELETE FROM security_events WHERE ip LIKE '203.0.113.%'").catch(() => {});
  await pool.query("DELETE FROM security_ip_blocks WHERE ip LIKE '203.0.113.%'").catch(() => {});
  await pool.end();
});

describe("security guard", () => {
  it("recognises attack probes without flagging normal portal traffic", () => {
    for (const url of [
      "/.env",
      "/api/../../etc/passwd",
      "/wp-admin/install.php",
      "/phpmyadmin/index.php",
      "/.git/config",
      "/api/menu?search=' or 1=1 --",
      "/api/orders?id=1 UNION SELECT password FROM users",
      "/api/menu?q=%3Cscript%3Ealert(1)%3C/script%3E",
    ]) {
      assert.ok(describeAttackProbe(fakeRequest(ATTACKER, url)), `${url} should be an attack probe`);
    }
    assert.ok(describeAttackProbe(fakeRequest(ATTACKER, "/api/menu", "sqlmap/1.8")), "sqlmap user agent");

    for (const url of [
      "/api/menu?media=url",
      "/api/reports/export.csv?type=sales",
      "/api/inventory?search=select%20coffee",
      "/api/orders/AM-20261201-0001/items/3/revert",
      "/.well-known/security.txt",
      "/api/health",
    ]) {
      assert.equal(describeAttackProbe(fakeRequest(ATTACKER, url)), null, `${url} is normal traffic`);
    }
  });

  it("never blocks loopback, private LAN or allowlisted addresses", () => {
    assert.equal(isBlockable("127.0.0.1"), false);
    assert.equal(isBlockable("::1"), false);
    assert.equal(isBlockable("192.168.1.20"), false);
    assert.equal(isBlockable("10.0.0.5"), false);
    assert.equal(isBlockable(ATTACKER), true);
    process.env.IP_ALLOWLIST = "198.51.100.0/24, 203.0.113.41";
    assert.equal(isBlockable(ATTACKER), false);
    assert.equal(isBlockable("198.51.100.77"), false);
    assert.equal(isBlockable("198.51.101.1"), true);
  });

  it("blocks an attack probe on the first try and refuses that address afterwards", async () => {
    const probeResponse = fakeResponse();
    let passed = false;
    attackProbeGuard(fakeRequest(ATTACKER, "/.env"), probeResponse, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(probeResponse.statusCode, 404);

    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(activeBlockMs(ATTACKER) > 0, "the prober is blocked");

    const nextResponse = fakeResponse();
    ipGuard(fakeRequest(ATTACKER, "/api/menu"), nextResponse, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(nextResponse.statusCode, 403);
    assert.equal(nextResponse.body.code, "IP_BLOCKED");
    assert.ok(Number(nextResponse.headers["Retry-After"]) > 0);

    const lanResponse = fakeResponse();
    attackProbeGuard(fakeRequest("192.168.1.20", "/.env"), lanResponse, () => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(activeBlockMs("192.168.1.20"), 0, "a store device is never blocked");
  });

  it("blocks after repeated wrong passwords and lets the owner unblock", async () => {
    for (let attempt = 1; attempt < STRIKE_LIMIT; attempt += 1) {
      assert.equal(await addStrike(fakeRequest(ATTACKER, "/api/auth/login"), "login_failed"), false);
    }
    assert.equal(await addStrike(fakeRequest(ATTACKER, "/api/auth/login"), "login_failed"), true);
    assert.ok(activeBlockMs(ATTACKER) > 0);

    assert.equal(await unblockIp(ATTACKER), true);
    assert.equal(activeBlockMs(ATTACKER), 0);
    const response = fakeResponse();
    let passed = false;
    ipGuard(fakeRequest(ATTACKER), response, () => { passed = true; });
    assert.equal(passed, true);
  });

  it("makes every repeat block longer", async () => {
    const first = await blockIp(ATTACKER, "test offense");
    const second = await blockIp(ATTACKER, "test offense");
    assert.equal(first.minutes, 30);
    assert.equal(second.minutes, 120);
    const permanent = await blockIp(ATTACKER, "owner decision", { manual: true, minutes: null });
    assert.equal(permanent.minutes, null);
    assert.equal(activeBlockMs(ATTACKER), Infinity);
    await unblockIp(ATTACKER);
  });

  it("counts each forged token once, so one stale token cannot block a store", async () => {
    for (let i = 0; i < 20; i += 1) noteInvalidToken(fakeRequest(ATTACKER), "same.stale.token", jwtError());
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(activeBlockMs(ATTACKER), 0);

    for (let i = 0; i < 5; i += 1) noteInvalidToken(fakeRequest(ATTACKER), `forged.token.${i}`, jwtError());
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(activeBlockMs(ATTACKER) > 0, "five different forged tokens block the sender");

    resetSecurityGuardMemory();
    noteInvalidToken(fakeRequest(ATTACKER), "expired.token", Object.assign(new Error("jwt expired"), { name: "TokenExpiredError" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(activeBlockMs(ATTACKER), 0, "an expired token is normal");
  });

  it("locks an account after 5 wrong passwords, longer each time, until a correct sign-in", () => {
    for (let i = 0; i < 4; i += 1) assert.equal(noteAccountFailure("admin"), 0);
    assert.equal(noteAccountFailure("admin"), 1);
    assert.ok(accountLockRemainingMs("admin") > 0);
    for (let i = 0; i < 4; i += 1) noteAccountFailure("admin");
    assert.equal(noteAccountFailure("admin"), 5);
    noteAccountSuccess("admin");
    assert.equal(accountLockRemainingMs("admin"), 0);
  });
});
