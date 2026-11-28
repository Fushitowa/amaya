// Times the report endpoints against a *_test schema (normally the one seeded by
// seed-synthetic-history.mjs), through the real routers.
//
//   node scripts/perf/measure-reports.mjs [--schema amaya_perf_test] [--runs 5]
//        [--save DIR | --compare DIR]
//
// --save writes every response body to DIR; --compare checks every response is deep-equal to
// what was saved, so a query rewrite can be proven to return exactly the same data.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const schema = arg("schema", "amaya_perf_test");
const runs = Math.max(1, Number(arg("runs", 5)));
const saveDir = arg("save", null);
const compareDir = arg("compare", null);
if (!/_test$/.test(schema)) throw new Error(`Refusing schema "${schema}": only *_test schemas.`);
process.env.TEST_DB_NAME = schema; // read by tests/helpers/loadEnv.js, which also refuses non-test schemas

const { startTestServer, createCleanupTracker } = await import(pathToFileURL(path.join(ROOT, "tests/helpers/testServer.js")).href);
const { default: pool } = await import(pathToFileURL(path.join(ROOT, "api/src/database.js")).href);

const ENDPOINTS = [
  "/api/orders/summary",
  ...["today", "7d", "30d", "all"].map((range) => `/api/reports/financial-summary?rangeKey=${range}`),
  ...["today", "7d", "30d", "all"].map((range) => `/api/reports/products?rangeKey=${range}`),
  ...["today", "30d", "all"].map((range) => `/api/reports/staff-performance?rangeKey=${range}`),
  "/api/reports/orders?rangeKey=today",
  "/api/reports/orders?rangeKey=30d",
  "/api/reports/hourly-sales?rangeKey=today",
];
// Fields that legitimately differ between two runs, and the admin account each run creates to sign
// in (the staff report lists every user, so that row would never match a saved run).
const VOLATILE = new Set(["generatedAt", "serverTime", "now", "inspectedBefore"]);
const isMeasuringUser = (v) => v && typeof v === "object" && !Array.isArray(v)
  && Object.values(v).some((field) => typeof field === "string" && field.startsWith("Tala Admin_"));
const stable = (value) => JSON.parse(JSON.stringify(value, (key, v) => {
  if (VOLATILE.has(key)) return undefined;
  return Array.isArray(v) ? v.filter((entry) => !isMeasuringUser(entry)) : v;
}));
const fileFor = (dir, endpoint) => path.join(dir, `${endpoint.replace(/^\/api\//, "").replace(/[^a-z0-9]+/gi, "_")}.json`);

const server = await startTestServer({ unlockNetIncome: true });
const tracker = createCleanupTracker();
try {
  const [[size]] = await pool.query("SELECT COUNT(*) AS orders, (SELECT COUNT(*) FROM order_items) AS lines_total, (SELECT COUNT(*) FROM order_inventory_consumptions) AS consumptions FROM orders");
  console.log(`schema ${schema}: ${size.orders} orders, ${size.lines_total} lines, ${size.consumptions} consumption rows; median of ${runs} run(s)\n`);
  const owner = await tracker.createUser({ role: "admin" });
  if (saveDir) await mkdir(saveDir, { recursive: true });
  console.log("median ms  KB     endpoint");
  let compared = 0;
  for (const endpoint of ENDPOINTS) {
    const first = await server.requestJson(endpoint, { token: owner.token });
    if (first.status !== 200) {
      console.log(`  status ${first.status}  ${endpoint}: ${first.text.slice(0, 120)}`);
      continue;
    }
    const times = [];
    for (let i = 0; i < runs; i += 1) {
      const t0 = performance.now();
      await server.requestJson(endpoint, { token: owner.token });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    console.log(`${times[Math.floor(times.length / 2)].toFixed(1).padStart(9)}  ${(Buffer.byteLength(first.text) / 1024).toFixed(0).padStart(5)}  ${endpoint}`);
    if (saveDir) await writeFile(fileFor(saveDir, endpoint), JSON.stringify(stable(first.data)));
    if (compareDir) {
      const saved = JSON.parse(await readFile(fileFor(compareDir, endpoint), "utf8"));
      assert.deepEqual(stable(first.data), stable(saved), `${endpoint} changed`);
      compared += 1;
    }
  }
  if (compareDir) console.log(`\nall ${compared} responses are deep-equal to ${compareDir}`);
} finally {
  try {
    await tracker.cleanup();
  } finally {
    await server.close();
    await pool.end();
  }
}
