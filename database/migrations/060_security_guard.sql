-- 060: Security guard. Suspicious IP addresses are blocked automatically, and security events
-- (failed logins, attack probes, forged tokens, data exports) are kept as an audit trail the
-- owner can read in Settings > Security. See api/src/services/securityGuard.js.
--
-- security_ip_blocks: one row per address that was ever blocked. blocked_until in the past means
--   the block has ended; offense_count makes each new block longer. blocked_until NULL means a
--   manual block that never ends on its own.
-- security_events: append-only log, purged after 90 days. user_id has no foreign key so the log
--   keeps its history when a cashier account is deleted.

CREATE TABLE IF NOT EXISTS security_ip_blocks (
  ip VARCHAR(45) NOT NULL,
  reason VARCHAR(160) NOT NULL,
  blocked_until DATETIME NULL,
  offense_count INT UNSIGNED NOT NULL DEFAULT 1,
  is_manual TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (ip),
  KEY idx_security_ip_blocks_until (blocked_until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS security_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ip VARCHAR(45) NOT NULL,
  event_type VARCHAR(40) NOT NULL,
  detail VARCHAR(255) NULL,
  method VARCHAR(10) NULL,
  path VARCHAR(255) NULL,
  user_agent VARCHAR(255) NULL,
  user_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_security_events_created (created_at),
  KEY idx_security_events_ip (ip, created_at),
  KEY idx_security_events_type (event_type, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
