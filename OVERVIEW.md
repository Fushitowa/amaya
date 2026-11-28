# AMAYA — System Overview & Technical Analysis

> A read of the whole repository through three lenses: **Software Architect**, **Software Developer**, and **Product Manager**.
>
> Companion documents: [README.md](README.md) (feature showcase / capstone framing) · [CHANGELOG.md](CHANGELOG.md) (release ledger) · [docs/](docs/) (audits, plans, defense notes).
> This document is the *analysis*; the README is the *pitch*. Where the two disagree on counts, this document reflects the code as it stands today.

---

## Table of contents

1. [What this system is](#1-what-this-system-is)
2. [At a glance](#2-at-a-glance)
3. [Architect's view](#3-architects-view)
   - [3.1 System topology](#31-system-topology)
   - [3.2 Runtime & process lifecycle](#32-runtime--process-lifecycle)
   - [3.3 Layering and module map](#33-layering-and-module-map)
   - [3.4 Data model](#34-data-model)
   - [3.5 The ledger is the spine](#35-the-ledger-is-the-spine)
   - [3.6 Cross-cutting concerns](#36-cross-cutting-concerns)
   - [3.7 Scalability assessment](#37-scalability-assessment)
4. [Developer's view](#4-developers-view)
   - [4.1 Repository layout](#41-repository-layout)
   - [4.2 Backend anatomy](#42-backend-anatomy)
   - [4.3 Request lifecycle](#43-request-lifecycle)
   - [4.4 Frontend anatomy](#44-frontend-anatomy)
   - [4.5 The shared domain layer](#45-the-shared-domain-layer)
   - [4.6 Conventions that are actually followed](#46-conventions-that-are-actually-followed)
   - [4.7 Testing strategy](#47-testing-strategy)
   - [4.8 Local workflows](#48-local-workflows)
   - [4.9 Maintainability hotspots](#49-maintainability-hotspots)
5. [Product manager's view](#5-product-managers-view)
   - [5.1 Users and jobs to be done](#51-users-and-jobs-to-be-done)
   - [5.2 Feature map](#52-feature-map)
   - [5.3 Core user journeys](#53-core-user-journeys)
   - [5.4 Policy encoded as guardrails](#54-policy-encoded-as-guardrails)
   - [5.5 Product gaps and risks](#55-product-gaps-and-risks)
6. [Findings and recommendations](#6-findings-and-recommendations)
7. [Open questions](#7-open-questions)
8. [Appendices](#8-appendices)

---

## 1. What this system is

AMAYA is a **single-store point-of-sale and back-office system for a Philippine café** ("Amaya's Drinks and Bites"). It runs entirely on one Windows PC behind the counter: XAMPP MariaDB, a Node/Express API, and two Vite-built React apps, all started from a Python desktop control panel.

What separates it from a generic POS tutorial project is that **selling a drink is an accounting event, not just a row in an orders table**. One checkout atomically:

- validates the recipe and converts culinary units to stock units,
- locks and decrements ingredient inventory,
- snapshots per-ingredient unit costs onto the order line,
- and posts two balanced double-entry journal entries (revenue + COGS) into a permanent, append-only ledger.

Everything downstream — P&L, balance sheet, cash flow, drawer reconciliation, food-cost variance, payroll, period close — reads from that ledger rather than recomputing from orders. That single decision is the system's defining architectural property, and most of the complexity in this repository exists to protect it.

---

## 2. At a glance

| Dimension | Value |
| :--- | :--- |
| **Domain** | Café POS + inventory + full double-entry accounting + payroll |
| **Deployment** | Single-machine, offline-first, LAN-accessible (no cloud, no CI) |
| **Frontend** | React 19.2 · React Router 7.18 · Vite 8.2 · lucide-react · plain CSS |
| **Backend** | Node.js (ESM) · Express 5.1 · mysql2 3.14 · helmet · cors · express-rate-limit · bcryptjs · jsonwebtoken |
| **Database** | MariaDB/MySQL (XAMPP), InnoDB, `utf8mb4_unicode_ci`, session TZ `+08:00`, strict `sql_mode` |
| **Desktop tooling** | Python 3 / Tkinter control panel (3,813 LOC) + `.bat` launcher |
| **API surface** | 138 route handlers across 15 routers |
| **Schema** | 37 tables · 60 migration files · 58 registered in the ordered migration list |
| **Chart of accounts** | 52 seeded GL account codes (1xxx assets → 6xxx expenses) |
| **Code size** | API 17.8k LOC · Frontend 34.3k LOC JS/JSX · CSS 57.3k LOC · Shared 2.1k LOC · Tests 17.4k LOC |
| **Tests** | 45 test files, ~305 cases, DB-backed integration tests against a `*_test` schema |
| **History** | 124 commits on `main`; feature work still uncommitted in the working tree |

> **Working-tree note.** At the time of this analysis the repo has uncommitted changes: migration `056_order_station_and_shift_gate_on.sql`, `src/utils/code128.js` and `tests/receiptBarcode.test.js` are untracked, and 12 files are modified (receipt barcode, station name on orders, shift gate default-on). The analysis below describes the working tree, not `HEAD`.

---

## 3. Architect's view

### 3.1 System topology

Three processes plus a database, supervised by a desktop GUI. Nothing leaves the machine except one optional outbound call to an external AI decision service.

```mermaid
graph TB
    subgraph Desktop["Store PC — Windows"]
        CP["Amaya Control Panel<br/>Python / Tkinter<br/>start · stop · backup · migrate"]

        subgraph Web["Browser-served apps"]
            CUST["Customer Showcase<br/>Vite mode=customer<br/>:5173"]
            PORTAL["Staff POS + Admin Portal<br/>Vite mode=portal<br/>:5174"]
        end

        API["Express 5 REST API<br/>:3001<br/>helmet · cors · rate-limit"]
        DB[("MariaDB / XAMPP<br/>:3306<br/>InnoDB · utf8mb4")]
        FS["Local filesystem<br/>database/backups/<br/>mysqldump + catalog vault"]
    end

    LAN["Other devices on the store LAN<br/>192.168.x · 10.x · 172.16-31.x"]
    TS["TypeSafe System One 'Jev'<br/>api.typesafe.ai — optional"]

    CP -->|spawns and supervises| API
    CP -->|spawns| CUST
    CP -->|spawns| PORTAL
    CP -->|Windows service or mysqld| DB
    CP -->|npm run db:backup / db:migrate| FS

    CUST -->|"/api proxy"| API
    PORTAL -->|"/api proxy + Bearer JWT"| API
    LAN -.->|CORS allow-list regex| API
    API -->|pooled, 10 connections| DB
    API -.->|5s timeout, admin-only| TS
    API -->|mysqldump| FS
```

**Architectural character:** a **modular monolith**. One deployable API, one database, clear internal module seams (routes → services → utils → shared), no network boundaries between domains. For a single store with one till, this is the correct trade: distributed transactions would be pure cost here, and the ledger's integrity depends on single-database ACID semantics.

### 3.2 Runtime & process lifecycle

The control panel is not a convenience wrapper — it is the operational supervisor, and several production-safety behaviours live only there.

```mermaid
stateDiagram-v2
    [*] --> Idle: Start_Amaya_Control_Panel.bat
    Idle --> CheckPrereqs: Start All
    CheckPrereqs --> StartDB: Node, .env, ports verified
    CheckPrereqs --> Idle: prerequisite missing

    StartDB --> DBUp: mysqld or Windows service 'mysql'
    DBUp --> Backup: daily check, every 30 min
    Backup --> DBUp: verified dump written or skipped

    DBUp --> Migrate: 'Update the database'
    Migrate --> DBUp: advisory lock, backup first, abort if backup fails

    DBUp --> StartAPI: health gate on /api/health
    StartAPI --> Running: API reports ok
    Running --> Running: background monitors every 60s

    Running --> Draining: Stop All
    Draining --> CleanShutdown: mysqladmin shutdown, wait up to 180s
    CleanShutdown --> [*]

    note right of CleanShutdown
        Never taskkill mysqld.
        A forced kill once corrupted
        product_ingredients — see
        docs/FUTURE_PROOFING_AUDIT_TRACKER.md
    end note
```

Inside the API process, `server.js` runs a 60-second unref'd interval driving two background monitors: **inventory inactivity alerts** and **30-day archive auto-purge**. Both are idempotent and tolerate failure; neither blocks request handling.

**Startup safety:** `findPendingMigrations()` compares `migrationList.js` against the `schema_migrations` table on boot and warns loudly. The global error handler converts MySQL errnos `1054`/`1146` (unknown column / unknown table) into a `503 DB_UPDATE_REQUIRED` with a plain-language message — "code newer than database" never surfaces as an opaque 500. This is an unusually thoughtful piece of operational design for a project this size.

### 3.3 Layering and module map

```mermaid
graph TD
    subgraph FE["Frontend — src/"]
        PAGES["pages/<br/>admin · staff · public"]
        COMP["components/<br/>modals, panels, bars"]
        CTX["context/<br/>Auth · Business · Menu · Orders · Inventory · Sidebar · Theme"]
        FEUTIL["utils/<br/>api.js · costing · formatting · code128"]
    end

    subgraph SH["shared/ — isomorphic domain rules"]
        UNITS["units.js<br/>mass / volume / count conversion"]
        COST["costing.js · costTargets.js"]
        PAY["payrollComputation.js · payrollRates.js"]
        MISC["manilaDate · drawerThresholds · utilityBills<br/>restockSuggestion · wasteMeasurement · expenseNavigation"]
    end

    subgraph BE["Backend — api/src/"]
        ROUTES["routes/ — 15 routers, 138 handlers<br/>HTTP shape, validation, authz"]
        SERVICES["services/<br/>orders · inventory movements · reports<br/>finances · labor · ingredient cost flow"]
        UTILS["utils/<br/>ledgerService · validation · fieldCrypto<br/>drawerCash · migrationStatus · verifiedWrite"]
        MW["middleware/auth.js<br/>JWT · requireRole · optionalAuth"]
        DATA["database.js — pool, TZ, strict sql_mode"]
    end

    DB[("MariaDB")]
    OPS["Operational scripts<br/>migrate · backup-db · catalog-vault<br/>account-manager · create-user · backfillLedger"]

    PAGES --> COMP --> CTX --> FEUTIL
    FEUTIL -->|"fetch /api"| ROUTES
    CTX --> SH
    PAGES --> SH

    ROUTES --> MW
    ROUTES --> SERVICES --> UTILS --> DATA --> DB
    ROUTES --> UTILS
    UTILS --> SH
    SERVICES --> SH
    OPS --> DATA
```

**The `shared/` folder is the keystone.** It holds pure, dependency-free domain rules imported by *both* the browser and the API via relative paths (`../../../shared/units.js` from the API). A unit conversion, a food-cost target bound, a drawer-variance threshold, or a Philippine payroll rate table is defined exactly once and cannot drift between the price preview the admin sees and the COGS the server posts. This is the single highest-leverage structural decision in the codebase after the ledger.

The trade-off: `api/` is a separate npm package whose source reaches *outside* its own package root. It cannot be copied or containerised independently of the repo. Acceptable today; a real constraint the moment anyone tries to deploy the API on its own.

### 3.4 Data model

37 tables in five clusters. Shown here as domains rather than one unreadable diagram.

**Catalog, inventory and orders — the operational core:**

```mermaid
erDiagram
    users ||--o{ orders : "created_by"
    users ||--o{ cashier_sessions : "opens"
    cashier_sessions ||--o{ orders : "session_id"
    cashier_sessions ||--o{ inventory_movements : "session_id"

    menu_categories ||--o{ menu_products : groups
    menu_products ||--o{ product_sizes : "has sizes"
    menu_products ||--o{ product_addons : "has add-ons"
    menu_products ||--o{ product_ingredients : "base recipe"
    product_sizes ||--o{ product_size_ingredients : "size recipe overrides base"

    inventory_categories ||--o{ inventory_items : classifies
    inventory_items ||--o{ product_ingredients : "consumed by"
    inventory_items ||--o{ product_size_ingredients : "consumed by"
    inventory_items ||--o{ product_addons : "add-on draws from"
    inventory_items ||--o{ inventory_movements : "audited by"

    orders ||--o{ order_items : contains
    orders ||--o{ order_status_events : "status timeline"
    orders ||--o{ order_inventory_consumptions : "ingredient draw"
    order_items ||--o{ order_item_addons : "chosen add-ons"
    order_items ||--o{ order_item_reversals : "partial reverts"
```

**Finance, payroll and governance:**

```mermaid
erDiagram
    chart_of_accounts ||--o{ journal_entry_lines : "posted to"
    journal_entries ||--o{ journal_entry_lines : "balanced lines"
    journal_entries ||--o| journal_entries : "reverses_entry_id"
    orders ||--o{ journal_entries : "order_id"
    cashier_sessions ||--o{ journal_entries : "session_id"
    inventory_movements ||--o{ journal_entries : "inventory_movement_id"
    financial_payables ||--o{ journal_entries : "payable_id"

    period_closures ||--|| journal_entries : "locks a month"
    expense_budgets }o--|| chart_of_accounts : "budget per category"
    utility_bills ||--o{ utility_bill_parts : "split by service days"

    employees ||--o{ employee_pay_rates : "rate history"
    employees ||--o{ payroll_lines : "paid in"
    payroll_runs ||--o{ payroll_lines : "cut-off batch"
    users ||--o| employees : "optional login link"

    store_daily_asset_snapshots }o--|| users : "opened / closed by"
```

Schema qualities worth naming:

| Property | Where | Why it matters |
| :--- | :--- | :--- |
| **Snapshot columns everywhere** | `product_name_snapshot`, `unit_cost_snapshot`, `actor_name_snapshot`, `item_name_snapshot` | History stays true after a product is renamed, repriced, or archived. Reports never retro-change. |
| **Append-only ledger** | `journal_entries` + `journal_entry_lines`, `ON DELETE RESTRICT` | No edit, no delete. Corrections are linked reversal entries. This is what makes the audit trail defensible. |
| **Idempotency keys** | `uq_je_idempotency_key`, `orders.client_request_id`, actor-scoped waste keys | A double-tapped button or a retried request cannot double-post money or stock. |
| **4- and 6-decimal precision** | `DECIMAL(12,4)` unit costs, `DECIMAL(16,6)` waste quantities | Sub-centavo ingredient costs do not round-drift across thousands of orders. |
| **Soft delete + audit** | `is_archived`, `archive_audit_logs`, 30-day purge | Mistakes are recoverable; deletions are recorded. |
| **CHECK constraints as policy** | `chk_business_settings_target_food_cost`, `chk_employees_divisor`, `chk_jel_non_negative` | Business rules survive even if application code is bypassed. |
| **Idempotent DDL** | `information_schema` guards + `PREPARE/EXECUTE` in most migrations | Re-running a migration on a drifted database repairs rather than explodes. |

**Migration design.** 60 SQL files, 58 registered in `api/src/migrationList.js` — the order of that array, not the filename, is the source of truth (note `009_replace…` runs before `009_archive…`). `migrate.js` takes a MySQL advisory lock (`GET_LOCK('amaya_migrations', 30)`) so two runners can never race, rewrites `utf8mb4_0900_ai_ci` → `utf8mb4_unicode_ci` on the fly for MariaDB compatibility, and refuses to run registered destructive resets against live confirmed data without an explicit `--allow-destructive` flag. Two files (`002_expand_images…`, `021_inventory_item_image…`) are deliberately unregistered legacy, reconciled by `025`.

### 3.5 The ledger is the spine

Every money-moving operation in the system funnels through one function: `postBalancedEntry()` in `api/src/utils/ledgerService.js`. It is the chokepoint where correctness is enforced.

```mermaid
flowchart TD
    subgraph Sources["Operations that move money"]
        S1["Order checkout"]
        S2["Order void / item revert"]
        S3["Inventory restock"]
        S4["Waste log"]
        S5["Internal store use"]
        S6["Shift close variance"]
        S7["Expense record"]
        S8["Payroll run approve / pay"]
        S9["Utility bill"]
        S10["Depreciation · income tax · payables"]
    end

    PBE{{"postBalancedEntry()"}}

    subgraph Gates["Invariants enforced on every post"]
        G1["≥ 2 non-zero lines"]
        G2["ΣDR and ΣCR agree<br/>within 0.005"]
        G3["Idempotency key not already used"]
        G4["Period not closed — assertPeriodOpen"]
        G5["Every account_code active in COA"]
        G6["2 dp exactly — sub-centavo rejected"]
    end

    JE[("journal_entries<br/>+ journal_entry_lines<br/>append-only")]
    VIEW["view_account_balances<br/>DR−CR by normal balance"]

    subgraph Reports["Everything downstream reads the ledger"]
        R1["Profit & Loss — USAR + classic"]
        R2["Balance Sheet — A = L + E"]
        R3["Cash Flow — operating / investing / financing"]
        R4["Trial Balance"]
        R5["Daily reconciliation · drawer history"]
        R6["Expense budgets · cost ratios"]
    end

    S1 & S2 & S3 & S4 & S5 & S6 & S7 & S8 & S9 & S10 --> PBE
    PBE --> G1 --> G2 --> G3 --> G4 --> G5 --> G6 --> JE
    JE --> VIEW --> R1 & R2 & R3 & R4 & R5 & R6
```

**Classification is data, not code.** `chart_of_accounts.report_section` and `.expense_group` drive `summarizeIncomeStatementLines()`, which produces *two* simultaneous views of the same numbers: the classic waterfall (Net Sales → COGS → Gross Profit → OPEX → EBITDA → Net Income) and the restaurant-industry **USAR** view (Labor → Prime Cost → Controllable Income → Occupancy). Adding an expense account changes the P&L without touching reporting code. This is the right seam, and it is rare to see it drawn correctly.

**Reversal is proportional and partial-aware.** `buildRemainingReversalLines()` nets the original entry against every prior partial reversal before emitting new lines, so reverting 2 of 5 items twice can never over-credit. Prior spoilage postings are explicitly offset so a later full void does not restore inventory that was already written off.

### 3.6 Cross-cutting concerns

| Concern | Implementation | Assessment |
| :--- | :--- | :--- |
| **AuthN** | HS256 JWT, 8h expiry, pinned `issuer`/`audience`/`algorithms`; secret rejected if < 32 chars, repeated-char, or still the placeholder | Solid. Algorithm pinning blocks `alg:none`. |
| **Session revocation** | `users.token_version` claim re-checked against the DB on *every* request | Instant logout-everywhere on password change. Costs one query per request — fine at this scale. |
| **AuthZ** | `requireRole("admin"|"staff")` per handler, server-side; `optionalAuth` degrades public endpoints | Enforced at the API, not just hidden in the UI. Settings responses are *field-filtered* by role — staff never receive `targetFoodCost`. |
| **Concurrency** | Pessimistic `SELECT … FOR UPDATE` on products, inventory, sessions, and account `1010`; deterministic ID-sorted lock ordering | Lock ordering by sorted ID is the correct deadlock-avoidance discipline and is applied consistently. |
| **Idempotency** | `clientRequestId` → unique keys; ledger `idempotency_key`; `ER_DUP_ENTRY` caught and replayed as a 200 | Covers the real failure mode: a cashier double-tapping on a laggy screen. |
| **Input validation** | Central `validation.js`; strict numeric parsing that rejects `"12abc"`; parameterised queries throughout; LIKE-wildcard escaping | No string-concatenated SQL found anywhere in `api/src`. |
| **Rate limiting** | Per-route limiters on login, cashier switch, password change, item revert, decisions, CSV export | Targeted rather than blanket — correct choice for a till that must stay responsive. |
| **Encryption at rest** | AES-256-GCM for employee SSS/PhilHealth/Pag-IBIG/TIN via `fieldCrypto.js`; only `•••• 1234` masks ever reach the browser | Data Privacy Act-aware. Key derives from `JWT_SECRET` via HKDF when `PAYROLL_DATA_KEY` is unset — convenient, but couples two secrets. |
| **Backups** | `backup-db.js`: `mysqldump --single-transaction` to a `.tmp`, verified for the `-- Dump completed` trailer, then renamed; rotation per reason; password via `MYSQL_PWD` | Verify-before-rename is exactly right. Backups are local-disk only. |
| **Write durability** | `verifiedWrite.js`: write → `fsync` → read back → verify row counts → rename | Used before the catalog vault wipes data. Genuinely defensive. |
| **Period integrity** | `period_closures` + `assertPeriodOpen()` on every ledger post | Closed months are immutable; corrections post to the open month. |
| **Error surfacing** | `isSchemaBehindError()` → 503 with a fix instruction; 5xx details never leaked to clients | Operator-friendly without being leaky. |

### 3.7 Scalability assessment

**What this architecture supports well**

- One store, several terminals on the LAN, thousands of orders per day. Pool of 10 connections, indexed hot paths (`041`, `042`), and short transactions.
- Growth in *financial* complexity. New accounts, expense groups, report sections and entry types are additive and data-driven.
- Growth in *catalog* complexity. Size-specific recipes, add-ons, unit conversions and costing all generalise.

**Where it breaks, in the order it will break**

```mermaid
graph LR
    A["Today<br/>1 store · 1 DB · LAN"] --> B["Limit 1: single machine<br/>PC dies = store stops"]
    B --> C["Limit 2: polling<br/>15s / 30s intervals × N terminals"]
    C --> D["Limit 3: no tenancy<br/>no branch_id anywhere"]
    D --> E["Limit 4: ledger growth<br/>view_account_balances scans all lines"]
    E --> F["Limit 5: single bundle<br/>1.1 MB JS · 980 KB CSS, no splitting"]
```

1. **Single point of failure.** No replica, no off-machine backup. Mitigated by verified dumps and a recovery runbook, not by redundancy. *This is the top operational risk.*
2. **Polling, not push.** Orders refresh every 15s, menu/inventory every 30s, notifications every 12s. Each open terminal is a steady query load, and the kitchen queue is up to 15 seconds stale. SSE or WebSockets would cut both.
3. **No multi-tenancy.** There is no `branch_id`. A second location means a second installation and manual consolidation. Retrofitting tenancy across 37 tables and 52 accounts would be a major project — worth deciding *before* the business opens a second store, not after.
4. **Unbounded ledger aggregation.** `view_account_balances` aggregates all journal lines with no date bound. Fine at thousands of entries; it degrades linearly forever. Period-close already exists — materialising closed-month balances into opening balances is the natural fix and the schema is ready for it.
5. **Monolithic bundle.** `App.jsx` statically imports both `CustomerApp` and `PortalApp`. Vite's define-replacement of `import.meta.env.MODE` dead-code-eliminates the *JavaScript* (customer 292 KB vs portal 1,140 KB), but **CSS is collected before tree-shaking, so both builds emit byte-identical 980 KB stylesheets**. The public customer site downloads the entire admin portal's CSS. Verified: `dist/customer/assets/index-*.css` and `dist/portal/assets/index-*.css` have the same MD5.

---

## 4. Developer's view

### 4.1 Repository layout

```text
AMAYA/
├── api/                          # Express 5 API — its own npm package
│   ├── src/
│   │   ├── routes/               # 15 routers, 138 handlers (HTTP shape + authz)
│   │   ├── services/             # 6 services (multi-step domain workflows)
│   │   ├── utils/                # ledgerService, validation, fieldCrypto, drawerCash, …
│   │   ├── middleware/auth.js    # JWT, requireRole, optionalAuth, httpError
│   │   ├── scripts/              # backfillLedger.js
│   │   ├── database.js           # pool, +08:00, STRICT_TRANS_TABLES
│   │   ├── migrate.js            # advisory-locked sequential runner
│   │   ├── migrationList.js      # ORDERED source of truth (58 entries)
│   │   ├── server.js             # app wiring, limiters, monitors, shutdown
│   │   ├── backup-db.js          # verified mysqldump + rotation
│   │   ├── catalog-vault.js      # snapshot / archive-and-clean
│   │   ├── account-manager.js    # cashier CRUD (CLI)
│   │   └── create-user.js        # provision admin / staff (CLI)
│   └── .env                      # DB creds, JWT_SECRET, PAYROLL_DATA_KEY  (gitignored)
├── shared/                       # 10 pure modules imported by BOTH tiers
├── database/migrations/          # 60 .sql files
├── src/                          # React 19 frontend (both apps, one entry)
│   ├── apps/                     # CustomerApp.jsx · PortalApp.jsx
│   ├── pages/{admin,staff,public}
│   ├── components/               # + components/admin/{finances,inventory,menu,reports}
│   ├── context/                  # 7 providers
│   ├── hooks/ · utils/ · config/
│   └── assets/css/               # 57k LOC, mirrors the page tree
├── tests/                        # 45 *.test.js, node:test, DB-backed
│   └── helpers/                  # testServer.js, loadEnv.js (refuses non-_test DB)
├── scripts/
│   ├── amaya_control_panel.py    # 3,813 LOC Tkinter supervisor
│   ├── run-tests.mjs             # discovers tests/*.test.js, --test-concurrency=1
│   └── generate_documentation_with_images.py
├── docs/                         # audits, plans, defense Q&A, 10 PNG diagrams
└── dist/{customer,portal}/        # Vite output (gitignored)
```

### 4.2 Backend anatomy

The backend follows a consistent four-tier discipline:

| Tier | Responsibility | Rule observed |
| :--- | :--- | :--- |
| `routes/` | Parse, validate, authorise, shape the response | Throws `httpError(status, message)`; never formats SQL by hand for complex flows |
| `services/` | Multi-step domain workflows that own a transaction | e.g. `ordersReversalService.executeVoidOrder()`, `inventoryMovementService.executeLogWaste()` |
| `utils/` | Single-purpose, reusable, mostly pure | `ledgerService`, `validation`, `drawerCash`, `fieldCrypto`, `migrationStatus` |
| `shared/` | Domain rules with zero I/O, usable in a browser | `units`, `costing`, `payrollComputation`, `manilaDate` |

**Router inventory**

| Router | Handlers | Mount | Notes |
| :--- | ---: | :--- | :--- |
| `finances.js` | 26 | `/api/finances` | Largest file (2,246 LOC). Mounts `utilityBills` at `/utility-bills`. |
| `inventory.js` | 19 | `/api/inventory` | Items, categories, movements, waste, restock, internal use |
| `payrollRuns.js` | 15 | via `payroll.js` | Runs, lines, approve/pay/void, 13th month, owner pay |
| `orders.js` | 11 | `/api/orders` | Checkout, status, payment, void, item revert |
| `reports.js` | 10 | `/api/reports` | Financial summary, staff performance, CSV export |
| `payroll.js` | 10 | `/api/payroll` | `router.use(requireAuth, requireRole("admin"))` — blanket gate |
| `auth.js` | 10 | `/api/auth` | Login, switch-cashier, cashier admin |
| `menu.js` | 9 | `/api/menu` | `optionalAuth` on reads — public menu works signed-out |
| `sessions.js` | 6 | `/api/sessions` | Shift open/close, drawer book |
| `notifications.js` | 6 | `/api/notifications` | Persistent alerts |
| `utilityBills.js` | 6 | `/api/finances/utility-bills` | Service-period accrual |
| `archive.js` | 4 | `/api/archive` | 30-day trash + restore |
| `settings.js` | 2 | `/api/settings` | Role-filtered response, `private, no-store` |
| `decisions.js` | 2 | `/api/decisions` | External AI triage (admin-only, 5s timeout) |
| `media.js` | 2 | `/api/media` | Image passthrough for `menu/:id`, `inventory/:id` |

### 4.3 Request lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant V as Vite proxy / static
    participant H as helmet + cors
    participant R as rate limiter
    participant P as JSON parser
    participant A as requireAuth
    participant Z as requireRole
    participant Rt as Route handler
    participant S as Service
    participant L as ledgerService
    participant D as MariaDB

    B->>V: fetch /api/... + Bearer JWT
    V->>H: proxy to :3001
    H->>R: security headers, CORS allow-list
    R->>P: per-route window check
    Note over P: 9 MB for /menu and /inventory<br/>1 MB everywhere else
    P->>A: verify HS256, iss, aud
    A->>D: SELECT user — is_active, token_version
    D-->>A: row
    A->>Z: request.authUser attached
    Z->>Rt: role allowed
    Rt->>S: validated input
    S->>D: BEGIN
    S->>D: SELECT ... FOR UPDATE (sorted IDs)
    S->>D: INSERT / UPDATE domain rows
    S->>L: postBalancedEntry(...)
    L->>D: balance check, idempotency, period gate, INSERT
    S->>D: COMMIT
    S-->>Rt: result
    Rt-->>B: JSON

    rect rgb(252, 238, 238)
        Note over Rt,B: Error path
        Rt-->>B: errno 1054/1146 → 503 DB_UPDATE_REQUIRED
        Rt-->>B: httpError(4xx) → message passed through
        Rt-->>B: 5xx → logged server-side, generic message to client
    end
```

### 4.4 Frontend anatomy

**One entry, two applications.** `main.jsx` branches on `import.meta.env.MODE` for the provider tree, and `App.jsx` branches again for the router. The customer app gets only `Theme → Business → Menu`; the portal gets the full stack:

```mermaid
graph TD
    MAIN["main.jsx<br/>MODE === 'portal'?"]

    MAIN -->|portal| PA["AuthProvider"]
    PA --> PT["ThemeProvider"] --> PB["BusinessProvider"] --> PO["OrdersProvider"] --> PM["MenuProvider"] --> PI["InventoryProvider"] --> APP1["App → PortalApp"]

    MAIN -->|customer| CT["ThemeProvider"] --> CB["BusinessProvider"] --> CM["MenuProvider"] --> APP2["App → CustomerApp"]

    APP1 --> SP["SidebarProvider + BrowserRouter"]
    SP --> RA1["RequireAuth roles=['staff']<br/>+ ErrorBoundary"]
    SP --> RA2["RequireAuth roles=['admin']<br/>+ ErrorBoundary"]
    RA1 --> SR["/staff/menu · orders · dashboard<br/>receipt · quantity · settings · expenses/new"]
    RA2 --> AR["/admin · inventory · menu · categories<br/>reports · finances · expenses-payroll<br/>archive · notifications · settings"]

    APP2 --> CR["/ · /menu · /about · /contact"]
```

**State strategy.** Seven Context providers, no Redux/Zustand/React Query. Each domain provider owns fetch + cache + polling and exposes a memoised value object. `apiRequest()` in `utils/api.js` is the single HTTP seam: it injects the Bearer token from `sessionStorage`, normalises `/api` prefixes, and on a 401 clears the token and dispatches a global `amaya:unauthorized` event that `AuthContext` listens for. Cross-cutting signals use `CustomEvent` on `window` (`amaya:session-changed`, `amaya:settings-updated`) — a lightweight event bus that avoids prop-drilling.

**Security touches in the client.** Token lives in `sessionStorage` (cleared on tab close, not shared across tabs). An idle-lock timer (default 15 min, configurable 0–240) auto-logs-out on inactivity. `RequireAuth` renders a loading state until `authReady`, so a refresh never flashes the login page before the session is validated.

**Routing guards are defence in depth, not the defence.** `RequireAuth` redirects by role, but every protected endpoint re-checks `requireRole` server-side. Typing `/admin/finances` as staff yields a redirect in the UI *and* 403s from the API.

### 4.5 The shared domain layer

| Module | Owns | Used by |
| :--- | :--- | :--- |
| `units.js` | Mass/volume/count conversion tables + canonical names, `round2`/`round6` | Recipes, waste, restock, costing, both tiers |
| `costing.js` | Line cost, recipe COGS, margin, food-cost %, suggested price | Menu builder preview **and** server-side checkout |
| `costTargets.js` | Labor/utilities/occupancy target bounds, `PRIME_COST_GOAL = 0.60` | Settings validation, cost-ratio tiles |
| `payrollComputation.js` + `payrollRates.js` | PH statutory tables (SSS, PhilHealth, Pag-IBIG, BIR TRAIN), year-keyed | Payroll runs, payslips |
| `manilaDate.js` | `Asia/Manila` date strings, calendar-accurate ISO validation | Everything date-bounded |
| `drawerThresholds.js` | Over/short limits + pattern detection | Shift close grading, finance labels |
| `utilityBills.js` | Day-proportional service-period splitting, estimates | Utility accrual |
| `restockSuggestion.js` | Usage-velocity restock urgency | Reports, inventory alerts |
| `wasteMeasurement.js` | Waste reasons, measurement methods, strict numeric parsing | Waste logging |
| `expenseNavigation.js` | USAR category tree → account codes | Sidebar, budget board, expense pages |

`shared/payrollRates.js` deserves special mention: rate tables are **keyed by effective year** and a run selects the newest table at or before its period end. When SSS changes its contribution schedule, you add a `2027:` block — historical payslips keep recomputing correctly. That is the right shape for regulatory data.

### 4.6 Conventions that are actually followed

Verified by reading, not assumed:

- **ESM everywhere** (`"type": "module"` in both packages), `.js`/`.jsx` extensions always explicit in imports.
- **No `TODO`/`FIXME`/`HACK` markers** in first-party source. The audit tracker in `docs/` serves that role instead — findings get IDs (F1–F18), owners, fixes, regression tests, and commit hashes.
- **Comments explain *why*, not *what*.** Representative: *"Strict mode makes MariaDB reject out-of-range numbers … XAMPP's default sql_mode is not strict"*; *"A recount difference is inventory shrinkage / overage (6031), never owner capital or logged waste."*
- **User-facing error messages are plain language with a next action** — "Open a cashier shift before placing orders (Shift Gate is active in Settings)", not "409 Conflict".
- **Parameterised SQL, always.** Dynamic `IN (…)` lists are built from generated `?` placeholders, never interpolated values.
- **Snapshot-on-write** for anything that will be read back as history.
- **CSS mirrors the page tree** (`assets/css/admin/AdminReport.css` ↔ `pages/admin/AdminReport.jsx`), imported per-component.

### 4.7 Testing strategy

```mermaid
graph LR
    subgraph Harness
        RT["scripts/run-tests.mjs<br/>discover tests/*.test.js<br/>node --test --test-concurrency=1"]
        LE["helpers/loadEnv.js<br/>forces DB_NAME to *_test<br/>THROWS on 'amaya'"]
        TS["helpers/testServer.js<br/>real Express app on an ephemeral port<br/>+ createCleanupTracker()"]
    end

    subgraph Suites["45 files · ~305 cases"]
        F["Finance — 12 files<br/>double-entry integrity, PIN gate + lockout,<br/>period close, drawer, export, money gaps"]
        O["Orders & cashiering — 6 files<br/>attribution, sessions, void, revert grace"]
        I["Inventory — 7 files<br/>stock boundary, waste, cost flow, restock"]
        M["Menu & catalog — 5 files<br/>cup rules, size recipes, edit-form safety"]
        P["Payroll — 4 files"]
        X["Platform — 11 files<br/>strict mode, migrations, verified write, barcode"]
    end

    RT --> LE --> TS --> F & O & I & M & P & X
```

**Strengths.** These are genuine integration tests: a real Express app, a real MariaDB schema, real transactions. `doubleEntryFinancialIntegrity.test.js` and `incomeStatementPhase2.test.js` assert ledger parity under **12× concurrent pool stress** — exactly the class of bug (self-deadlock, lost update, double-post) that unit tests with mocks never catch. The `loadEnv.js` guard that *refuses to run against a database not ending in `_test`* is a safety reflex more production systems should have.

**Gaps.**
- **Zero frontend tests.** 34k LOC of React has no Vitest/RTL coverage. The largest components (2,727 and 2,577 LOC) are entirely untested.
- **Serial execution** (`--test-concurrency=1`) because suites share one database. Runtime grows linearly with suite count.
- **No CI.** No `.github/`, no pipeline. The suite only runs when someone remembers to run it.
- **No E2E.** No Playwright/Cypress; the cashier's actual tap path is verified by hand.

### 4.8 Local workflows

Database (run once, with XAMPP MySQL up):

```powershell
cd api; npm install; npm run db:migrate
```

Start the API:

```powershell
cd api; npm run dev
```

Start the customer site (port 5173):

```powershell
npm run dev:customer
```

Start the staff + admin portal (port 5174):

```powershell
npm run dev:portal
```

Provision the first accounts:

```powershell
cd api; npm run user:create -- admin admin
```

Run the full test suite (needs an `amaya_test` schema, migrated):

```powershell
npm test
```

Lint both tiers:

```powershell
npm run lint
```

Take a verified database backup on demand:

```powershell
cd api; npm run db:backup
```

Or skip all of it and double-click `Start_Amaya_Control_Panel.bat`, which checks prerequisites, starts MariaDB, backs up, and launches all three services.

### 4.9 Maintainability hotspots

Ranked by risk-weighted size. The API has been refactored into services; **the frontend has not received the same treatment**.

| File | LOC | Concern |
| :--- | ---: | :--- |
| `src/pages/admin/AdminMenuManagement.jsx` | 2,727 | Catalog CRUD + recipe builder + size matrix + costing preview + image upload in one component (53 hooks). Highest-churn, highest-risk file in the repo. |
| `src/pages/admin/AdminReport.jsx` | 2,577 | 74 hook calls. Filters, KPIs, charts, exports, restock modal, parity math all co-located. |
| `api/src/routes/finances.js` | 2,246 | 26 handlers: PIN gate, budgets, journal CRUD, payables, periods, reports, drawer thresholds. Reports already extracted to `financesReportService`; the rest has not followed. |
| `src/pages/admin/AdminInventory.jsx` | 1,833 | Items, restock, waste, internal use, costing — five workflows, one file. |
| `src/pages/admin/AdminDashboard.jsx` | 1,739 | KPI tiles + order queue + alerts + asset hero. |
| `api/src/routes/reports.js` | 1,450 | Partially extracted to `reportsQueryService` (1,098 LOC); finish the split. |
| `src/assets/css/` (57k LOC) | — | No tokens/variables layer beyond `index.css`; `AMAYA_COLOR_PALETTE_AND_DESIGN_SYSTEM.md` documents a system the CSS does not systematically enforce. |

The pattern is clear and the fix is known: `components/admin/finances/`, `components/admin/inventory/`, `components/admin/menu/` already exist and already hold extracted dialogs. The decomposition habit is established — it just has not been applied to the five biggest pages.

---

## 5. Product manager's view

### 5.1 Users and jobs to be done

| Persona | Surface | Primary jobs | How the system serves them |
| :--- | :--- | :--- | :--- |
| **Owner / Admin** | Portal `:5174` → `/admin` | Know if the store made money; control cost; catch loss; pay people; stay audit-ready | Dashboard KPIs, P&L in two framings, balance sheet, cash flow, budgets vs actual, payroll runs, waste tracker, period close |
| **Cashier / Staff** | Portal `:5174` → `/staff` | Take an order fast, take payment, print a receipt, close the drawer honestly | Paper-style menu grid, quantity pad, checkout modal with quick-cash tiles, receipt with Code 128 barcode, shift open/close |
| **Walk-in customer** | Public site `:5173` | See what's available and what it costs before reaching the counter | Home, Menu, About, Contact — read-only, no login, no cart |
| **Future maintainer** | Repo | Understand and extend without breaking the books | `docs/` audit trail, 300+ integration tests, data-driven classification, this document |

Note what is *absent*: there is no customer-facing ordering, account, or loyalty surface. The public site is a **showcase**, deliberately. Transactions happen at the counter.

### 5.2 Feature map

```mermaid
graph TD
    ROOT["AMAYA"]

    ROOT --> POS["Point of sale"]
    POS --> POS1["Menu grid · sizes · add-ons · sugar level"]
    POS --> POS2["Cash / GCash / Card"]
    POS --> POS3["Discount presets — Senior · PWD · Student"]
    POS --> POS4["VAT toggle + rate"]
    POS --> POS5["Receipt + Code 128 barcode + station name"]
    POS --> POS6["Order queue: Pending → Preparing → Completed"]

    ROOT --> INV["Inventory"]
    INV --> INV1["4-decimal unit costing from bulk packaging"]
    INV --> INV2["Size-specific recipes + tracked add-ons"]
    INV --> INV3["Multi-dimensional unit conversion"]
    INV --> INV4["Movements ledger: restock · usage · waste · internal use"]
    INV --> INV5["Waste logging with reason + measurement method"]
    INV --> INV6["Low / critical / inactivity alerts · restock suggestions"]

    ROOT --> FIN["Finance"]
    FIN --> FIN1["Double-entry ledger · 52 GL accounts"]
    FIN --> FIN2["P&L — classic waterfall + USAR prime cost"]
    FIN --> FIN3["Balance sheet · cash flow · trial balance"]
    FIN --> FIN4["Expense budgets vs actual"]
    FIN --> FIN5["Payables subledger · VAT · depreciation · income tax"]
    FIN --> FIN6["Month close / reopen"]
    FIN --> FIN7["Net Income PIN gate with escalating lockout"]

    ROOT --> CASH["Cash control"]
    CASH --> CASH1["Shift open with opening float + book-cash check"]
    CASH --> CASH2["Shift close: expected vs counted vs variance"]
    CASH --> CASH3["Variance auto-posts to 6040"]
    CASH --> CASH4["Drawer thresholds + repeat-pattern detection"]
    CASH --> CASH5["Owner confirmation of cashier sales"]

    ROOT --> PEOPLE["People"]
    PEOPLE --> P1["Employee master + pay-rate history"]
    PEOPLE --> P2["Semi-monthly runs · SSS · PhilHealth · Pag-IBIG · BIR"]
    PEOPLE --> P3["13th month pay"]
    PEOPLE --> P4["Payslips · owner drawings"]
    PEOPLE --> P5["Encrypted government IDs"]

    ROOT --> GOV["Governance"]
    GOV --> G1["30-day trash + restore + auto-purge"]
    GOV --> G2["Audit logs · status timelines · actor snapshots"]
    GOV --> G3["Verified backups + catalog vault"]
    GOV --> G4["Role-scoped data exposure"]
```

### 5.3 Core user journeys

**Journey A — Cashier sells a drink.** This is the journey the whole system is built around.

```mermaid
sequenceDiagram
    autonumber
    actor C as Cashier
    participant UI as Staff Portal
    participant API as Orders API
    participant INV as Inventory
    participant LED as Ledger

    C->>UI: Sign in (password selects the cashier)
    UI->>API: POST /api/sessions/open {openingFloat}
    API->>LED: lock account 1010, compare book cash vs float
    API-->>UI: shift open

    C->>UI: Tap items → size → add-ons → quantity
    UI->>UI: Live stock ceiling across the whole cart
    C->>UI: "Place Order & Checkout"
    UI->>UI: Checkout modal — method, cash tendered, discount
    UI->>API: POST /api/orders {items, clientRequestId, stationName}

    rect rgb(238, 246, 238)
        Note over API,LED: One transaction
        API->>API: Shift gate — reject if no open shift
        API->>INV: SELECT products FOR UPDATE (sorted)
        API->>API: Re-price server-side — reject a mismatch over ₱0.01
        API->>API: Resolve size recipe, else base recipe
        API->>API: Convert recipe units → stock units
        API->>INV: SELECT ingredients FOR UPDATE (sorted) and check sufficiency
        API->>API: Apply discount preset, compute VAT, total
        API->>INV: Decrement stock, write movements + consumptions
        API->>LED: DR tender / DR 4020 · CR 4010 · CR 2020
        API->>LED: DR 5010 · CR 1050  (COGS)
        API->>API: COMMIT
    end

    API-->>UI: 201 order
    UI->>UI: Navigate to receipt (barcode, station, footer)
    C->>UI: Advance Pending → Preparing → Completed
```

Guardrails visible in that one flow: idempotency key, shift gate, server-side repricing, deterministic lock ordering, cumulative cart stock ceiling, discount-preset allow-list (custom amounts are **admin-only**), and automatic balanced posting. A cashier cannot silently discount, cannot oversell, and cannot create an order that is invisible to the books.

**Journey B — Order lifecycle.** Deliberately non-destructive.

```mermaid
stateDiagram-v2
    [*] --> Pending: POST /api/orders — paid at creation
    Pending --> Preparing: PATCH /status
    Preparing --> Completed: PATCH /status
    Pending --> Cancelled: POST /void — admin, reason 3–255 chars
    Preparing --> Cancelled: POST /void
    Completed --> Cancelled: POST /void
    Cancelled --> [*]

    note right of Cancelled
        DELETE on an order returns 405.
        Orders are never permanently deleted.
        Void with restoreStock true reverses COGS
        and returns the stock.
        Void with restoreStock false debits 6030
        spoilage and the stock stays gone.
    end note

    note left of Pending
        Partial item revert within 5 minutes
        uses the cashier's own authority.
        After 5 minutes it needs a coworker's
        or the owner's password, never your own.
    end note
```

Status can only move **forward** (`target <= current` is rejected). Every transition writes an `order_status_events` row with the actor's name snapshotted.

**Journey C — Owner closes the day and the month.**

```mermaid
flowchart TD
    A["Cashier counts the drawer"] --> B["POST /api/sessions/:id/close {countedCash}"]
    B --> C{"variance = counted − expected"}
    C -->|"under ₱0.01"| D["Shift closed, no entry"]
    C -->|shortage| E["DR 6040 / CR 1010"]
    C -->|overage| F["DR 1010 / CR 6040"]
    E & F --> G["Grade against drawer thresholds<br/>OK ≤ ₱50 · Take a look ≤ ₱200 · Check today"]
    G --> H["Update store_daily_asset_snapshots<br/>for the shift's Manila open date"]
    D --> H

    H --> I["Owner reviews Finance pages"]
    I --> J["Owner confirms cashier sales"]
    J --> K["POST /api/finances/periods/:month/close"]
    K --> L["period_closures row — month locked"]
    L --> M["assertPeriodOpen() now rejects<br/>any posting dated in that month"]
    M --> N["Corrections post in the open month<br/>as reversal + new entry"]

    style L fill:#f3e6d8,stroke:#8a5a2b
    style N fill:#f3e6d8,stroke:#8a5a2b
```

Pay attention to the detail at **H**: the snapshot is keyed to the shift's *open* date in Manila time, never "today", so an overnight shift cannot contaminate the next day's numbers. That is the kind of correctness that only comes from someone having been burned by it.

**Journey D — Ingredient to income statement.** The costing chain that justifies the whole design:

```mermaid
flowchart LR
    A["Supplier invoice<br/>₱180 / 1 kg pack"] --> B["Unit cost<br/>₱180 ÷ 1,000 g = ₱0.1800/g<br/>DECIMAL(12,4)"]
    B --> C["Recipe line<br/>30 g milk powder"]
    C --> D["Line cost ₱5.40"]
    D --> E["Recipe COGS<br/>cup + powder + pearls + ice = ₱13.75"]
    E --> F["Menu price ₱40.00<br/>food cost 34.4% vs 30% target"]
    F --> G["Order placed<br/>unit_cost_snapshot frozen on the line"]
    G --> H["DR 5010 / CR 1050"]
    H --> I["P&L: Net Sales − COGS = Gross Profit"]
    I --> J["USAR: COGS + Labor = Prime Cost<br/>goal ≤ 60% of sales"]
```

### 5.4 Policy encoded as guardrails

The most product-relevant observation: **business decisions are enforced in code, with the reasoning recorded.** `docs/FUTURE_PROOFING_AUDIT_TRACKER.md` shows owner decisions becoming constraints.

| Policy | Mechanism | Owner decision recorded |
| :--- | :--- | :--- |
| Only the owner sets cashier passwords | Staff get 403 from self-service change-password | F7 — a 409 would have leaked coworkers' passwords |
| Late self-reverts need approval | 5-minute grace, then a coworker's or owner's password; your own does not count | F8 |
| Profit figures are owner-only | PIN gate hides COGS, gross profit, OPEX, depreciation, tax, net income, equity; Trial Balance returns 403 | F5 — sales, cash, assets and liabilities stay visible |
| Guessing the PIN gets harder | Escalating lockout 5 min → 1 h → 24 h, reset on success; new PINs must be 6 digits | F6 |
| Every cash sale ties to a drawer | Shift gate defaults **on** (migration 056); admins may disable in Settings | migration 056 |
| Staff may only spend counter cash, today | No GCash/Bank/Owner Reserve, no backdating, open shift required | F2, F3, F18 |
| Drawer variance never touches pay | Thresholds flag for review only — stated explicitly in `shared/drawerThresholds.js` | 054 |
| Closed months are immutable | `period_closures` + `assertPeriodOpen()` | 053 |
| Nothing is ever truly deleted | Soft delete, 30-day trash, 405 on order delete, append-only ledger | 009, 026 |

That last column matters: a capstone panel — or a future maintainer — can trace any constraint back to the decision that created it.

### 5.5 Product gaps and risks

| # | Gap | Impact | Notes |
| :-- | :--- | :--- | :--- |
| 1 | **No off-machine backup** | Catastrophic | Verified dumps are excellent but land on the same disk as the database. Fire, theft, or SSD failure loses everything. A nightly copy to a USB drive or cloud folder is a small change with an outsized payoff. |
| 2 | **No customer-facing ordering** | Strategic | The public site is read-only. Pre-orders, QR table ordering, or pickup would be a genuine new revenue surface — and the recipe/stock engine is already built for it. |
| 3 | **Single store assumption** | Strategic | No `branch_id`. Decide multi-tenancy *before* a second location exists; retrofitting across 37 tables is far more expensive later. |
| 4 | **No real-time push** | UX | 15s order polling means the kitchen queue is stale. On a busy counter, that is visible. |
| 5 | **Profit-gate leakage, acknowledged** | Policy | The Reports page still shows COGS and gross profit (needed for menu pricing), so profit is roughly inferable despite the PIN. Documented as a known limit of F5 — but still a gap between stated policy and actual behaviour. |
| 6 | **No accessibility pass** | Compliance | `FinDialog` has focus trapping and roving radiogroups; the tracker lists a full WCAG pass and a cashier tap-count walkthrough as *not audited*. |
| 7 | **No per-terminal identity** | Operations | Station name comes from `localStorage` (now saved onto the order, which is an improvement). Two terminals can still claim the same name. |
| 8 | **Reporting is pull-only** | Workflow | No scheduled digest, no email, no push. The owner must open the portal to learn anything. |

---

## 6. Findings and recommendations

Ordered by expected value, not by effort.

### P0 — do these first

| # | Finding | Recommendation | Where |
| :-- | :--- | :--- | :--- |
| 1 | Backups never leave the machine | Add an off-machine destination to `backup-db.js` (second drive, synced folder) and a control-panel indicator for "last off-machine copy". Restore-test it once. | `api/src/backup-db.js`, `scripts/amaya_control_panel.py` |
| 2 | No CI; the test suite runs only by hand | Add a GitHub Actions workflow: MariaDB service container, `db:migrate` into `amaya_test`, `npm test`, `npm run lint`, both Vite builds. ~40 lines for a permanent regression net over 300 tests. | `.github/workflows/ci.yml` |
| 3 | Customer site ships the entire admin stylesheet | Give each app its own Vite `build.rollupOptions.input` / entry so the module graphs never meet, or split CSS per app. Verified today: both bundles emit an identical 980 KB CSS file. | `vite.config.js`, `src/App.jsx` |

### P1 — near-term

| # | Finding | Recommendation | Where |
| :-- | :--- | :--- | :--- |
| 4 | Zero frontend test coverage over 34k LOC | Add Vitest + Testing Library. Start where money is computed in the browser: `StaffCheckoutModal`, `menuCosting`, `cartStock`, `stockBoundary`, `financeCsv`. | `src/` |
| 5 | Five pages carry 10.7k LOC between them | Continue the established pattern: extract into `components/admin/{menu,reports,inventory}/`. Target < 600 LOC per page. | `AdminMenuManagement`, `AdminReport`, `AdminInventory`, `AdminDashboard` |
| 6 | `finances.js` is 2,246 LOC / 26 handlers | Split into `financesPin`, `financesBudgets`, `financesJournal`, `financesPayables`, `financesPeriods` routers, mirroring the existing `financesReportService` extraction. | `api/src/routes/finances.js` |
| 7 | No route-level code splitting | `React.lazy` + `Suspense` on admin routes. The portal bundle is 1.14 MB in one chunk; a cashier who never opens Finance downloads all of it. | `src/apps/PortalApp.jsx` |
| 8 | `view_account_balances` aggregates all history, forever | On period close, materialise closing balances as the next month's opening balances and bound the view by the last closed month. The schema already supports it. | migration + `ledgerService` |

### P2 — worth scheduling

| # | Finding | Recommendation |
| :-- | :--- | :--- |
| 9 | Polling at 12–30s intervals | Replace with SSE from the API for order queue and notifications. One endpoint, large UX gain, less DB load. |
| 10 | No OpenAPI/contract documentation for 138 endpoints | Generate an OpenAPI 3 spec (or a generated Markdown table) from the routers. Makes the API reviewable and future clients cheap. |
| 11 | `PAYROLL_DATA_KEY` falls back to `JWT_SECRET` via HKDF | Convenient, but rotating the JWT secret silently makes every encrypted government ID unreadable. Make `PAYROLL_DATA_KEY` required once payroll holds real data, and document rotation. |
| 12 | Accessibility not audited | Run axe over each portal page; fix contrast and focus order. `FinDialog` is a good base to standardise on. |
| 13 | No structured logging | `console.log`/`warn` only. A rotating JSON log for 5xx, failed logins and ledger rejections would make incidents diagnosable after the fact. |
| 14 | 57k LOC of CSS with no token layer | Extract the palette in `AMAYA_COLOR_PALETTE_AND_DESIGN_SYSTEM.md` into CSS custom properties and refactor pages onto them incrementally. |

### P3 — strategic

| # | Finding | Recommendation |
| :-- | :--- | :--- |
| 15 | Single-store data model | Decide now whether multi-branch is in the roadmap. If yes, add `branch_id` while the schema is still 37 tables. |
| 16 | `api/` reaches outside its package root into `shared/` | If the API should ever deploy independently, publish `shared/` as a workspace package. Until then, document the coupling in `api/README.md`. |
| 17 | TypeSafe AI dependency is a hard external call | `/api/decisions` returns 502/504 when the service is unreachable. Confirm these features are optional in the UI, or cache last-known results. |
| 18 | No types | A `jsconfig.json` with `checkJs` plus JSDoc on `shared/` and `ledgerService` would catch unit/currency mistakes with near-zero migration cost. |

---

## 7. Open questions

Questions whose answers would change what gets built next. Grouped by who should answer them.

**For the owner / product**

1. Is a **second branch** realistically on the roadmap in the next 2 years? This single answer determines whether item 15 is urgent or irrelevant.
2. Does the owner actually use the **USAR prime-cost view**, or only the classic P&L? One of them may be unused complexity worth hiding.
3. What is the **real tolerance for a dead PC**? Hours? A day? That sets the backup/redundancy target more precisely than any technical argument.
4. Should customers be able to **order ahead**? The recipe and stock engine already supports it; only a surface is missing.
5. The Net Income PIN hides the statements, but Reports still shows COGS and gross profit. **Is the PIN meant to stop a curious cashier, or a determined one?** The answer decides whether item 5 in §5.5 is a bug or an accepted trade.

**For the architect**

6. Closed months are immutable — so **why are opening balances still recomputed from the full history**? Materialising them is the natural next step; is anything blocking it?
7. `view_account_balances` has no date bound. **At what entry count does the dashboard get slow?** Worth measuring once with synthetic data so the limit is known rather than guessed.
8. **Should `shared/` become a real workspace package?** It is already load-bearing for both tiers; the relative-path coupling is the only thing stopping independent deployment.
9. Orders are created with `payment_status = 'Paid'` at checkout. **Is an unpaid/tab flow ever needed?** `PATCH /:orderNumber/payment` exists for it but the POS never uses it.

**For the developer**

10. The working tree has **uncommitted feature work** (receipt barcode, station name, shift gate default-on) with migration `056` untracked. Is this ready to commit, and has it been applied to the live database?
11. **Why `--test-concurrency=1`?** If it is only shared-schema contention, per-worker test schemas would cut suite time substantially as the file count grows.
12. `02_expand_images` and `021_inventory_item_image` are unregistered legacy SQL. **Should they be moved to `database/migrations/legacy/`** so the directory listing stops implying they run?
13. Two `package-lock.json` files, two `node_modules`. **Would an npm workspace simplify installs and let `shared/` be a proper dependency?**

---

## 8. Appendices

### A. API surface map

```mermaid
graph LR
    API["/api"]
    API --> H["/health — public, reports pendingMigrations"]
    API --> AU["/auth — 10"]
    API --> ME["/menu — 9 · optionalAuth reads"]
    API --> OR["/orders — 11"]
    API --> IN["/inventory — 19"]
    API --> SE["/settings — 2 · role-filtered"]
    API --> NO["/notifications — 6"]
    API --> AR["/archive — 4 · admin"]
    API --> DE["/decisions — 2 · admin · external"]
    API --> SS["/sessions — 6"]
    API --> RE["/reports — 10 · admin"]
    API --> FI["/finances — 26 · admin"]
    API --> PA["/payroll — 10 + 15 runs · admin"]
    API --> MD["/media — 2"]

    FI --> UB["/finances/utility-bills — 6"]
    PA --> PR["/payroll/runs · /thirteenth-month · /owner-pay"]
```

### B. Chart of accounts (52 seeded codes)

| Range | Category | Codes |
| :--- | :--- | :--- |
| **1xxx** | Assets | `1010` Cash Drawer · `1020` GCash · `1030` Bank · `1040` Owner Capital Reserve · `1050` Merchandise Inventory · `1510` Equipment · `1520` Accumulated Depreciation *(contra)* |
| **2xxx** | Liabilities | `2010` Accounts Payable · `2020` VAT Payable · `2030` Income Tax Payable · `2040` Salaries Payable · `2045` 13th Month Payable · `2050` SSS/PhilHealth/Pag-IBIG Payable · `2060` Withholding Tax Payable |
| **3xxx** | Equity | `3010` Owner's Capital · `3020` Owner's Drawings |
| **4xxx** | Revenue | `4010` Food & Beverage Sales · `4020` Sales Discounts *(contra)* |
| **5xxx** | COGS | `5010` Cost of Goods Sold |
| **60xx** | Legacy / variance | `6010` OPEX *(catch-all)* · `6020` Utilities & Rent *(legacy)* · `6030` Waste Cost *(in COGS)* · `6031` Inventory Shrinkage & Overage · `6040` Cash Drawer Discrepancy |
| **611x** | Labor | `6111` Salaries · `6112` Employer Contributions · `6113` Staff Meals · `6114` 13th Month · `6115` Wages · `6116` Overtime |
| **612x** | Occupancy | `6120` Rent · `6125` Building Insurance & RPT |
| **613x** | Utilities | `6130` Utilities · `6131` Electricity · `6132` Water · `6133` LPG · `6134` Internet & Telecom · `6135` Trash Collection |
| **614x** | Operating supplies | `6140` Operating Supplies · `6141` Linen & Uniforms · `6142` Dining Supplies · `6143` Kitchen Supplies · `6144` Sanitation Supplies |
| **615x–616x** | Marketing / repairs | `6150` Advertising & Marketing · `6160` Repairs & Maintenance |
| **617x** | G&A | `6171` Office · `6172` Taxes & Licenses · `6173` Professional & Bank Fees · `6174` Transportation · `6179` Miscellaneous |
| **62xx–63xx** | Below EBITDA | `6210` Depreciation Expense · `6310` Income Tax Expense |

**Journal entry types (13):** `opening_balance`, `sales_revenue`, `cogs_consumption`, `inventory_restock`, `operating_expense`, `capital_injection`, `owner_withdrawal`, `account_transfer`, `void_reversal`, `adjustment`, `ap_settlement`, `depreciation`, `income_tax`.

### C. Migration timeline

```mermaid
timeline
    title Schema evolution — 58 registered migrations
    001–008 : Core POS schema : menu, orders, inventory, recipes : size-specific recipes
    009–015 : Safety rails : 30-day archive, audit logs : 4-decimal costing, JWT token_version
    016–025 : Seeding and repair : menu catalog, recipes from the client document : cashier accounts, drift reconciliation
    026–029 : Audit and control : non-destructive void, movements ledger : cashier sessions, target food cost CHECK
    030–035 : Double-entry foundation : chart of accounts, journal entries : ledger integrity, waste precision
    036–042 : Income statement : report_section and expense_group classifiers : Phase 2 payables, hygiene indexes
    043–046 : Budgets and gating : expense budgets, Net Income PIN : escalating lockout
    047–052 : Payroll and USAR : employees, pay-rate history, runs : cost targets, operating costs, shrinkage
    053–056 : Governance : period close, drawer thresholds : VAT and equipment, station name, shift gate on
```

### D. Glossary

| Term | Meaning here |
| :--- | :--- |
| **COGS** | Cost of Goods Sold — computed from recipe ingredients × snapshotted unit cost, not estimated |
| **USAR** | Uniform System of Accounts for Restaurants — the industry P&L framing (Labor → Prime Cost → Controllable Income → Occupancy) |
| **Prime cost** | COGS + labor; industry goal ≤ 60% of net sales (`PRIME_COST_GOAL`) |
| **Shift gate** | Setting requiring an open cashier session before any sale (default on since migration 056) |
| **Opening float** | Cash placed in the drawer at shift start, checked against the ledger's book cash for account `1010` |
| **Variance** | `counted − expected` at shift close; posts to `6040`, graded against drawer thresholds, never deducted from pay |
| **Internal store use** | Non-recipe consumption (cleaning supplies, LPG, staff meals) posted to OPEX — never counted as spoilage |
| **Catalog vault** | Verified JSON snapshot of catalog tables taken before an archive-and-clean reset |
| **Net Income PIN** | 6-digit owner gate hiding profit statements, with escalating lockout on wrong attempts |
| **Period close** | Locking a month so nothing can be dated inside it; corrections post to the open month |
| **Idempotency key** | Client- or server-generated key making a retried request a no-op rather than a double-post |

---

*Analysis of the repository as of 2026-11-23, covering the full working tree including uncommitted changes.*
