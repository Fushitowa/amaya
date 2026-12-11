import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { describeAttendance, eachDate, markableRange, summarizeAttendance, whyNotMarkable } from "../shared/attendance.js";

const mark = (date, status, otHours = 0) => ({ date, status, otHours });

describe("attendance counting (shared/attendance.js)", () => {
  it("counts present days and half days as 0.5", () => {
    const marks = [mark("2026-12-01", "present"), mark("2026-12-02", "present"), mark("2026-12-03", "half_day")];
    const s = summarizeAttendance(marks, "2026-12-01", "2026-12-03", { today: "2026-12-15" });
    assert.equal(s.present, 2);
    assert.equal(s.halfDays, 1);
    assert.equal(s.daysWorked, 2.5);
    assert.equal(s.notMarked, 0);
  });

  it("does not count absent or day-off days as worked", () => {
    const marks = [mark("2026-12-01", "absent"), mark("2026-12-02", "day_off")];
    const s = summarizeAttendance(marks, "2026-12-01", "2026-12-02", { today: "2026-12-15" });
    assert.equal(s.daysWorked, 0);
    assert.equal(s.absent, 1);
    assert.equal(s.dayOff, 1);
  });

  it("treats blank past days as not marked", () => {
    const s = summarizeAttendance([mark("2026-12-01", "present")], "2026-12-01", "2026-12-05", { today: "2026-12-15" });
    assert.equal(s.notMarked, 4);
    assert.equal(s.daysWorked, 1);
  });

  it("never counts future days as not marked", () => {
    const s = summarizeAttendance([mark("2026-12-01", "present")], "2026-12-01", "2026-12-05", { today: "2026-12-03" });
    assert.equal(s.notMarked, 2); // Dec 2 and Dec 3 only
  });

  it("only counts not-marked days inside the job dates", () => {
    const s = summarizeAttendance([], "2026-12-01", "2026-12-10", { today: "2026-12-15", startDate: "2026-12-04", endDate: "2026-12-08" });
    assert.equal(s.notMarked, 5); // Dec 4 to Dec 8
  });

  it("returns zero not-marked when the whole range is outside the job dates", () => {
    const s = summarizeAttendance([], "2026-12-01", "2026-12-05", { today: "2026-12-15", startDate: "2026-12-20" });
    assert.equal(s.notMarked, 0);
  });

  it("adds overtime only from present and half days, and ignores marks outside the range", () => {
    const marks = [
      mark("2026-12-01", "present", 2),
      mark("2026-12-02", "half_day", 1.5),
      mark("2026-12-03", "absent", 4),
      mark("2026-11-30", "present", 9),
    ];
    const s = summarizeAttendance(marks, "2026-12-01", "2026-12-03", { today: "2026-12-15" });
    assert.equal(s.otHours, 3.5);
    assert.equal(s.present, 1);
  });

  it("lists dates inclusively and returns nothing for a backwards range", () => {
    assert.deepEqual(eachDate("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    assert.deepEqual(eachDate("2026-12-05", "2026-12-01"), []);
  });

  it("explains why a date cannot be marked", () => {
    const rules = { today: "2026-12-11", startDate: "2026-12-05", endDate: "2026-12-09" };
    assert.match(whyNotMarkable("2026-12-12", rules), /today or past/);
    assert.match(whyNotMarkable("2026-12-04", rules), /start date/);
    assert.match(whyNotMarkable("2026-12-10", { ...rules, today: "2026-12-20" }), /last day/);
    assert.equal(whyNotMarkable("2026-12-07", rules), null);
  });

  it("works out the markable range", () => {
    assert.deepEqual(markableRange({ from: "2026-12-01", to: "2026-12-15", today: "2026-12-11", startDate: "2026-12-05" }), { from: "2026-12-05", to: "2026-12-11" });
    assert.equal(markableRange({ from: "2026-12-01", to: "2026-12-15", today: "2026-12-11", startDate: "2026-12-12" }), null);
  });

  it("describes a summary in plain words", () => {
    assert.equal(
      describeAttendance({ present: 3, halfDays: 1, absent: 0, dayOff: 0, notMarked: 2 }),
      "From attendance: 3 present, 1 half day, 2 not marked",
    );
    assert.equal(describeAttendance({ present: 0, halfDays: 0, absent: 0, dayOff: 0, notMarked: 0 }), "From attendance: nothing marked yet");
  });
});
