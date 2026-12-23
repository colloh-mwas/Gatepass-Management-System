'use strict';

require('dotenv').config();

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = Number.parseInt(process.env.PORT, 10) || 5000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number.parseInt(process.env.DB_PORT, 10) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'gatepass_db',
  charset: 'utf8mb4',
  dateStrings: true, // Keep MySQL DATETIME exact without JS UTC shifting
  waitForConnections: true,
  connectionLimit: Number.parseInt(process.env.DB_POOL_LIMIT, 10) || 10,
  maxIdle: 5,
  idleTimeout: 60000,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
});

// ---------------------------------------------------------------------------
// Utilities & Validation Helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

const cleanStr = (value, maxLen = 255) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
};

const cleanNullableStr = (value, maxLen = 255) => {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed.length ? trimmed.slice(0, maxLen) : null;
};

const parsePositiveInt = (raw, label = 'id') => {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new HttpError(400, `Invalid ${label}.`);
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new HttpError(400, `Invalid ${label}: must be a positive integer.`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new HttpError(400, `Invalid ${label}.`);
  }
  return num;
};

const isValidIsoDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === m &&
    dt.getUTCDate() === d
  );
};

const escapeLike = (str) => str.replace(/[\\%_]/g, '\\$&');

const maskIdNumber = (idNumber) => {
  if (!idNumber) return '';
  const str = String(idNumber);
  if (str.length <= 4) return '*'.repeat(str.length);
  return '*'.repeat(Math.max(4, str.length - 4)) + str.slice(-4);
};

const formatVisitor = (row, shouldMask = false) => {
  if (!row) return null;
  return {
    ...row,
    id_number: shouldMask ? maskIdNumber(row.id_number) : row.id_number,
    duration_minutes: row.duration_minutes !== null ? Number(row.duration_minutes) : 0,
  };
};

// RFC 4180 CSV escaping + spreadsheet formula-injection protection
const csvCell = (value) => {
  if (value === null || value === undefined) return '""';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
};

const makeDateStamp = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
};

const buildActor = (req) => cleanNullableStr(req.headers['x-actor'], 80) || 'front_desk';

// Accepts snake_case (canonical) or camelCase payloads from any frontend client
const normalizeVisitorInput = (rawBody, { partial = false } = {}) => {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};

  const has = (...keys) => keys.some((k) => Object.prototype.hasOwnProperty.call(body, k));
  const pick = (...keys) => {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(body, k)) return body[k];
    }
    return undefined;
  };

  const errors = [];
  const data = {};

  if (!partial || has('name')) {
    const name = cleanStr(pick('name'), 120);
    if (!name || name.length < 2) errors.push('name is required (min 2 characters).');
    data.name = name;
  }

  if (!partial || has('id_number', 'idNumber')) {
    const idNumber = cleanStr(pick('id_number', 'idNumber'), 60);
    if (!idNumber || idNumber.length < 3) {
      errors.push('id_number is required (min 3 characters).');
    }
    data.id_number = idNumber;
  }

  if (!partial || has('phone')) {
    const phone = cleanStr(pick('phone'), 30);
    if (!phone || !/^[+\d\s()\-]{6,30}$/.test(phone)) {
      errors.push('phone is required and must contain a valid phone number.');
    }
    data.phone = phone;
  }

  if (!partial || has('vehicle_reg', 'vehicleReg')) {
    const vehicleReg = cleanNullableStr(pick('vehicle_reg', 'vehicleReg'), 30);
    data.vehicle_reg = vehicleReg ? vehicleReg.toUpperCase() : null;
  }

  if (!partial || has('company')) {
    data.company = cleanNullableStr(pick('company'), 120);
  }

  if (!partial || has('purpose')) {
    const purpose = cleanStr(pick('purpose'), 80);
    if (!purpose) errors.push('purpose is required.');
    data.purpose = purpose;
  }

  if (!partial || has('host_id', 'hostId')) {
    const rawHostId = pick('host_id', 'hostId');
    data.host_id =
      rawHostId === undefined || rawHostId === null || rawHostId === ''
        ? null
        : parsePositiveInt(rawHostId, 'host_id');
  }

  if (!partial || has('host_name', 'hostName')) {
    const hostName = cleanStr(pick('host_name', 'hostName'), 120);
    if (!hostName && !data.host_id) {
      errors.push('host_name (or a valid host_id) is required.');
    }
    data.host_name = hostName;
  }

  if (!partial || has('badge_number', 'badgeNumber')) {
    data.badge_number = cleanNullableStr(pick('badge_number', 'badgeNumber'), 20);
  }

  if (!partial || has('notes')) {
    data.notes = cleanNullableStr(pick('notes'), 500);
  }

  if (errors.length) {
    throw new HttpError(400, 'Validation failed.', errors);
  }

  return data;
};

// Shared filter builder used by GET /visitors, tab counts, and GET /visitors/export
const buildVisitorFilters = (query = {}, { includeStatus = true } = {}) => {
  const conditions = [];
  const params = [];

  const search = cleanStr(query.search || query.q || '', 120);
  if (search) {
    const pattern = `%${escapeLike(search)}%`;
    conditions.push(`(
      v.name        LIKE ? ESCAPE '\\\\' OR
      v.id_number   LIKE ? ESCAPE '\\\\' OR
      v.phone       LIKE ? ESCAPE '\\\\' OR
      v.vehicle_reg LIKE ? ESCAPE '\\\\' OR
      v.company     LIKE ? ESCAPE '\\\\' OR
      v.host_name   LIKE ? ESCAPE '\\\\' OR
      v.pass_code   LIKE ? ESCAPE '\\\\'
    )`);
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }

  if (includeStatus) {
    const status = cleanStr(query.status || '', 10).toUpperCase();
    if (status && status !== 'ALL') {
      if (status !== 'IN' && status !== 'OUT') {
        throw new HttpError(400, "Invalid status filter. Use 'IN', 'OUT', or 'ALL'.");
      }
      conditions.push('v.status = ?');
      params.push(status);
    }
  }

  const purpose = cleanStr(query.purpose || '', 80);
  if (purpose && purpose.toLowerCase() !== 'all') {
    conditions.push('v.purpose = ?');
    params.push(purpose);
  }

  const vehicleOnly = cleanStr(query.vehicle_only || query.with_vehicle || '', 10).toLowerCase();
  if (vehicleOnly === 'true' || vehicleOnly === '1') {
    conditions.push("(v.vehicle_reg IS NOT NULL AND v.vehicle_reg <> '')");
  }

  // Sargable date filtering (uses idx_visitors_time_in)
  const dateFilter = cleanStr(query.date || '', 20).toLowerCase();
  const fromDate = cleanStr(query.from || '', 20);
  const toDate = cleanStr(query.to || '', 20);

  if (dateFilter === 'today') {
    conditions.push('v.time_in >= CURDATE() AND v.time_in < DATE_ADD(CURDATE(), INTERVAL 1 DAY)');
  } else if (dateFilter === 'yesterday') {
    conditions.push(
      'v.time_in >= DATE_SUB(CURDATE(), INTERVAL 1 DAY) AND v.time_in < CURDATE()'
    );
  } else if (dateFilter && dateFilter !== 'all') {
    if (!isValidIsoDate(dateFilter)) {
      throw new HttpError(400, "Invalid date filter. Use 'today', 'yesterday', 'all', or YYYY-MM-DD.");
    }
    conditions.push('v.time_in >= ? AND v.time_in < DATE_ADD(?, INTERVAL 1 DAY)');
    params.push(dateFilter, dateFilter);
  } else {
    if (fromDate) {
      if (!isValidIsoDate(fromDate)) {
        throw new HttpError(400, 'Invalid "from" date. Use YYYY-MM-DD.');
      }
      conditions.push('v.time_in >= ?');
      params.push(fromDate);
    }
    if (toDate) {
      if (!isValidIsoDate(toDate)) {
        throw new HttpError(400, 'Invalid "to" date. Use YYYY-MM-DD.');
      }
      conditions.push('v.time_in < DATE_ADD(?, INTERVAL 1 DAY)');
      params.push(toDate);
    }
  }

  const SORT_MAP = {
    time_in_desc: 'v.time_in DESC, v.id DESC',
    time_in_asc: 'v.time_in ASC, v.id ASC',
    name_asc: 'v.name ASC, v.id DESC',
    name_desc: 'v.name DESC, v.id DESC',
    status_asc: 'v.status ASC, v.time_in DESC',
  };
  const sortKey = cleanStr(query.sort || 'time_in_desc', 30);
  const orderBy = SORT_MAP[sortKey] || SORT_MAP.time_in_desc;

  return {
    whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
    orderBy,
  };
};

// Shared visitor projection
const VISITOR_SELECT_SQL = `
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
    TIMESTAMPDIFF(MINUTE, v.time_in, COALESCE(v.time_out, NOW())) AS duration_minutes,
    v.created_at,
    v.updated_at
  FROM visitors v
  LEFT JOIN hosts h ON h.id = v.host_id
`;

async function fetchVisitorById(executor, id) {
  const [rows] = await executor.execute(`${VISITOR_SELECT_SQL} WHERE v.id = ? LIMIT 1`, [id]);
  return rows[0] || null;
}

async function resolveHost(conn, hostId, hostName) {
  let resolvedHostId = hostId || null;
  let resolvedHostName = hostName || '';

  if (resolvedHostId) {
    const [hostRows] = await conn.execute(
      'SELECT id, full_name FROM hosts WHERE id = ? LIMIT 1',
      [resolvedHostId]
    );
    if (!hostRows.length) {
      throw new HttpError(400, `Host with id ${resolvedHostId} does not exist.`);
    }
    if (!resolvedHostName) resolvedHostName = hostRows[0].full_name;
  } else if (resolvedHostName) {
    const [hostRows] = await conn.execute(
      'SELECT id, full_name FROM hosts WHERE LOWER(full_name) = LOWER(?) LIMIT 1',
      [resolvedHostName]
    );
    if (hostRows.length) {
      resolvedHostId = hostRows[0].id;
      resolvedHostName = hostRows[0].full_name;
    } else {
      resolvedHostId = null;
    }
  }

  return { host_id: resolvedHostId, host_name: resolvedHostName };
}

async function fetchDashboardSummary(executor, targetDate = null) {
  const dateClause = targetDate
    ? 'v.time_in >= ? AND v.time_in < DATE_ADD(?, INTERVAL 1 DAY)'
    : 'v.time_in >= CURDATE() AND v.time_in < DATE_ADD(CURDATE(), INTERVAL 1 DAY)';
  const dateParams = targetDate ? [targetDate, targetDate] : [];

  const [[dayStats]] = await executor.execute(
    `
      SELECT
        COUNT(*) AS total_today,
        COALESCE(SUM(v.status = 'IN'), 0) AS on_site_today,
        COALESCE(SUM(v.status = 'OUT'), 0) AS checked_out_today,
        COALESCE(SUM(v.vehicle_reg IS NOT NULL AND v.vehicle_reg <> ''), 0) AS with_vehicles_today,
        ROUND(AVG(TIMESTAMPDIFF(MINUTE, v.time_in, COALESCE(v.time_out, NOW()))), 0) AS avg_duration_minutes
      FROM visitors v
      WHERE ${dateClause}
    `,
    dateParams
  );

  // Live "Currently On-Site" & "Vehicles On-Site" include overnight stays still marked IN
  const [[liveStats]] = await executor.execute(`
    SELECT
      COUNT(*) AS currently_on_site,
      COALESCE(SUM(time_in < CURDATE()), 0) AS overnight_on_site,
      COALESCE(SUM(vehicle_reg IS NOT NULL AND vehicle_reg <> ''), 0) AS vehicles_on_site
    FROM visitors
    WHERE status = 'IN'
  `);

  return {
    currently_on_site: Number(liveStats.currently_on_site || 0),
    overnight_on_site: Number(liveStats.overnight_on_site || 0),
    vehicles_on_site: Number(liveStats.vehicles_on_site || 0),
    total_today: Number(dayStats.total_today || 0),
    on_site_today: Number(dayStats.on_site_today || 0),
    checked_out_today: Number(dayStats.checked_out_today || 0),
    with_vehicles_today: Number(dayStats.with_vehicles_today || 0),
    avg_duration_minutes:
      dayStats.avg_duration_minutes !== null ? Number(dayStats.avg_duration_minutes) : 0,
  };
}

// ---------------------------------------------------------------------------
// App & Middleware
// ---------------------------------------------------------------------------
const app = express();

app.disable('x-powered-by');
app.use(
  helmet({
    // Allows local frontend on another port (e.g. Live Server :5500) to call :5000
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy:
      NODE_ENV === 'production'
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'", "'unsafe-inline'"],
              styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
              fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
              imgSrc: ["'self'", 'data:', 'blob:'],
              connectSrc: ["'self'", ...ALLOWED_ORIGINS],
            },
          }
        : false,
  })
);

app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin / curl / Postman requests with no Origin header
      if (!origin) return callback(null, true);
      if (ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new HttpError(403, `CORS blocked origin: ${origin}`));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Actor'],
    exposedHeaders: ['Content-Disposition'],
  })
);

app.use(morgan(NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '100kb' }));

// Serve frontend from ./public on http://localhost:5000
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// API Router (mounted at /api)
// ---------------------------------------------------------------------------
const api = express.Router();

// GET /api/health — Quick connectivity probe
api.get('/health', async (req, res) => {
  await pool.query('SELECT 1');
  res.json({
    success: true,
    status: 'ok',
    service: 'gatepass-api',
    timestamp: new Date().toISOString(),
  });
});

// GET /api/visitors/stats — Live KPI strip counters (registered BEFORE /:id)
api.get('/visitors/stats', async (req, res) => {
  const dateParam = cleanStr(req.query.date || '', 20);
  if (dateParam && dateParam !== 'today' && !isValidIsoDate(dateParam)) {
    throw new HttpError(400, "Invalid date parameter. Use 'today' or YYYY-MM-DD.");
  }
  const targetDate = dateParam && dateParam !== 'today' ? dateParam : null;
  const summary = await fetchDashboardSummary(pool, targetDate);

  res.json({ success: true, data: summary });
});

// GET /api/visitors/export — Download filtered log as CSV (registered BEFORE /:id)
api.get('/visitors/export', async (req, res) => {
  const shouldMask = String(req.query.mask_ids || '').toLowerCase() === 'true';
  const { whereSql, params, orderBy } = buildVisitorFilters(req.query);

  const [rows] = await pool.execute(
    `${VISITOR_SELECT_SQL} ${whereSql} ORDER BY ${orderBy} LIMIT 5000`,
    params
  );

  const headers = [
    'Pass Code',
    'Name',
    'ID Number',
    'Phone',
    'Vehicle Reg',
    'Company',
    'Purpose',
    'Host Name',
    'Host Department',
    'Badge #',
    'Time In',
    'Time Out',
    'Status',
    'Duration (mins)',
    'Notes',
  ];

  const lines = [
    headers.map(csvCell).join(','),
    ...rows.map((raw) => {
      const r = formatVisitor(raw, shouldMask);
      return [
        r.pass_code,
        r.name,
        r.id_number,
        r.phone,
        r.vehicle_reg || '',
        r.company || '',
        r.purpose,
        r.host_name,
        r.host_department || '',
        r.badge_number || '',
        r.time_in,
        r.time_out || '',
        r.status,
        r.duration_minutes,
        r.notes || '',
      ]
        .map(csvCell)
        .join(',');
    }),
  ];

  const filename = `gatepass-visitors-${makeDateStamp()}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
  res.send(`\uFEFF${lines.join('\r\n')}`); // UTF-8 BOM for clean Excel opening
});

// GET /api/visitors/code/:passCode — QR / Barcode badge lookup
api.get('/visitors/code/:passCode', async (req, res) => {
  const passCode = cleanStr(req.params.passCode, 32).toUpperCase();
  if (!passCode) throw new HttpError(400, 'Pass code is required.');

  const shouldMask = String(req.query.mask_ids || '').toLowerCase() === 'true';
  const [rows] = await pool.execute(
    `${VISITOR_SELECT_SQL} WHERE v.pass_code = ? LIMIT 1`,
    [passCode]
  );

  if (!rows.length) {
    throw new HttpError(404, `No visitor pass found for code "${passCode}".`);
  }

  res.json({ success: true, data: formatVisitor(rows[0], shouldMask) });
});

// GET /api/visitors — Search, filter, sort & paginate visitor logs
api.get('/visitors', async (req, res) => {
  const shouldMask = String(req.query.mask_ids || '').toLowerCase() === 'true';
  const rawLimit = Number.parseInt(req.query.limit, 10);
  const rawOffset = Number.parseInt(req.query.offset, 10);

  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
  const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;

  const { whereSql, params, orderBy } = buildVisitorFilters(req.query, { includeStatus: true });
  const { whereSql: tabWhereSql, params: tabParams } = buildVisitorFilters(req.query, {
    includeStatus: false,
  });

  const [[countRow]] = await pool.execute(
    `SELECT COUNT(*) AS total FROM visitors v ${whereSql}`,
    params
  );

  const [[tabRow]] = await pool.execute(
    `
      SELECT
        COUNT(*) AS all_count,
        COALESCE(SUM(v.status = 'IN'), 0) AS in_count,
        COALESCE(SUM(v.status = 'OUT'), 0) AS out_count
      FROM visitors v ${tabWhereSql}
    `,
    tabParams
  );

  // pool.query avoids MySQL binary prepared-statement LIMIT/OFFSET strictness
  const [rows] = await pool.query(
    `${VISITOR_SELECT_SQL} ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const summary = await fetchDashboardSummary(pool);

  res.json({
    success: true,
    data: rows.map((row) => formatVisitor(row, shouldMask)),
    pagination: {
      total: Number(countRow.total || 0),
      limit,
      offset,
      returned: rows.length,
    },
    tab_counts: {
      ALL: Number(tabRow.all_count || 0),
      IN: Number(tabRow.in_count || 0),
      OUT: Number(tabRow.out_count || 0),
    },
    summary,
  });
});

// GET /api/visitors/:id — Single visitor detail + recent audit trail
api.get('/visitors/:id', async (req, res) => {
  const id = parsePositiveInt(req.params.id, 'visitor id');
  const shouldMask = String(req.query.mask_ids || '').toLowerCase() === 'true';

  const visitor = await fetchVisitorById(pool, id);
  if (!visitor) throw new HttpError(404, 'Visitor record not found.');

  const [auditLogs] = await pool.execute(
    `
      SELECT id, action, actor, details, created_at
      FROM visitor_audit_logs
      WHERE visitor_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 25
    `,
    [id]
  );

  res.json({
    success: true,
    data: formatVisitor(visitor, shouldMask),
    audit_logs: auditLogs,
  });
});

// POST /api/visitors — Check in a new visitor (transactional + race-free pass_code)
api.post('/visitors', async (req, res) => {
  const input = normalizeVisitorInput(req.body, { partial: false });
  const actor = buildActor(req);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const { host_id: resolvedHostId, host_name: resolvedHostName } = await resolveHost(
      conn,
      input.host_id,
      input.host_name
    );

    // Step 1: Unique temp code guarantees collision-free insert under concurrency
    const tempCode = `TMP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

    const [insertResult] = await conn.execute(
      `
        INSERT INTO visitors
          (pass_code, name, id_number, phone, vehicle_reg, company, purpose, host_id, host_name, badge_number, notes, time_in, time_out, status)
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NULL, 'IN')
      `,
      [
        tempCode,
        input.name,
        input.id_number,
        input.phone,
        input.vehicle_reg,
        input.company,
        input.purpose,
        resolvedHostId,
        resolvedHostName,
        input.badge_number,
        input.notes,
      ]
    );

    const newId = insertResult.insertId;
    const passCode = `GP-${makeDateStamp()}-${String(newId).padStart(4, '0')}`;

    await conn.execute('UPDATE visitors SET pass_code = ? WHERE id = ?', [passCode, newId]);

    await conn.execute(
      `
        INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details)
        VALUES (?, ?, 'CHECK_IN', ?, ?)
      `,
      [
        newId,
        passCode,
        actor,
        JSON.stringify({ purpose: input.purpose, host_name: resolvedHostName }),
      ]
    );

    const created = await fetchVisitorById(conn, newId);
    const summary = await fetchDashboardSummary(conn);
    await conn.commit();

    res
      .status(201)
      .location(`/api/visitors/${newId}`)
      .json({ success: true, data: formatVisitor(created), summary });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// PATCH /api/visitors/:id/checkout — One-click sign-out (row-locked transaction)
api.patch('/visitors/:id/checkout', async (req, res) => {
  const id = parsePositiveInt(req.params.id, 'visitor id');
  const actor = buildActor(req);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existingRows] = await conn.execute(
      'SELECT id, pass_code, status, time_in FROM visitors WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!existingRows.length) {
      throw new HttpError(404, 'Visitor record not found.');
    }

    const existing = existingRows[0];
    if (existing.status === 'OUT') {
      throw new HttpError(409, 'Visitor is already signed out.');
    }

    await conn.execute(
      `
        UPDATE visitors
        SET status = 'OUT', time_out = GREATEST(time_in, NOW())
        WHERE id = ?
      `,
      [id]
    );

    const updated = await fetchVisitorById(conn, id);

    await conn.execute(
      `
        INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details)
        VALUES (?, ?, 'CHECK_OUT', ?, ?)
      `,
      [
        id,
        existing.pass_code,
        actor,
        JSON.stringify({ duration_minutes: Number(updated.duration_minutes || 0) }),
      ]
    );

    const summary = await fetchDashboardSummary(conn);
    await conn.commit();

    res.json({ success: true, data: formatVisitor(updated), summary });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// PATCH /api/visitors/:id/undo-checkout — Restore a mistakenly signed-out visitor
api.patch('/visitors/:id/undo-checkout', async (req, res) => {
  const id = parsePositiveInt(req.params.id, 'visitor id');
  const actor = buildActor(req);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existingRows] = await conn.execute(
      'SELECT id, pass_code, status, time_out FROM visitors WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!existingRows.length) {
      throw new HttpError(404, 'Visitor record not found.');
    }

    const existing = existingRows[0];
    if (existing.status === 'IN') {
      throw new HttpError(409, 'Visitor is already marked as on-site.');
    }

    await conn.execute(
      `UPDATE visitors SET status = 'IN', time_out = NULL WHERE id = ?`,
      [id]
    );

    await conn.execute(
      `
        INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details)
        VALUES (?, ?, 'UNDO_CHECKOUT', ?, ?)
      `,
      [
        id,
        existing.pass_code,
        actor,
        JSON.stringify({ previous_time_out: existing.time_out }),
      ]
    );

    const updated = await fetchVisitorById(conn, id);
    const summary = await fetchDashboardSummary(conn);
    await conn.commit();

    res.json({ success: true, data: formatVisitor(updated), summary });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// PATCH /api/visitors/:id — Update visitor details (leaves status/timestamps intact)
api.patch('/visitors/:id', async (req, res) => {
  const id = parsePositiveInt(req.params.id, 'visitor id');
  const updates = normalizeVisitorInput(req.body, { partial: true });
  const actor = buildActor(req);

  if (Object.keys(updates).length === 0) {
    throw new HttpError(400, 'Provide at least one updatable field.');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existingRows] = await conn.execute(
      'SELECT id, pass_code, host_id, host_name FROM visitors WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!existingRows.length) {
      throw new HttpError(404, 'Visitor record not found.');
    }

    if (
      Object.prototype.hasOwnProperty.call(updates, 'host_id') ||
      Object.prototype.hasOwnProperty.call(updates, 'host_name')
    ) {
      const resolved = await resolveHost(conn, updates.host_id, updates.host_name);
      updates.host_id = resolved.host_id;
      updates.host_name = resolved.host_name;
    }

    const allowedCols = [
      'name',
      'id_number',
      'phone',
      'vehicle_reg',
      'company',
      'purpose',
      'host_id',
      'host_name',
      'badge_number',
      'notes',
    ];
    const setClauses = [];
    const values = [];

    for (const col of allowedCols) {
      if (Object.prototype.hasOwnProperty.call(updates, col)) {
        setClauses.push(`${col} = ?`);
        values.push(updates[col]);
      }
    }

    values.push(id);
    await conn.execute(`UPDATE visitors SET ${setClauses.join(', ')} WHERE id = ?`, values);

    await conn.execute(
      `
        INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details)
        VALUES (?, ?, 'UPDATE', ?, ?)
      `,
      [id, existingRows[0].pass_code, actor, JSON.stringify({ updated_fields: Object.keys(updates) })]
    );

    const updated = await fetchVisitorById(conn, id);
    const summary = await fetchDashboardSummary(conn);
    await conn.commit();

    res.json({ success: true, data: formatVisitor(updated), summary });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// POST /api/visitors/:id/badge-print — Log printable badge generation in audit trail
api.post('/visitors/:id/badge-print', async (req, res) => {
  const id = parsePositiveInt(req.params.id, 'visitor id');
  const actor = buildActor(req);

  const [rows] = await pool.execute('SELECT id, pass_code FROM visitors WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) throw new HttpError(404, 'Visitor record not found.');

  await pool.execute(
    `
      INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details)
      VALUES (?, ?, 'BADGE_PRINT', ?, ?)
    `,
    [id, rows[0].pass_code, actor, JSON.stringify({ printed_at: new Date().toISOString() })]
  );

  res.status(201).json({ success: true, message: 'Badge print logged.' });
});

// DELETE /api/visitors/:id — Delete a record while preserving audit snapshot
api.delete('/visitors/:id', async (req, res) => {
  const id = parsePositiveInt(req.params.id, 'visitor id');
  const actor = buildActor(req);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, pass_code, name, status FROM visitors WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!rows.length) throw new HttpError(404, 'Visitor record not found.');

    await conn.execute(
      `
        INSERT INTO visitor_audit_logs (visitor_id, pass_code_snapshot, action, actor, details)
        VALUES (?, ?, 'DELETE', ?, ?)
      `,
      [id, rows[0].pass_code, actor, JSON.stringify({ name: rows[0].name, status: rows[0].status })]
    );

    await conn.execute('DELETE FROM visitors WHERE id = ?', [id]);
    const summary = await fetchDashboardSummary(conn);
    await conn.commit();

    res.json({ success: true, deleted_id: id, summary });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// GET /api/hosts — Autocomplete list for the "Log Visitor" modal
api.get('/hosts', async (req, res) => {
  const q = cleanStr(req.query.q || '', 80);
  const includeInactive = String(req.query.include_inactive || '').toLowerCase() === 'true';

  const clauses = [];
  const params = [];

  if (!includeInactive) {
    clauses.push('is_active = 1');
  }
  if (q) {
    const pattern = `%${escapeLike(q)}%`;
    clauses.push("(full_name LIKE ? ESCAPE '\\\\' OR department LIKE ? ESCAPE '\\\\')");
    params.push(pattern, pattern);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const [rows] = await pool.execute(
    `
      SELECT id, full_name, department, email, phone_ext, is_active
      FROM hosts
      ${whereSql}
      ORDER BY full_name ASC
      LIMIT 100
    `,
    params
  );

  res.json({ success: true, data: rows });
});

// POST /api/hosts — Add a new host
api.post('/hosts', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const fullName = cleanStr(body.full_name || body.fullName, 120);
  const department = cleanStr(body.department, 80);
  const email = cleanNullableStr(body.email, 160);
  const phoneExt = cleanNullableStr(body.phone_ext || body.phoneExt, 20);

  if (!fullName || !department) {
    throw new HttpError(400, 'full_name and department are required.');
  }

  const [result] = await pool.execute(
    `
      INSERT INTO hosts (full_name, department, email, phone_ext, is_active)
      VALUES (?, ?, ?, ?, 1)
    `,
    [fullName, department, email, phoneExt]
  );

  res.status(201).json({
    success: true,
    data: {
      id: result.insertId,
      full_name: fullName,
      department,
      email,
      phone_ext: phoneExt,
      is_active: 1,
    },
  });
});

// GET /api/purposes — Purpose options for filter bar & check-in dropdown
api.get('/purposes', async (req, res) => {
  const [rows] = await pool.execute(`
    SELECT id, name, requires_vehicle_check, color_token, sort_order
    FROM visit_purposes
    WHERE is_active = 1
    ORDER BY sort_order ASC, name ASC
  `);
  res.json({ success: true, data: rows });
});

app.use('/api', api);

// ---------------------------------------------------------------------------
// 404 & Centralized Error Handler (Express 5 compatible — no app.get('*'))
// ---------------------------------------------------------------------------
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use((err, req, res, next) => {
  // Guard against already-committed headers
  if (res.headersSent) return next(err);

  if (err instanceof HttpError) {
    return res.status(err.status).json({
      success: false,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }

  // Malformed JSON request body
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Malformed JSON body.' });
  }

  // Mapped MySQL errors
  if (err.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({ success: false, error: 'A record with that unique value already exists.' });
  }
  if (err.errno === 3819 || err.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {
    return res.status(400).json({ success: false, error: 'Database constraint check failed.' });
  }
  if (err.code === 'ER_DATA_TOO_LONG' || err.code === 'ER_BAD_NULL_ERROR' || err.code === 'ER_TRUNCATED_WRONG_VALUE') {
    return res.status(400).json({ success: false, error: 'Invalid or missing field value.' });
  }

  console.error('[Unhandled Error]', err);
  return res.status(500).json({
    success: false,
    error: NODE_ENV === 'production' ? 'Internal server error.' : err.message,
  });
});

// ---------------------------------------------------------------------------
// Startup & Graceful Shutdown
// ---------------------------------------------------------------------------
let server;

async function start() {
  try {
    await pool.query('SELECT 1');
    console.log(`[DB] Connected to MySQL database "${process.env.DB_NAME || 'gatepass_db'}"`);
  } catch (err) {
    console.error('[DB] Failed to connect to MySQL:', err.message);
    console.error('     Check .env credentials and confirm MySQL is running in Workbench.');
    process.exit(1);
  }

  server = app.listen(PORT, (err) => {
    if (err) {
      console.error(`[API] Failed to bind port ${PORT}:`, err.message);
      process.exit(1);
    }
    console.log(`[API] GatePass server running at http://localhost:${PORT}`);
    console.log(`[API] Health check: http://localhost:${PORT}/api/health`);
  });
}

async function shutdown(signal) {
  console.log(`\n[API] Received ${signal}. Closing server and MySQL pool...`);
  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pool.end();
    console.log('[API] Shutdown complete.');
    process.exit(0);
  } catch (err) {
    console.error('[API] Shutdown error:', err);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();
