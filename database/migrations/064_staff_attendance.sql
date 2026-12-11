-- Migration 064: Staff attendance (attendance plan, Phase 1).
-- One row per employee per calendar day. The owner marks each day (source = 'owner'); Phase 2 will let
-- staff clock in and out (source = 'clock', time_in / time_out). Payroll reads Days and OT hours from here.
-- A day with no row is "not marked yet" and counts as 0 days.

CREATE TABLE IF NOT EXISTS staff_attendance (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id BIGINT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  status ENUM('present', 'half_day', 'absent', 'day_off') NOT NULL,
  ot_hours DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  note VARCHAR(160) NULL,
  source ENUM('owner', 'clock') NOT NULL DEFAULT 'owner',
  time_in DATETIME NULL COMMENT 'Phase 2: clock in',
  time_out DATETIME NULL COMMENT 'Phase 2: clock out',
  recorded_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_staff_attendance_day (employee_id, work_date),
  KEY idx_staff_attendance_date (work_date),
  CONSTRAINT chk_staff_attendance_ot CHECK (ot_hours >= 0 AND ot_hours <= 16),
  CONSTRAINT fk_staff_attendance_employee FOREIGN KEY (employee_id) REFERENCES employees (id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_staff_attendance_recorded_by FOREIGN KEY (recorded_by) REFERENCES users (id) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
