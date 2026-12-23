-- ============================================================================
-- GatePass — Digital Visitor & Gate Pass System
-- ============================================================================

CREATE DATABASE IF NOT EXISTS gatepass_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE gatepass_db;


-- ----------------------------------------------------------------------------
-- 1. HOSTS (Powers "Log Visitor" host autocomplete + relational reporting)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hosts (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  full_name   VARCHAR(120) NOT NULL,
  department  VARCHAR(80)  NOT NULL,
  email       VARCHAR(160) NULL DEFAULT NULL,
  phone_ext   VARCHAR(20)  NULL DEFAULT NULL,
  is_active   TINYINT(1)   NOT NULL DEFAULT 1,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  UNIQUE KEY uq_hosts_email (email),
  KEY idx_hosts_name (full_name),
  KEY idx_hosts_active_dept (is_active, department)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. VISIT PURPOSES (Reference table for filter dropdowns & badge colors)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS visit_purposes (
  id                     SMALLINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name                   VARCHAR(80)       NOT NULL,
  requires_vehicle_check TINYINT(1)        NOT NULL DEFAULT 0,
  color_token            VARCHAR(24)       NOT NULL DEFAULT 'slate',
  sort_order             SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  is_active              TINYINT(1)        NOT NULL DEFAULT 1,

  UNIQUE KEY uq_visit_purposes_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. VISITORS (Core log table matching every required field + badge fields)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS visitors (
  id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  pass_code    VARCHAR(32)       NOT NULL,                -- Printed QR / barcode ID
  name         VARCHAR(120)      NOT NULL,
  id_number    VARCHAR(60)       NOT NULL,
  phone        VARCHAR(30)       NOT NULL,
  vehicle_reg  VARCHAR(30)       NULL DEFAULT NULL,
  company      VARCHAR(120)      NULL DEFAULT NULL,       -- Optional organization for badge
  purpose      VARCHAR(80)       NOT NULL,
  host_id      INT UNSIGNED      NULL DEFAULT NULL,       -- Linked when matching a host
  host_name    VARCHAR(120)      NOT NULL,                -- Snapshot preserved for history
  badge_number VARCHAR(20)       NULL DEFAULT NULL,       -- Physical lanyard/tag slot
  notes        VARCHAR(500)      NULL DEFAULT NULL,
  time_in      DATETIME          NOT NULL DEFAULT CURRENT_TIMESTAMP,
  time_out     DATETIME          NULL DEFAULT NULL,
  status       ENUM('IN', 'OUT') NOT NULL DEFAULT 'IN',
  created_at   DATETIME          NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME          NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  UNIQUE KEY uq_visitors_pass_code (pass_code),
  KEY idx_visitors_status_time_in (status, time_in),
  KEY idx_visitors_time_in (time_in),
  KEY idx_visitors_name (name),
  KEY idx_visitors_id_number (id_number),
  KEY idx_visitors_vehicle_reg (vehicle_reg),
  KEY idx_visitors_purpose (purpose),
  KEY idx_visitors_host_name (host_name),

  CONSTRAINT fk_visitors_host
    FOREIGN KEY (host_id) REFERENCES hosts(id)
    ON DELETE SET NULL
    ON UPDATE CASCADE,

  -- Enforced natively on MySQL 8.0.16+ (guarantees time_out matches status)
  CONSTRAINT chk_visitors_status_times CHECK (
    (status = 'IN'  AND time_out IS NULL)
    OR
    (status = 'OUT' AND time_out IS NOT NULL AND time_out >= time_in)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 4. VISITOR AUDIT LOGS (Tracks check-ins, sign-outs, undos, edits & prints)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS visitor_audit_logs (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  visitor_id         INT UNSIGNED NULL DEFAULT NULL,
  pass_code_snapshot VARCHAR(32)  NULL DEFAULT NULL,
  action             ENUM('CHECK_IN', 'CHECK_OUT', 'UNDO_CHECKOUT', 'UPDATE', 'BADGE_PRINT', 'DELETE') NOT NULL,
  actor              VARCHAR(80)  NOT NULL DEFAULT 'front_desk',
  details            JSON         NULL DEFAULT NULL,
  created_at         DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,

  KEY idx_audit_visitor_created (visitor_id, created_at),
  KEY idx_audit_action_created (action, created_at),

  CONSTRAINT fk_audit_visitor
    FOREIGN KEY (visitor_id) REFERENCES visitors(id)
    ON DELETE SET NULL
    ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 5. REPORTING VIEWS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW v_todays_visitors AS
SELECT
  v.id,
  v.pass_code,
  v.name,
  v.id_number,
  v.phone,
  v.vehicle_reg,
  v.company,
  v.purpose,
  v.host_id,
  v.host_name,
  h.department AS host_department,
  v.badge_number,
  v.notes,
  v.time_in,
  v.time_out,
  v.status,
  TIMESTAMPDIFF(MINUTE, v.time_in, COALESCE(v.time_out, NOW())) AS duration_minutes
FROM visitors v
LEFT JOIN hosts h ON h.id = v.host_id
WHERE v.time_in >= CURDATE()
  AND v.time_in < DATE_ADD(CURDATE(), INTERVAL 1 DAY);

CREATE OR REPLACE VIEW v_daily_visitor_stats AS
SELECT
  DATE(time_in) AS visit_date,
  COUNT(*) AS total_visitors,
  COALESCE(SUM(status = 'IN'), 0) AS currently_on_site,
  COALESCE(SUM(status = 'OUT'), 0) AS checked_out,
  COALESCE(SUM(vehicle_reg IS NOT NULL AND vehicle_reg <> ''), 0) AS with_vehicles,
  ROUND(AVG(TIMESTAMPDIFF(MINUTE, time_in, COALESCE(time_out, NOW()))), 0) AS avg_duration_minutes
FROM visitors
GROUP BY DATE(time_in);

-- ----------------------------------------------------------------------------
-- 6. IDEMPOTENT SEED DATA (Dynamic timestamps so "Today" always looks active)
-- ----------------------------------------------------------------------------
INSERT INTO hosts (full_name, department, email, phone_ext, is_active) VALUES
  ('Amara Osei',        'Engineering', 'amara.osei@gatepass.local',       '201', 1),
  ('David Kimani',      'Operations',  'david.kimani@gatepass.local',     '204', 1),
  ('Priya Patel',       'People & HR', 'priya.patel@gatepass.local',      '210', 1),
  ('Marcus Chen',       'Product',     'marcus.chen@gatepass.local',      '215', 1),
  ('Sarah Wanjiku',     'Finance',     'sarah.wanjiku@gatepass.local',    '220', 1),
  ('Daniel Brooks',     'Facilities',  'daniel.brooks@gatepass.local',    '230', 1),
  ('Fatima Hassan',     'Executive',   'fatima.hassan@gatepass.local',    '101', 1),
  ('Lucas Alvarez',     'Security',    'lucas.alvarez@gatepass.local',    '110', 1)
ON DUPLICATE KEY UPDATE
  full_name  = VALUES(full_name),
  department = VALUES(department),
  phone_ext  = VALUES(phone_ext),
  is_active  = VALUES(is_active);

INSERT INTO visit_purposes (name, requires_vehicle_check, color_token, sort_order, is_active) VALUES
  ('Business Meeting', 0, 'blue',    1, 1),
  ('Client Visit',     0, 'emerald', 2, 1),
  ('Interview',        0, 'violet',  3, 1),
  ('Delivery',         1, 'amber',   4, 1),
  ('Contractor',       1, 'orange',  5, 1),
  ('Maintenance',      1, 'slate',   6, 1)
ON DUPLICATE KEY UPDATE
  requires_vehicle_check = VALUES(requires_vehicle_check),
  color_token            = VALUES(color_token),
  sort_order             = VALUES(sort_order),
  is_active              = VALUES(is_active);

-- GREATEST(midnight, NOW() - X min) guarantees seeded rows stay in "today"
-- and satisfy chk_visitors_status_times regardless of the hour you run this.
INSERT IGNORE INTO visitors
  (pass_code, name, id_number, phone, vehicle_reg, company, purpose, host_id, host_name, badge_number, notes, time_in, time_out, status)
VALUES
  (
    'GP-DEMO-0001', 'Brian Otieno', '31849201', '+254712340111', 'KDK 482A', 'Apex Cloud Ltd',
    'Business Meeting',
    (SELECT id FROM hosts WHERE email = 'amara.osei@gatepass.local' LIMIT 1),
    'Amara Osei', 'B-01', 'Architecture review in Floor 3 Room B',
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 110 MINUTE)),
    NULL, 'IN'
  ),
  (
    'GP-DEMO-0002', 'Elena Rostova', 'A9048217', '+14155550148', NULL, 'Northstar Ventures',
    'Client Visit',
    (SELECT id FROM hosts WHERE email = 'fatima.hassan@gatepass.local' LIMIT 1),
    'Fatima Hassan', 'B-02', 'Quarterly partnership briefing',
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 75 MINUTE)),
    NULL, 'IN'
  ),
  (
    'GP-DEMO-0003', 'Samuel Mwangi', '29401833', '+254722881009', 'KDA 905C', 'SwiftLine Logistics',
    'Delivery',
    (SELECT id FROM hosts WHERE email = 'david.kimani@gatepass.local' LIMIT 1),
    'David Kimani', 'B-03', 'Server rack delivery at Loading Bay 2',
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 40 MINUTE)),
    NULL, 'IN'
  ),
  (
    'GP-DEMO-0004', 'Grace Njeri', '35012984', '+254701552319', NULL, NULL,
    'Interview',
    (SELECT id FROM hosts WHERE email = 'priya.patel@gatepass.local' LIMIT 1),
    'Priya Patel', 'B-04', 'Senior Frontend panel interview',
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 18 MINUTE)),
    NULL, 'IN'
  ),
  (
    'GP-DEMO-0005', 'Victor Mensah', 'GHA847291', '+233205550192', 'KCF 214M', 'VoltGrid HVAC',
    'Maintenance',
    (SELECT id FROM hosts WHERE email = 'daniel.brooks@gatepass.local' LIMIT 1),
    'Daniel Brooks', 'B-05', 'Routine chiller inspection completed',
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 180 MINUTE)),
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 120 MINUTE)),
    'OUT'
  ),
  (
    'GP-DEMO-0006', 'Maya Lin', 'P77392014', '+12065550181', NULL, 'Beacon Analytics',
    'Business Meeting',
    (SELECT id FROM hosts WHERE email = 'marcus.chen@gatepass.local' LIMIT 1),
    'Marcus Chen', 'B-06', 'Product analytics walkthrough',
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 150 MINUTE)),
    GREATEST(TIMESTAMP(CURDATE(), '00:00:00'), DATE_SUB(NOW(), INTERVAL 90 MINUTE)),
    'OUT'
  ),
  (
    'GP-DEMO-0007', 'Joseph Kamau', '27551092', '+254733994120', 'KCQ 633P', 'FiberCore Contractors',
    'Contractor',
    (SELECT id FROM hosts WHERE email = 'lucas.alvarez@gatepass.local' LIMIT 1),
    'Lucas Alvarez', 'B-07', 'Lobby turnstile cabling',
    TIMESTAMP(DATE_SUB(CURDATE(), INTERVAL 1 DAY), '09:15:00'),
    TIMESTAMP(DATE_SUB(CURDATE(), INTERVAL 1 DAY), '11:05:00'),
    'OUT'
  ),
  (
    'GP-DEMO-0008', 'Hannah Abbott', 'ID-448209', '+447700900412', NULL, 'Meridian Audit LLP',
    'Business Meeting',
    (SELECT id FROM hosts WHERE email = 'sarah.wanjiku@gatepass.local' LIMIT 1),
    'Sarah Wanjiku', 'B-08', 'Year-end compliance review',
    TIMESTAMP(DATE_SUB(CURDATE(), INTERVAL 1 DAY), '14:00:00'),
    TIMESTAMP(DATE_SUB(CURDATE(), INTERVAL 1 DAY), '15:30:00'),
    'OUT'
  );

-- Seed corresponding CHECK_IN / CHECK_OUT audit events (only once per demo row)
INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details, created_at)
SELECT
  v.id,
  v.pass_code,
  'CHECK_IN',
  'seed_script',
  JSON_OBJECT('purpose', v.purpose, 'host_name', v.host_name),
  v.time_in
FROM visitors v
WHERE v.pass_code LIKE 'GP-DEMO-%'
  AND NOT EXISTS (
    SELECT 1 FROM visitor_audit_logs a
    WHERE a.visitor_id = v.id AND a.action = 'CHECK_IN'
  );

INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details, created_at)
SELECT
  v.id,
  v.pass_code,
  'CHECK_OUT',
  'seed_script',
  JSON_OBJECT('duration_minutes', TIMESTAMPDIFF(MINUTE, v.time_in, v.time_out)),
  v.time_out
FROM visitors v
WHERE v.pass_code LIKE 'GP-DEMO-%'
  AND v.status = 'OUT'
  AND v.time_out IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM visitor_audit_logs a
    WHERE a.visitor_id = v.id AND a.action = 'CHECK_OUT'
  );

