import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";
import { getManilaDateString } from "../shared/manilaDate.js";

const addDays = (date, days) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

describe("Attendance API (attendance plan, Phase 1)", () => {
  let server;
  let admin;
  const tracker = createCleanupTracker();
  const employeeIds = [];
  const today = getManilaDateString();
  const yesterday = addDays(today, -1);
  const tomorrow = addDays(today, 1);

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin" });
  });

  after(async () => {
    try {
      if (employeeIds.length) {
        const marks = employeeIds.map(() => "?").join(",");
        await pool.execute(`DELETE FROM employee_pay_rates WHERE employee_id IN (${marks})`, employeeIds);
        await pool.execute(`DELETE FROM employees WHERE id IN (${marks})`, employeeIds);
      }
      await tracker.cleanup();
    } finally {
      if (server) await server.close();
      await pool.end();
    }
  });

  const api = (path, options = {}) => server.requestJson(`/api/payroll${path}`, { token: admin.token, ...options });

  async function addEmployee(overrides = {}) {
    const res = await api("/employees", {
      method: "POST",
      body: { fullName: makeUniqueTag("Att"), position: "Crew", employmentStatus: "regular", payBasis: "daily", dailyDivisor: 313, startDate: addDays(today, -10), rate: 600, ...overrides },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    employeeIds.push(res.data.employee.id);
    return res.data.employee;
  }

  it("is owner/admin only", async () => {
    const staff = await tracker.createUser({ role: "staff" });
    const get = await server.requestJson(`/api/payroll/attendance?from=${yesterday}&to=${today}`, { token: staff.token });
    assert.equal(get.status, 403);
    const put = await server.requestJson("/api/payroll/attendance", { method: "PUT", token: staff.token, body: { marks: [] } });
    assert.equal(put.status, 403);
    const anonymous = await server.requestJson(`/api/payroll/attendance?from=${yesterday}&to=${today}`);
    assert.equal(anonymous.status, 401);
  });

  it("saves marks, reads them back with a summary, and clears a day", async () => {
    const emp = await addEmployee();
    const res = await api("/attendance", {
      method: "PUT",
      body: { marks: [
        { employeeId: emp.id, date: addDays(today, -3), status: "present", otHours: 2 },
        { employeeId: emp.id, date: addDays(today, -2), status: "half_day", note: "Left early" },
        { employeeId: emp.id, date: yesterday, status: "absent" },
      ] },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));

    const from = addDays(today, -4);
    const list = await api(`/attendance?from=${from}&to=${today}`);
    assert.equal(list.status, 200);
    const row = list.data.employees.find((e) => e.id === emp.id);
    assert.equal(row.marks.length, 3);
    assert.equal(row.summary.present, 1);
    assert.equal(row.summary.halfDays, 1);
    assert.equal(row.summary.absent, 1);
    assert.equal(row.summary.daysWorked, 1.5);
    assert.equal(row.summary.otHours, 2);
    assert.equal(row.summary.notMarked, 2, "the day before the first mark and today are blank");

    // Changing a mark replaces it (one row per person per day).
    const change = await api("/attendance", { method: "PUT", body: { marks: [{ employeeId: emp.id, date: yesterday, status: "present" }] } });
    assert.equal(change.status, 200);
    const again = (await api(`/attendance?from=${from}&to=${today}`)).data.employees.find((e) => e.id === emp.id);
    assert.equal(again.marks.length, 3);
    assert.equal(again.summary.daysWorked, 2.5);

    const cleared = await api(`/attendance/${emp.id}/${yesterday}`, { method: "DELETE" });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.cleared, true);
    const after = (await api(`/attendance?from=${from}&to=${today}`)).data.employees.find((e) => e.id === emp.id);
    assert.equal(after.marks.length, 2);
  });

  it("refuses future days and days outside the job dates", async () => {
    const emp = await addEmployee({ startDate: addDays(today, -5) });
    const future = await api("/attendance", { method: "PUT", body: { marks: [{ employeeId: emp.id, date: tomorrow, status: "present" }] } });
    assert.equal(future.status, 400);
    assert.match(future.data.message, /today or past/);
    const early = await api("/attendance", { method: "PUT", body: { marks: [{ employeeId: emp.id, date: addDays(today, -6), status: "present" }] } });
    assert.equal(early.status, 400);
    assert.match(early.data.message, /start date/);
    const resigned = await api(`/employees/${emp.id}/resign`, { method: "POST", body: { endDate: addDays(today, -2) } });
    assert.equal(resigned.status, 200, JSON.stringify(resigned.data));
    const late = await api("/attendance", { method: "PUT", body: { marks: [{ employeeId: emp.id, date: yesterday, status: "present" }] } });
    assert.equal(late.status, 400);
    assert.match(late.data.message, /last day/);
  });

  it("validates status, overtime hours, notes and duplicates, and saves all or nothing", async () => {
    const emp = await addEmployee();
    const date = addDays(today, -1);
    const send = (mark) => api("/attendance", { method: "PUT", body: { marks: [{ employeeId: emp.id, date, ...mark }] } });
    assert.equal((await send({ status: "late" })).status, 400);
    assert.equal((await send({ status: "present", otHours: 17 })).status, 400);
    assert.equal((await send({ status: "present", otHours: -1 })).status, 400);
    assert.equal((await send({ status: "present", otHours: 1.234 })).status, 400);
    assert.equal((await send({ status: "absent", otHours: 2 })).status, 400, "no overtime on an absent day");
    assert.equal((await send({ status: "present", note: "x".repeat(161) })).status, 400);
    const dup = await api("/attendance", { method: "PUT", body: { marks: [{ employeeId: emp.id, date, status: "present" }, { employeeId: emp.id, date, status: "absent" }] } });
    assert.equal(dup.status, 400);
    const none = await api("/attendance", { method: "PUT", body: { marks: [] } });
    assert.equal(none.status, 400);

    const mixed = await api("/attendance", {
      method: "PUT",
      body: { marks: [{ employeeId: emp.id, date, status: "present" }, { employeeId: emp.id, date: tomorrow, status: "present" }] },
    });
    assert.equal(mixed.status, 400);
    const list = await api(`/attendance?from=${date}&to=${today}`);
    assert.equal(list.data.employees.find((e) => e.id === emp.id).marks.length, 0, "nothing saved when one mark is refused");
  });

  it("validates the date range of the sheet", async () => {
    assert.equal((await api("/attendance?from=2026-12-01")).status, 400);
    assert.equal((await api(`/attendance?from=${today}&to=${yesterday}`)).status, 400);
    assert.equal((await api("/attendance?from=2026-01-01&to=2026-12-31")).status, 400);
  });
});
