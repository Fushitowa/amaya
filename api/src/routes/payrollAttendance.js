import { Router } from "express";
import pool from "../database.js";
import { httpError } from "../middleware/auth.js";
import { getManilaDateString, isValidIsoDateOnly, round2 } from "../utils/ledgerService.js";
import { parsePositiveIntId } from "../utils/validation.js";
import { formatDbDateOnly } from "../../../shared/manilaDate.js";
import { ATTENDANCE_STATUSES, MAX_OT_HOURS_PER_DAY, eachDate, summarizeAttendance, whyNotMarkable } from "../../../shared/attendance.js";

/**
 * Attendance — which days each staff member really worked. Owner/admin only (mounted inside
 * routes/payroll.js). Payroll reads Days and OT hours from here (see payrollRuns.js).
 * A day with no row is "not marked yet". Once a payroll run covering the day is approved or paid,
 * the whole cut-off is locked: void the run first to change it.
 */
const router = Router();

const MAX_RANGE_DAYS = 62;
const MAX_MARKS_PER_SAVE = 400;

/** The approved/paid payroll run whose cut-off contains `date`, or null. */
export async function findLockingRun(executor, date) {
  const [[row]] = await executor.execute(
    `SELECT id, period_start, period_end, status FROM payroll_runs
      WHERE status IN ('approved', 'paid') AND period_start <= ? AND period_end >= ?
      ORDER BY id DESC LIMIT 1`,
    [date, date],
  );
  return row ? { id: Number(row.id), periodStart: formatDbDateOnly(row.period_start), periodEnd: formatDbDateOnly(row.period_end), status: row.status } : null;
}

/** Employees who were employed at any point in [from, to], with the same rules a payroll draft uses. */
async function loadEmployees(executor, from, to) {
  const [rows] = await executor.execute(
    `SELECT id, full_name, position, pay_basis, daily_divisor, start_date, end_date
       FROM employees
      WHERE start_date <= ? AND (end_date IS NULL OR end_date >= ?)
        AND (status = 'active' OR end_date IS NOT NULL)
      ORDER BY full_name ASC`,
    [to, from],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    name: row.full_name,
    position: row.position,
    payBasis: row.pay_basis,
    dailyDivisor: Number(row.daily_divisor),
    startDate: formatDbDateOnly(row.start_date),
    endDate: row.end_date ? formatDbDateOnly(row.end_date) : null,
  }));
}

async function loadMarks(executor, from, to, employeeIds) {
  if (!employeeIds.length) return new Map();
  const [rows] = await executor.execute(
    `SELECT employee_id, work_date, status, ot_hours, note FROM staff_attendance
      WHERE work_date BETWEEN ? AND ? AND employee_id IN (${employeeIds.map(() => "?").join(",")})
      ORDER BY work_date ASC`,
    [from, to, ...employeeIds],
  );
  const byEmployee = new Map();
  for (const row of rows) {
    const id = Number(row.employee_id);
    if (!byEmployee.has(id)) byEmployee.set(id, []);
    byEmployee.get(id).push({ date: formatDbDateOnly(row.work_date), status: row.status, otHours: Number(row.ot_hours), note: row.note || "" });
  }
  return byEmployee;
}

/**
 * Attendance summary of one employee for [from, to] (their own job dates are applied by the caller
 * passing a clipped range or by startDate/endDate). Used by payroll to fill Days and OT hours.
 */
export async function attendanceSummaryFor(executor, employee, from, to, today = getManilaDateString()) {
  const marksByEmployee = await loadMarks(executor, from, to, [Number(employee.id)]);
  const marks = marksByEmployee.get(Number(employee.id)) || [];
  return summarizeAttendance(marks, from, to, {
    today,
    startDate: employee.startDate || (employee.start_date ? formatDbDateOnly(employee.start_date) : null),
    endDate: employee.endDate || (employee.end_date ? formatDbDateOnly(employee.end_date) : null),
  });
}

function cleanDate(value, label) {
  const text = String(value ?? "").trim();
  if (!isValidIsoDateOnly(text)) throw httpError(400, `${label} must use YYYY-MM-DD format.`);
  return text;
}

function cleanOtHours(value) {
  if (value === undefined || value === null || value === "") return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_OT_HOURS_PER_DAY) {
    throw httpError(400, `Overtime hours must be between 0 and ${MAX_OT_HOURS_PER_DAY}.`);
  }
  if (Math.abs(num * 100 - Math.round(num * 100)) > 1e-6) throw httpError(400, "Overtime hours can have at most 2 decimals.");
  return round2(num);
}

function cleanNote(value) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  if (text.length > 160) throw httpError(400, "A note must be 160 characters or fewer.");
  return text || null;
}

function employeeRules(employee, today) {
  return { today, startDate: employee.startDate, endDate: employee.endDate };
}

router.get("/attendance", async (request, response) => {
  const from = cleanDate(request.query.from, "From date");
  const to = cleanDate(request.query.to, "To date");
  if (from > to) throw httpError(400, "The From date must be on or before the To date.");
  if (eachDate(from, to).length > MAX_RANGE_DAYS) throw httpError(400, `Pick at most ${MAX_RANGE_DAYS} days at a time.`);

  const today = getManilaDateString();
  const employees = await loadEmployees(pool, from, to);
  const marksByEmployee = await loadMarks(pool, from, to, employees.map((e) => e.id));
  const lockedBy = new Map();
  for (const date of eachDate(from, to)) {
    const run = await findLockingRun(pool, date);
    if (run) lockedBy.set(run.id, run);
  }
  response.json({
    from,
    to,
    today,
    locked: lockedBy.size > 0,
    lockedRuns: [...lockedBy.values()],
    employees: employees.map((employee) => {
      const marks = marksByEmployee.get(employee.id) || [];
      return {
        ...employee,
        marks,
        summary: summarizeAttendance(marks, from, to, employeeRules(employee, today)),
      };
    }),
  });
});

router.put("/attendance", async (request, response) => {
  const incoming = request.body?.marks;
  if (!Array.isArray(incoming) || !incoming.length) throw httpError(400, "Send at least one attendance mark.");
  if (incoming.length > MAX_MARKS_PER_SAVE) throw httpError(400, `Save at most ${MAX_MARKS_PER_SAVE} marks at a time.`);

  const today = getManilaDateString();
  const marks = incoming.map((raw) => {
    const status = String(raw?.status ?? "");
    if (!ATTENDANCE_STATUSES.includes(status)) throw httpError(400, `Status must be one of: ${ATTENDANCE_STATUSES.join(", ")}.`);
    const otHours = cleanOtHours(raw?.otHours);
    if (otHours > 0 && status !== "present" && status !== "half_day") {
      throw httpError(400, "Overtime can only be added to a present or half day.");
    }
    return {
      employeeId: parsePositiveIntId(raw?.employeeId, "Employee"),
      date: cleanDate(raw?.date, "Date"),
      status,
      otHours,
      note: cleanNote(raw?.note),
    };
  });

  const actor = request.authUser.sub;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const employeeCache = new Map();
    const seen = new Set();
    for (const mark of marks) {
      const key = `${mark.employeeId}:${mark.date}`;
      if (seen.has(key)) throw httpError(400, "The same person and day was sent twice.");
      seen.add(key);

      if (!employeeCache.has(mark.employeeId)) {
        const [[row]] = await connection.execute(
          "SELECT id, full_name, start_date, end_date FROM employees WHERE id = ?",
          [mark.employeeId],
        );
        if (!row) throw httpError(404, "Employee not found.");
        employeeCache.set(mark.employeeId, {
          name: row.full_name,
          startDate: formatDbDateOnly(row.start_date),
          endDate: row.end_date ? formatDbDateOnly(row.end_date) : null,
        });
      }
      const employee = employeeCache.get(mark.employeeId);
      const problem = whyNotMarkable(mark.date, { today, startDate: employee.startDate, endDate: employee.endDate });
      if (problem) throw httpError(400, `${employee.name}, ${mark.date}: ${problem}`);
      const locked = await findLockingRun(connection, mark.date);
      if (locked) {
        throw httpError(409, `Payroll for ${locked.periodStart} to ${locked.periodEnd} is already ${locked.status}. Void that payroll run first to change attendance.`);
      }
      await connection.execute(
        `INSERT INTO staff_attendance (employee_id, work_date, status, ot_hours, note, source, recorded_by)
         VALUES (?, ?, ?, ?, ?, 'owner', ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), ot_hours = VALUES(ot_hours), note = VALUES(note),
                                 source = 'owner', recorded_by = VALUES(recorded_by)`,
        [mark.employeeId, mark.date, mark.status, mark.otHours, mark.note, actor],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  response.json({ message: `${marks.length} ${marks.length === 1 ? "day" : "days"} saved.`, saved: marks.length });
});

router.delete("/attendance/:employeeId/:date", async (request, response) => {
  const employeeId = parsePositiveIntId(request.params.employeeId, "Employee");
  const date = cleanDate(request.params.date, "Date");
  const locked = await findLockingRun(pool, date);
  if (locked) {
    throw httpError(409, `Payroll for ${locked.periodStart} to ${locked.periodEnd} is already ${locked.status}. Void that payroll run first to change attendance.`);
  }
  const [result] = await pool.execute("DELETE FROM staff_attendance WHERE employee_id = ? AND work_date = ?", [employeeId, date]);
  response.json({ message: result.affectedRows ? "Day cleared." : "That day was already blank.", cleared: result.affectedRows > 0 });
});

export default router;
