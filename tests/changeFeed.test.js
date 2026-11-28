import "./helpers/loadEnv.js";
import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";

import express from "../api/node_modules/express/index.js";
import { changeSnapshot, markChanged, markChangedOnWrite } from "../api/src/utils/changeFeed.js";
import { createChangeFeed } from "../src/utils/changeFeed.js";

// Change feed without a database: the browser-side watcher (src/utils/changeFeed.js) and the
// API middleware that moves the counter (api/src/utils/changeFeed.js).

const flush = () => new Promise((resolve) => setImmediate(resolve));

function manualFeed(snapshots, { hidden = false } = {}) {
  const changes = [];
  const calls = { fetch: 0, unscheduled: null };
  const queue = [...snapshots];
  const feed = createChangeFeed({
    fetchSnapshot: async () => {
      calls.fetch += 1;
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    onChange: (snapshot) => changes.push(snapshot),
    isHidden: () => hidden,
    schedule: () => "timer-1",
    unschedule: (timer) => { calls.unscheduled = timer; },
  });
  return { feed, changes, calls };
}

describe("Change feed watcher (src/utils/changeFeed.js)", () => {
  it("uses the first snapshot as the baseline and reports only real moves", async () => {
    const { feed, changes } = manualFeed([
      { bootId: "a", version: 3 }, // baseline from the start-up tick
      { bootId: "a", version: 3 }, // unchanged
      { bootId: "a", version: 5 }, // moved
      { bootId: "a", version: 5 }, // unchanged again
    ]);
    await flush();
    assert.equal(changes.length, 0, "the baseline must not trigger a refetch");
    await feed.tick();
    assert.equal(changes.length, 0);
    await feed.tick();
    assert.deepEqual(changes, [{ bootId: "a", version: 5 }]);
    await feed.tick();
    assert.equal(changes.length, 1);
  });

  it("treats an API restart (new bootId) as a change even when the version number matches", async () => {
    const { feed, changes } = manualFeed([{ bootId: "a", version: 7 }, { bootId: "b", version: 7 }]);
    await flush();
    await feed.tick();
    assert.deepEqual(changes, [{ bootId: "b", version: 7 }]);
  });

  it("survives fetch errors and empty answers, keeping the last baseline", async () => {
    const { feed, changes } = manualFeed([{ bootId: "a", version: 1 }, new Error("offline"), null, { bootId: "a", version: 2 }]);
    await flush();
    await feed.tick();
    await feed.tick();
    assert.equal(changes.length, 0);
    await feed.tick();
    assert.deepEqual(changes, [{ bootId: "a", version: 2 }]);
  });

  it("falls back to a timed refresh (at most once per fallbackMs) while the counter cannot be read", async () => {
    let clock = 1_000;
    const changes = [];
    let fail = true;
    const feed = createChangeFeed({
      fetchSnapshot: async () => {
        if (fail) throw new Error("404 /api/changes (older API)");
        return { bootId: "a", version: 1 };
      },
      onChange: (snapshot) => changes.push(snapshot),
      fallbackMs: 15_000,
      now: () => clock,
      schedule: () => null,
      unschedule: () => {},
    });
    await flush();
    assert.deepEqual(changes, [], "no fallback right after start: the contexts just loaded");
    clock += 4_000;
    await feed.tick();
    assert.deepEqual(changes, []);
    clock += 12_000; // 16 s of failures
    await feed.tick();
    assert.deepEqual(changes, [null], "one fallback refresh");
    clock += 4_000;
    await feed.tick();
    assert.deepEqual(changes, [null], "not again until another fallbackMs passes");
    fail = false;
    clock += 4_000;
    await feed.tick(); // recovered: this snapshot becomes the baseline
    clock += 30_000;
    await feed.tick();
    assert.deepEqual(changes, [null], "a healthy, unchanged counter triggers nothing");
  });

  it("does not poll while the tab is hidden", async () => {
    const { feed, calls } = manualFeed([{ bootId: "a", version: 1 }], { hidden: true });
    await flush();
    await feed.tick();
    assert.equal(calls.fetch, 0);
  });

  it("never runs two checks at once", async () => {
    let release;
    let fetches = 0;
    const feed = createChangeFeed({
      fetchSnapshot: () => {
        fetches += 1;
        return new Promise((resolve) => { release = () => resolve({ bootId: "a", version: 1 }); });
      },
      onChange: () => {},
      schedule: () => null,
      unschedule: () => {},
    });
    await feed.tick(); // the start-up tick is still waiting, so this one returns at once
    assert.equal(fetches, 1);
    release();
    await flush();
  });

  it("stop() cancels the timer and ignores an answer that arrives afterwards", async () => {
    let release;
    const changes = [];
    let unscheduled = null;
    const feed = createChangeFeed({
      fetchSnapshot: () => new Promise((resolve) => { release = resolve; }),
      onChange: (snapshot) => changes.push(snapshot),
      schedule: () => "timer-9",
      unschedule: (timer) => { unscheduled = timer; },
    });
    release({ bootId: "a", version: 1 });
    await flush();
    const pending = feed.tick();
    feed.stop();
    release({ bootId: "a", version: 2 });
    await pending;
    assert.equal(unscheduled, "timer-9");
    assert.deepEqual(changes, []);
  });
});

describe("Change counter middleware (api/src/utils/changeFeed.js)", () => {
  it("moves on every finished write, failed ones included, and never on reads", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", markChangedOnWrite);
    app.get("/api/thing", (_request, response) => response.json({ ok: true }));
    app.post("/api/thing", (_request, response) => response.status(201).json({ ok: true }));
    app.patch("/api/thing", (_request, response) => response.json({ ok: true }));
    app.delete("/api/thing", (_request, response) => response.status(204).end());
    app.post("/api/refused", (_request, response) => response.status(409).json({ message: "no" }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const send = (method, path) => fetch(base + path, { method, headers: { "Content-Type": "application/json" }, body: method === "GET" || method === "HEAD" ? undefined : "{}" }).then((r) => r.arrayBuffer());
    // 'finish' fires once the response has been handed to the socket; give it a moment.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
    try {
      const start = changeSnapshot();
      await send("GET", "/thing");
      await send("HEAD", "/thing");
      await settle();
      assert.equal(changeSnapshot().version, start.version, "reads must not move the counter");
      await send("POST", "/thing");
      await settle();
      assert.equal(changeSnapshot().version, start.version + 1);
      await send("PATCH", "/thing");
      await send("DELETE", "/thing");
      await send("POST", "/refused");
      await settle();
      assert.equal(changeSnapshot().version, start.version + 4, "every finished write counts, even a refused one");
      assert.equal(changeSnapshot().bootId, start.bootId, "bootId stays the same for the life of the process");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("markChanged() moves the counter for writes made outside a request (background monitors)", () => {
    const before = changeSnapshot().version;
    markChanged();
    assert.equal(changeSnapshot().version, before + 1);
  });
});
