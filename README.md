# GatePass - Digital Visitor & Gate Pass System

A full-stack visitor management and gate pass application built with vanilla HTML, CSS, and JavaScript on the frontend, a Node.js + Express 5 REST API backend, and MySQL 8.0+.

## Features

- **Live Dashboard & KPI Strip:** Monitor site traffic and vehicle logs with real-time counts and summary metrics.
- **Visitor Check-In & Log Management:** Record visitor details (name, ID, phone, visit purpose, and host), update entries, check visitors out, reverse check-outs, and remove records with server-side validation and error feedback.
- **Fast Search & Filtering:** Filter visitor logs directly from the dashboard.
- **Printable Visitor Badges:** Generate laminated-style printable visitor badges featuring deterministic QR codes and barcodes, with badge-print actions recorded in the audit log.
- **Automated ID Masking & Audit Trail:** Protects visitor IDs in responses and records check-ins, check-outs, and badge prints in `visitor_audit_logs`.
- **CSV Export:** Export visitor logs directly from the API via `/api/visitors/export`.
- **Host & Purpose Directories:** Manage hosts (`GET`/`POST /api/hosts`) and badge-color visit purpose categories (`GET /api/purposes`).
- **Dark Mode & Responsive UI:** Custom CSS variable-based theme supporting dark mode and mobile screens without Tailwind or Bootstrap.
- **Security Middleware:** Configured with `helmet`, `cors` origin allowlisting, `morgan` request logging, and environment-based configuration via `dotenv`.

## Tech Stack

- **Frontend:** HTML5, CSS3 (custom properties), Vanilla JavaScript
- **Backend:** Node.js (18 or 22 LTS), Express 5, `mysql2`, `cors`, `dotenv`, `helmet`, `morgan`
- **Database:** MySQL 8.0+ (compatible with MySQL Workbench)

## Screenshots

### Gatepass System Dashboard
![Inventory Dashboard](screenshots/dashboard.png.png)

### New Visitor Modal
![Add new visitor modal](screenshots/new-visitor-modal.png.png)

## Project Structure

```text
.
├── database/
│   └── schema.sql        # Database schema, reporting views, and idempotent seed data
├── public/
│   └── index.html        # Frontend UI, styles, modals, and API client
├── .env.example          # Environment variable template (safe to commit)
├── .gitignore            # Excludes .env, node_modules, and local files
├── package.json          # Dependencies and scripts
├── README.md
├── screenshots
└── server.js             # Express 5 REST API server
```

## Database Schema

Running `database/schema.sql` initializes the `gatepass_db` database with idempotent seed data (sample hosts, visit purposes, and historical visitor logs):

- **Tables:** `hosts`, `visit_purposes`, `visitors`, `visitor_audit_logs`
- **Views:** `v_todays_visitors` (daily visit logs) and `v_daily_visitor_stats` (daily visitor counts and average durations)

## Prerequisites

- Node.js 18 LTS or 22 LTS
- MySQL Server 8.0+ (and optionally MySQL Workbench)

## Setup & Local Installation

### 1. Install dependencies

From the project root directory:

```bash
npm install
```

### 2. Set up the MySQL database

Open `database/schema.sql` in **MySQL Workbench** and execute the script (or run it via the MySQL CLI):

```bash
mysql -u root -p < database/schema.sql
```

This creates `gatepass_db`, its tables, reporting views, and initial seed records.

### 3. Configure environment variables

Copy `.env.example` to `.env` and fill in your local MySQL credentials:

```bash
cp .env.example .env
```

*(On Windows PowerShell: `Copy-Item .env.example .env`)*

Set the variables in `.env`:

```env
NODE_ENV=development
PORT=5000
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=your_mysql_password
DB_NAME=gatepass_db
DB_POOL_LIMIT=10
CORS_ORIGINS=http://localhost:5000,http://localhost:5500,[http://127.0.0.1:5500](http://127.0.0.1:5500),http://localhost:3000,null
```

> Use `127.0.0.1` for `DB_HOST` to avoid local IPv6/socket connection issues.

### 4. Start the server

```bash
npm start
```

Open `http://localhost:5000` in your browser. Express serves both the frontend (`public/index.html`) and the API (`/api`).

Verify connectivity at `http://localhost:5000/api/health`.

### Running with VS Code Live Server

You can open `public/index.html` with Live Server (`http://127.0.0.1:5500/public/index.html`) as long as:

1. `server.js` is running in a terminal on port `5000`.
2. `http://127.0.0.1:5500` is included in `CORS_ORIGINS` in `.env`.
3. `resolveApiBaseUrl()` in `public/index.html` falls back to `http://localhost:5000/api` for static dev server ports (`5500`, `5501`, `5173`)—or you temporarily override it via `<meta name="api-base" content="http://localhost:5000/api" />`.

## API Reference

All endpoints are mounted under `/api`:

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Check server and database connectivity |
| `GET` | `/api/visitors` | List visitor logs (supports status/search filtering) |
| `GET` | `/api/visitors/stats` | Retrieve dashboard KPI/summary statistics |
| `GET` | `/api/visitors/export` | Export visitor logs as a CSV file |
| `GET` | `/api/visitors/code/:passCode` | Look up a visitor by pass code (for badge scanning) |
| `GET` | `/api/visitors/:id` | Get details for a single visitor record |
| `POST` | `/api/visitors` | Create a new visitor check-in |
| `PATCH` | `/api/visitors/:id` | Update visitor details (e.g., name, host, notes) |
| `PATCH` | `/api/visitors/:id/checkout` | Check a visitor out |
| `PATCH` | `/api/visitors/:id/undo-checkout` | Reverse a check-out |
| `POST` | `/api/visitors/:id/badge-print` | Record a badge print event in the audit log |
| `DELETE` | `/api/visitors/:id` | Delete a visitor record |
| `GET` | `/api/hosts` | List registered hosts |
| `POST` | `/api/hosts` | Register a new host |
| `GET` | `/api/purposes` | List visit purpose categories |

## Configuration Override (Frontend)

By default, `public/index.html` dynamically resolves the API URL:

- If `window.GATEPASS_API_URL` is defined, it uses that URL.
- If `<meta name="api-base" content="..." />` is non-empty, it uses that value.
- If served over HTTP(S) from a static dev server port (`5500`, `5501`, `5173`) or non-HTTP protocol, it falls back to `http://localhost:5000/api`.
- Otherwise (e.g., `http://localhost:5000` or a deployed domain), it uses `${window.location.origin}/api`.

## Deployment Notes

- Leave `<meta name="api-base" content="" />` empty when Express serves `public/` on the same domain.
- Set `NODE_ENV=production` in your host environment so `helmet` enforces its default Content Security Policy.
- Restrict `CORS_ORIGINS` to your deployed frontend origin(s) and remove `null` and localhost/Live Server entries in production.