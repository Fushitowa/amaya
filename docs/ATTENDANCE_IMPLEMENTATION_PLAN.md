# AMAYA Attendance — Implementation Plan

Plan date: 2026-12-11 · Scope: record which days each staff member really worked, so payroll uses real days instead of guessing.

**How to read the marks:** `[ ]` = not done yet · `[x]` = done. When a task is done, tick its box and write the date (and commit, if any) in the **Progress log** at the bottom.

---

## 1. The problem (why we need this)

Today, payroll gets the number of days worked from one of two places:

1. **POS cashier shifts** — only if the staff member has a linked login. This is not reliable:
   - Staff forget to close shifts. Shift #4 ("Amaya") stayed open from Dec 2 to Dec 7. Payroll would count that as 1 day plus ~110 overtime hours.
   - A shift that is still open counts as **0 days**.
   - Cooks and helpers who never touch the POS never show up.
   - Logins are shared (two accounts are both named `staff`), so the system can't tell who actually worked.
2. **A guess** — every scheduled day in the cut-off (Mon–Sat). Hazel's draft says "Scheduled days (4) — check and edit". The owner has to fix it from memory.

**Goal:** the payroll **Days** box fills itself from a real attendance record. Nothing is guessed.

---

## 2. Decisions

| Question | Decision |
|---|---|
| Who records attendance first? | **The owner**, on an Attendance page (Phase 1). Staff clock-in comes later (Phase 2). |
| What can a day be? | **Present**, **Half day**, **Absent**, **Day off**. Blank = not marked yet. |
| How is a half day counted? | 0.5 day. |
| What does a blank (not marked) day count as? | **0 days.** Payroll shows a warning so the owner fills it in before approving. |
| Overtime? | Owner types OT hours on that day (e.g. 2). Payroll adds them up. |
| Can the owner mark the future? | No. Only today and past days. |
| Can the owner mark days outside a person's job dates? | No. Not before their start date, not after their last day. |
| What happens after payroll is approved? | Attendance in that cut-off is **locked**. To change it, void the payroll first. |
| POS shifts? | No longer used to count days. They may be shown as a hint only. |

---

## 3. Phase 1 — Owner-marked attendance sheet

### 3.1 Database
- [x] New migration `database/migrations/064_staff_attendance.sql` with table `staff_attendance`:
  - `employee_id` (links to `employees`), `work_date` (DATE)
  - `status` (`present` / `half_day` / `absent` / `day_off`)
  - `ot_hours` (default 0), `note` (optional)
  - `source` (`owner` now, `clock` for Phase 2), `time_in`, `time_out` (empty for now, used in Phase 2)
  - `recorded_by`, `created_at`, `updated_at`
  - One row per person per day (unique `employee_id` + `work_date`)
- [x] Add `064_staff_attendance.sql` to `api/src/migrationList.js`
- [x] Run the migration on the local database and confirm the table exists

### 3.2 Counting rules (shared code)
- [x] New pure file `shared/attendance.js`:
  - `summarizeAttendance(marks, from, to)` → `{ present, halfDays, absent, dayOff, notMarked, daysWorked, otHours }`
  - `daysWorked` = present + 0.5 × half days
  - `notMarked` only counts **past** days inside the person's job dates
- [x] Unit tests in `tests/attendance.test.js` (half days, blanks, start/end dates, future days)

### 3.3 Server (API, owner only)
- [x] `GET /payroll/attendance?from=YYYY-MM-DD&to=YYYY-MM-DD` → each active staff member with their marks for those dates
- [x] `PUT /payroll/attendance` → save one or many marks at once (status, OT hours, note)
- [x] `DELETE /payroll/attendance/:employeeId/:date` → clear a mark back to blank
- [x] Checks on every save:
  - [x] date is not in the future (Manila time)
  - [x] date is inside the person's start date / last day
  - [x] OT hours between 0 and 16
  - [x] the cut-off is **not** already approved or paid (locked)
- [x] Tests for the checks above

### 3.4 Attendance page (admin)
- [x] New page `src/pages/admin/AdminAttendance.jsx` at `/admin/attendance`
- [x] Add **Attendance** to the sidebar MAIN MENU directly (below Menu Management), not hidden inside Expenses and Payroll (Markie, 2026-12-11)
- [x] Grid: staff down the side, days of the cut-off across. Arrows to go to the previous / next cut-off
- [x] Tap a day to pick Present / Half day / Absent / Day off; small box for OT hours
- [x] Shortcut: **"Mark everyone present today"**
- [x] Each row shows a total: "4 days worked · 2 OT hrs · 1 not marked"
- [x] Future days and days outside job dates are greyed out; locked cut-offs show a lock note
- [x] Journal notebook look (see `docs/DESIGN_STYLE_JOURNAL.md`) and works on a phone

### 3.5 Connect to payroll
- [x] When a draft payroll run is built or rebuilt, **Days** and **OT hrs** come from attendance (not from POS shifts, not from a guess)
  - Daily staff: Days = days worked from attendance
  - Hourly staff: Hours = days worked × 8 (owner can still edit)
  - Monthly staff: Absent days from attendance fill the **Absent** box
- [x] Line note says where the number came from, e.g. "From attendance: 3 present, 1 half day"
- [x] Payroll run shows a warning when days are not marked yet: "Hazel: 2 days not marked"
- [x] **Approve** asks for an extra confirm while any days are still not marked
- [x] Button on a draft run: **"Refresh days from attendance"** (updates days without rebuilding everything)
- [x] Stop using POS shifts to count days (`shiftAttendance` in `api/src/routes/payrollRuns.js`)
- [x] Update payroll tests (`tests/payrollStaff.test.js`, `tests/payrollLedgerIntegration.test.js`)

### 3.6 Check it really works
- [ ] All tests pass (`npm test`)
- [ ] In the browser: mark Hazel Dec 11 Present, Dec 12 Present, Dec 13 Day off, Dec 14 Absent → rebuild the Dec 1–15 draft → Days shows **2**, gross **₱600**
- [ ] Marking a future day or a day before her start date is refused
- [ ] After approving a run, its attendance can't be changed
- [ ] Phone view looks right

---

## 4. Phase 2 — Staff clock in / clock out (later)

- [ ] Each staff member gets a 4-digit **clock PIN** (saved scrambled, never plain)
- [ ] Clock screen on the POS tablet: tap your name → type PIN → **Time in** / **Time out**
- [ ] Time in / out fills the attendance sheet automatically (`source = clock`)
- [ ] Forgot to time out? Next day it shows as "needs checking" for the owner
- [ ] Owner can still fix any day on the Attendance page
- [ ] Optional: late and undertime minutes from the times
- [ ] Split the shared `staff` logins so each person has their own (needed for accurate shifts)

## 5. Phase 3 — Pay rules that need real attendance (later)

- [ ] Holiday list (regular 200%, special 130%)
- [ ] Rest-day work premium (130%)
- [ ] Night differential (+10% for 10 PM–6 AM; needs clock times)
- [ ] Paid leave days (e.g. Service Incentive Leave)

---

## 6. Progress log

| Date | What was done | Commit |
|---|---|---|
| 2026-12-11 | Plan written | — |
| 2026-12-11 | Phase 1 built (3.1 to 3.5): migration 064 (applied to `amaya` and `amaya_test`), `shared/attendance.js`, `api/src/routes/payrollAttendance.js`, `AdminAttendance.jsx` + `AttendanceJournal.css`, sidebar link, payroll reads attendance (POS shift counting removed), `POST /runs/:id/refresh-attendance`, approve needs `confirmUnmarked` while days are blank. Extra: "Mark rest days off" button. Tests: new `attendance.test.js`, `attendanceApi.test.js`; updated `payrollLedgerIntegration.test.js`, `laborKpis.test.js`. 399 of 400 tests pass (the 1 failure is `incomeStatementPhase2` P2-8, about the Withdraw "Every 3 Days" preset, not attendance). Not yet checked: 3.6 browser run, phone view | not committed |
