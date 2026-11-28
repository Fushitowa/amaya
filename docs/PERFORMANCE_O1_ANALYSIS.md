# AMAYA — O(1) Performance Analysis

> A pass over the hot paths in `api/src`, `src` and `shared`, looking for every operation above O(1) and asking whether it matters. Companion to [OVERVIEW.md](../OVERVIEW.md) §3.7 (scalability).
>
> **Status:** Stages 1–3, 4a, 4b.2 and 4b.3 ([§8](#8-optimization-roadmap)) are applied in the working tree (uncommitted; 4b.2 and 4b.3 on 2026-11-28, with migration 058 on the test databases only); the all-time financial summary and Stage 5 are still proposals. Stage 4a was built differently from §7's trigger sketch, because that sketch could deadlock; see the Stage 4 status. Numbers were measured on 2026-11-24 on the development PC (Windows 11, Node.js 24.14.0) unless marked *estimate*. The database was offline, so database work was **counted** with a mock connection, not timed.

## Contents

0. [Summary](#0-summary)
1. [Method](#1-method)
2. [Phase 1 — Component identification](#2-phase-1--component-identification)
3. [Phase 2 — Complexity analysis](#3-phase-2--complexity-analysis)
4. [Phase 3 — Optimization opportunities](#4-phase-3--optimization-opportunities)
5. [Phase 4 — System-wide impact](#5-phase-4--system-wide-impact)
6. [Performance analysis (proofs)](#6-performance-analysis-proofs)
7. [Bottlenecks and fixes (code)](#7-bottlenecks-and-fixes-code)
8. [Optimization roadmap](#8-optimization-roadmap)
9. [What cannot be O(1), and should not be](#9-what-cannot-be-o1-and-should-not-be)
10. [Assumptions, tradeoffs and open checks](#10-assumptions-tradeoffs-and-open-checks)
- [Appendix A — Benchmark results](#appendix-a--benchmark-results)
- [Appendix B — Checkout batching diff](#appendix-b--checkout-batching-diff)
- [Appendix C — Reproducing the measurements](#appendix-c--reproducing-the-measurements)

---

## 0. Summary

Variables used throughout: **L** order lines, **A** add-ons in one order, **I** distinct inventory rows one order touches, **S** active cashiers, **N** orders in a list, **P** menu products, **C** cart lines, **H** rows of history, **J** journal lines, **B** chart buckets.

| # | Bottleneck | Where | Now | After | Measured today | Effort |
|---|---|---|---|---|---|---|
| 1 | A new Intl formatter is built on every call | `shared/manilaDate.js`, `src/utils/financeFormat.js`, 39 `toLocaleString(…, {…})` calls | 40–90 µs per call | 1–2 µs per call; 0.1 µs for the "is it today?" check | **128.6 ms** per 500-order `isToday` pass (the Admin Dashboard runs two per refresh); 38 ms per 500 rendered times | XS |
| 2 | Staff login tries every cashier's bcrypt hash | `api/src/routes/auth.js` `/login`, `/switch-cashier` | O(S) bcrypt compares | O(1): one compare | **0.6 s** (right password) / **1.2 s** (wrong) with 4 cashiers; 241 ms per compare | S |
| 3 | Polling re-downloads everything when nothing changed | `OrdersContext` (15 s), `MenuContext` / `InventoryContext` (30 s), `useNotifications` (12 s) | O(N) per poll: SQL, JSON, parse, full re-render | O(1) per unchanged poll | **695 KB**, 3 SQL queries, 3.4 ms API CPU and 1.4 ms parse per orders poll; 163 MB/h per open terminal | M |
| 4 | Checkout makes one round trip per line, add-on and ingredient | `api/src/routes/orders.js` `POST /` | O(L + A + I) statements inside the locking transaction | O(1): 30–33 statements | 72 → 32 statements for 5 lines × 2 add-ons; 885 → 32 for 100 lines | M |
| 5 | All-time aggregates rescan history | `loadOrderSummary`, `/reports/*?rangeKey=all`, `view_account_balances` | O(H) per call | O(1), or O(days) | small today; grows every trading day (*estimate*: ~0.2–0.5 s per call after a year) | L |
| 6 | `GET /menu` re-filters every row for every product | `api/src/routes/menu.js` `listProducts` → `toProduct` | O(P²) | O(P) | 0.4 ms at 100 products; 34 ms at 800 | XS |
| 7 | Open-shift lookup scans the cashier's shift history | checkout, `ledgerService.resolveActiveSessionId` | O(shifts of that user) when none is open | O(1) unique-key lookup | small | XS |
| 8 | Nested scans in the POS and dashboard | `findProductById`, `StaffMenu` render, `salesBuckets`, `utilityBills.toBill` | O(n·m) | O(n + m) | microseconds (hygiene, not speed) | XS |
| — | Code 128 receipt barcode | `src/utils/code128.js` | O(n) in text length | already optimal (Ω(n)) and memoized | — | none |

**Where the time goes today:** #1, #2 and #3. They are user-visible now: the UI freezes on every dashboard refresh, staff login is slow, and every terminal keeps re-downloading data that hasn't changed. #4 shortens how long checkout holds row locks, which matters when two terminals sell at once. #5 gets worse every day. #6–#8 have textbook quadratic shapes, but their measured cost at café scale is small. Fix those because the fix is a few lines, not because they hurt.

**"O(1)" is stated only where it is true.** Where the honest bound is O(N) with a much smaller constant (#1), or O(P) (#6), this document says so.

---

## 1. Method

- **Static pass.** Read every request path the POS uses and every polling context. Ran ESLint's `no-await-in-loop` over `api/src`: 73 hits. Five are on the checkout path. Most of the rest are CLI scripts, retry loops, or admin-only monthly operations.
- **Database round trips.** The database was offline, and it was not started for this analysis: [OVERVIEW.md](../OVERVIEW.md) §3.2 records that a forced mysqld stop once corrupted a table. `checkout_roundtrips.mjs` imports the real [`orders.js`](../api/src/routes/orders.js) and replaces the pool with a mock that answers every statement the checkout sends, counts it, and records every write. It then builds the batched variant from the same source using exact text replacements, and compares the two.
- **CPU.** Each figure is the median of repeated runs in Node 24.14 (V8). The frontend helpers are plain ES modules, so they were imported directly. A confirmation run in the desktop app's browser pane was attempted, but no page could be opened. The frontend numbers are therefore V8 numbers from Node. Chrome uses the same engine, but absolute times on the store PC will differ.
- **Equivalence.** Every optimized variant was checked against the original's output: deep-equal objects, identical sets, identical strings, or, for checkout, byte-identical writes over 1,000 random orders.

---

## 2. Phase 1 — Component identification

| Component | Primary function | Operations | Data structures | Dependencies |
|---|---|---|---|---|
| `POST /api/orders` ([orders.js](../api/src/routes/orders.js#L68)) | Checkout | Validate lines. Lock the shift, products and inventory (`FOR UPDATE`). Price sizes and add-ons, expand recipes, decrement stock. Insert the order, lines, consumptions and movements. Post 2 journal entries. | `Map`s: productsById, recipesByProduct/BySize, inventoryNeeds, runningStockByItem | mysql2 pool, `ledgerService`, `loadBusinessSettings`, `ordersQueryService` |
| `loadOrders` → `GET /orders`, `/active-queue` ([ordersQueryService.js](../api/src/services/ordersQueryService.js#L198)) | Order lists for every terminal | 1 order query (6 user joins) + lines + add-ons, then map the rows | `Map` from `groupRowsByKey` | `idx_orders_created_at`, `idx_orders_status_created` |
| `loadOrderSummary` → `/orders/summary` ([ordersQueryService.js](../api/src/services/ordersQueryService.js#L283)) | Admin KPI tiles | 2 aggregates over all orders, lines and consumptions | — | `orders`, `order_items`, `order_inventory_consumptions` |
| `listProducts` → `toProduct` ([menu.js](../api/src/routes/menu.js#L184)) | Menu with sizes, add-ons, recipes, stock and cost | 4 queries, then per product: filter rows, map, cost | arrays, `.filter` | `costing`, `units` |
| `/auth/login`, `/auth/switch-cashier` ([auth.js](../api/src/routes/auth.js#L49)) | Staff sign-in | Select all active staff, then `bcrypt.compare` each until one matches | array | bcryptjs (cost 12) |
| `requireAuth` ([auth.js middleware](../api/src/middleware/auth.js#L26)) | Every authenticated request | JWT verify + user PK lookup | — | `users` PK |
| `postBalancedEntry` ([ledgerService.js](../api/src/utils/ledgerService.js#L161)) | Double-entry posting | Idempotency check, period check, account ids, header insert, bulk lines | `Map` codeMap | `chart_of_accounts`, `period_closures` |
| `view_account_balances` ([migration 030](../database/migrations/030_double_entry_financial_management_system.sql#L97)) | Account balances (shift open/close, balance sheet) | `SUM` over every journal line, grouped by account | view | `journal_entry_lines` |
| Open-shift lookup ([orders.js](../api/src/routes/orders.js#L128), [ledgerService.js](../api/src/utils/ledgerService.js#L63)) | Attach orders and movements to the cashier's shift | Indexed range scan (+ `FOR UPDATE` at checkout) | — | `cashier_sessions` |
| Reports ([reportsQueryService.js](../api/src/services/reportsQueryService.js#L550)) | Product and staff performance | Grouped joins with derived aggregates | SQL | orders, lines, consumptions, add-ons |
| `OrdersContext` ([OrdersContext.jsx](../src/context/OrdersContext.jsx#L110)) | Orders for the POS and dashboards | 2 fetches every 15 s; normalise, merge, sort | `Map` byId | `apiRequest` |
| `MenuContext`, `InventoryContext` | Menu and inventory for every page | Fetch every 30 s, replace state | arrays | `apiRequest` |
| `useNotifications` ([useNotifications.js](../src/hooks/useNotifications.js#L109)) | Bell and inbox | Fetch every 12 s | arrays | `/notifications` |
| `StaffMenu` POS screen ([StaffMenu.jsx](../src/pages/staff/StaffMenu.jsx#L139)) | Product grid and cart | Format products; `outOfStockSet`; search filter; per-render scans | `Set`, arrays | `cartStock`, `menuCatalogHelpers` |
| `cartStock.js` ([cartStock.js](../src/utils/cartStock.js)) | Stock math for the cart | Product lookup, ingredient merge | `Map` | `menuCatalogHelpers` |
| Admin and Staff dashboards | Today's KPIs and charts | `isToday` filters, sales buckets, time labels | arrays | `manilaDate` |
| `shared/manilaDate.js`, `src/utils/financeFormat.js` | Dates and pesos for display | Intl formatting | — | ICU |
| `src/utils/code128.js` | Receipt barcode | Encode the order number into bars | arrays | — |

---

## 3. Phase 2 — Complexity analysis

### 3.1 Checkout

```
OPERATION: POST /api/orders
CURRENT_COMPLEXITY: O(L + A + I) database round trips inside one row-locking transaction; O(L + A + R) CPU (R = recipe rows)
BREAKDOWN:
- Step 1: business settings, order-number check, BEGIN, lock shift, lock products -> O(1)
- Step 2: sizes: one SELECT per line (orders.js:157) -> O(L)
- Step 3: add-ons: one SELECT per add-on per line (orders.js:176) -> O(A)
- Step 4: recipes, size recipes, lock inventory -> O(1)
- Step 5: insert the order and its status event -> O(1)
- Step 6: one guarded UPDATE per inventory row (orders.js:433) -> O(I)
- Step 7: one stock UPDATE per non-recipe line (orders.js:449) + one INSERT per line (orders.js:478) -> O(L)
- Step 8: bulk consumptions / movements / add-ons, 2 ledger entries x 5 statements, COMMIT, reload (3) -> O(1)
BOTTLENECK: steps 2, 3, 6 and 7: 2L + A + I statements, all issued while FOR UPDATE locks on the products and ingredients are held
REASONING: Every statement is a network round trip plus parse and execute. Counted: 31 statements for 1 line, 72 for
5 lines x 2 add-ons, 885 for 100 lines (Appendix A.1). The exact count is 26 + 2L + A + I + L_nonrecipe, plus 1 when the
order has add-ons. The products and ingredients are locked from the start, so a second terminal selling a drink that
shares an ingredient (milk, cups) waits for all of those statements.
```

### 3.2 Staff login

```
OPERATION: POST /api/auth/login (username "staff") and POST /api/auth/switch-cashier
CURRENT_COMPLEXITY: O(S) bcrypt compares
BREAKDOWN:
- Step 1: SELECT every active staff row -> O(S) rows
- Step 2: await bcrypt.compare(password, hash) for each until one matches (auth.js:76, :169) -> O(S) x 241 ms
- Step 3: on a miss, one more compare against a dummy hash -> O(1)
BOTTLENECK: step 2. bcrypt is slow on purpose (cost 12 = 4,096 key-schedule rounds)
REASONING: The UI sends only { username, password } (AuthContext.jsx:54) and { password } (:65), so the server never takes
its O(1) targeted branch (hasTargetedCashierLookup, auth.js:14). An average right-password login costs (S+1)/2
compares; a wrong password costs S+1. With 4 cashiers that is 0.6 s / 1.2 s, and the API's only thread does that hashing
while checkouts wait. Side effect: if two cashiers share a password, both always sign in as the lower id.
```

### 3.3 Polling

```
OPERATION: OrdersContext refresh (every 15 s, in every open portal tab)
CURRENT_COMPLEXITY: O(N) server + network + client work per poll, whether or not anything changed (N <= 500 + the active queue)
BREAKDOWN:
- Step 1: GET /orders: 3 queries (500 orders with 6 user joins, their lines, their add-ons) -> O(N) rows
- Step 2: mapOrderRecord + JSON.stringify -> O(N): 3.4 ms of CPU, 695 KB of output
- Step 3: GET /orders/active-queue (orders mostly already in step 1) -> O(Q)
- Step 4: browser JSON.parse 1.4 ms; normalise (2 object spreads per order); merge; sort -> O(N log N)
- Step 5: setOrders(newArray) always passes a new array, so every consumer re-renders and every useMemo over orders
          recomputes -> O(N) x the per-order cost (see 3.4)
BOTTLENECK: running steps 1-5 at all when the answer is "no change", which describes most polls
REASONING: 240 polls/hour/terminal x 695 KB = 163 MB/h, plus 0.8 s of API CPU and ~1,900 queries per hour per terminal
(auth lookups included), for the orders list alone. MenuContext and InventoryContext (30 s) and notifications (12 s)
repeat the pattern. Express's default weak ETag can at best save bytes: the SQL and JSON still run, and the browser
still re-parses and re-renders.
```

### 3.4 Date and money formatting

```
OPERATION: isToday(createdAt) over the order list (AdminDashboard.jsx:219 and :564, StaffDashboard.jsx:122, on every
           refresh); formatManilaTime / formatManilaDate / formatManilaDateTime per rendered row; peso() per money cell
CURRENT_COMPLEXITY: O(N) calls, each O(1), but each call builds a new Intl formatter (ICU pattern generation)
BREAKDOWN:
- Step 1: getManilaDateString(order date): new Intl.DateTimeFormat -> 90 µs
- Step 2: getManilaDateString(new Date()) for "today", again for every order -> 90 µs (loop-invariant work repeated N times)
- Step 3: compare the two strings -> ~0
BOTTLENECK: building the formatter in steps 1-2. That costs about 1,000x more than the integer arithmetic the check needs.
REASONING: Measured 128.6 ms for 500 isToday calls, on the main thread, on every refresh: about 8 dropped frames at
60 Hz, and the Admin Dashboard runs two of these passes. Per call: formatManilaTime 75.8 µs, formatManilaDateTime 78.6 µs,
peso 39.5 µs. toLocale*String with options builds a fresh formatter each time. The Big-O is fine; the constant is not.
```

### 3.5 All-time aggregates

```
OPERATION: loadOrderSummary (/orders/summary); /reports/products?rangeKey=all; /reports/staff-performance?rangeKey=all;
           view_account_balances (shift open and close, balance sheet)
CURRENT_COMPLEXITY: O(H) per call, H = rows of history (orders, lines, consumptions, journal lines)
BREAKDOWN:
- Step 1: SUM(CASE ...) over every order -> O(orders)
- Step 2: every line joined to a derived table that groups every consumption row -> O(lines + consumptions)
- Step 3 (balances): SUM over every journal line grouped by account -> O(J). The covering index
          idx_jel_account_entry_amounts makes it an index-only scan, but it is still O(J).
BOTTLENECK: these only grow. The Admin Dashboard fetches all three summary endpoints on mount and again after every
stock-changing action in that tab. Shift open and close scan the whole ledger inside a transaction that holds a
FOR UPDATE lock.
REASONING: The tables are young, so this is cheap today. At ~150 orders a day, a year is roughly 55k orders, 130k lines
and 650k consumption rows (estimate), and every call reads all of it. Range reports (today, this week) have the same
problem if MariaDB materializes the consumption and add-on derived tables in full; that needs an EXPLAIN to confirm.
```

### 3.6 `GET /menu`

```
OPERATION: listProducts -> toProduct for each product
CURRENT_COMPLEXITY: O(P x (sizes + add-ons + ingredients)) + O(sizes x size-ingredients) = O(P^2) as the catalog grows
BREAKDOWN:
- Step 1: 4 queries -> O(rows)
- Step 2: for each product, ingredients.filter / sizes.filter / addons.filter over ALL rows (menu.js:69, :72, :153) -> O(total rows) each
- Step 3: for each size, sizeIngredients.filter over ALL size-ingredient rows (menu.js:75) -> O(total) each
- Step 4: map, cost and unit-convert the product's own rows -> O(own rows)
BOTTLENECK: steps 2-3 asymptotically; step 4 dominates at today's size
REASONING: Measured 2.69 ms vs 2.29 ms with grouping at 100 products, so the quadratic part costs 0.4 ms. At 800 products
it is 52.6 ms vs 18.1 ms (growth exponent 1.28 vs 0.98). It runs on Node's single thread, for every terminal, every 30 s.
```

### 3.7 `StaffMenu` `outOfStockSet`

```
OPERATION: outOfStockSet useMemo (StaffMenu.jsx:182), on every menu refresh
CURRENT_COMPLEXITY: O(P^2) comparisons in findProductById (a linear .find per product) + O(P x stock math)
BREAKDOWN:
- Step 1: format products -> O(P)
- Step 2: canFulfillCartAddition per product -> findProductById O(P) + resolveProductSizes/Addons + buildIngredientStockLines O(own rows)
BOTTLENECK: on paper, the .find in step 2; in practice, the per-product stock math (~20 µs each)
REASONING: Measured growth exponent 1.02. The P^2 comparisons cost ~1 ns each and never dominated, even at 1,600
products. 1.97 ms at 100 products. The real waste is recomputing it every 30 s, because MenuContext always stores a new array.
```

### 3.8 The rest, briefly

- **Open-shift lookup.** `WHERE user_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1` on `(user_id, opened_at)` is O(1) when the newest shift is open. It is O(shifts of that user) when none is open (Shift Gate off, or just before the gate rejects). At checkout, `FOR UPDATE` then next-key-locks every row it scanned.
- **Admin `salesBuckets`** ([AdminDashboard.jsx:573](../src/pages/admin/AdminDashboard.jsx#L573)): `buckets.map(b => orders.forEach(… new Date(order.createdAt) …))` is O(B·N) date parses.
- **`StaffMenu` render** (each keystroke, toast, poll): the cart quantity per card ([:540](../src/pages/staff/StaffMenu.jsx#L540)) is O(V·C), the product per cart row ([:759](../src/pages/staff/StaffMenu.jsx#L759)) is O(C·P), and the tab counts ([:514](../src/pages/staff/StaffMenu.jsx#L514)) are O(K·P).
- **`cartStock.getCartIngredientUsage`** is O(C·P) through `findProductById`.
- **`utilityBills.toBill`** ([utilityBills.js:134](../api/src/routes/utilityBills.js#L134)) runs `parts.filter` once per bill: O(B·P).
- **Already fine:**
  - `GET /notifications`: `LIMIT 50` on `(user_id, created_at)`, so O(log n + 50).
  - `/orders/active-queue`: O(log n + active orders), which is output-optimal.
  - `requireAuth`: one PK lookup.
  - `postBalancedEntry`: 5 statements per entry, independent of order size.
  - `findUnusedOrderNumber`: expected 1 lookup.
  - `code128`: O(n), and memoized per order number in [StaffReceipt.jsx:75](../src/pages/staff/StaffReceipt.jsx#L75).

---

## 4. Phase 3 — Optimization opportunities

```
COMPONENT: Display formatters
CURRENT_APPROACH:
- Implementation: new Intl.DateTimeFormat(...) / value.toLocale*String(locale, options) inside the function body
- Complexity: O(1) per call with a 40-90 µs constant
- Limitations: the formatter depends only on (locale, options), which never change, yet it is rebuilt on every call
OPTIMIZATION_PATH:
1. Cache one formatter per (kind, locale, options)
   - Change: module-level Map of Intl.DateTimeFormat / Intl.NumberFormat
   - Impact: 75.8 -> 1.1 µs (times), 39.5 -> 1.4 µs (pesos); identical text
   - Code: §7, bottleneck #1
2. Check "is it today?" with integer arithmetic
   - Change: manilaDayNumber(ms) = floor((ms + 8 h) / 24 h)
   - Impact: 257 µs -> 0.2 µs per order (500 orders: 128.6 -> 0.09 ms)
   - Code: §7, bottleneck #1

COMPONENT: Staff login
CURRENT_APPROACH:
- Implementation: compare the password with every active cashier's bcrypt hash
- Complexity: O(S) x 241 ms
- Limitations: a salted hash cannot be looked up by value, so without an identity the server has to try them all
OPTIMIZATION_PATH:
1. Send the cashier's identity (tap your name, then enter your password)
   - Change: UI passes cashierId; the server's targeted branch already exists
   - Impact: O(1): one compare, 241 ms regardless of staff count
   - Code: §7, bottleneck #2, option A
2. (Alternative, no UI change) keyed lookup column: HMAC(pepper, password), indexed
   - Change: new unique column, set on password changes, backfilled on next login
   - Impact: O(1), with a security tradeoff (see §7)
   - Code: §7, bottleneck #2, option B

COMPONENT: Polling contexts
CURRENT_APPROACH:
- Implementation: setInterval -> full GET -> setState(new array)
- Complexity: O(N) per poll on server, network and client
- Limitations: no cheap way to ask "did anything change?"
OPTIMIZATION_PATH:
1. Change counter: the API bumps one in-memory number after every successful write; GET /api/changes returns it
   - Change: one middleware, one route, one client poller; contexts refetch on a change event
   - Impact: unchanged poll = 33 bytes and O(1) work; data freshness improves from <=15 s to <=4 s
   - Code: §7, bottleneck #3
2. Later: push the counter over Server-Sent Events, so even the 33-byte poll disappears

COMPONENT: Checkout (POST /orders)
CURRENT_APPROACH:
- Implementation: await one statement per line / add-on / ingredient
- Complexity: O(L + A + I) round trips under row locks
- Limitations: none of those statements depends on the previous one's result except the line ids
OPTIMIZATION_PATH:
1. Batch reads: sizes with IN (...), add-ons as one UNION ALL of the old query (keeps the collation's matching)
   - Impact: L + A -> 2 statements
2. Batch writes: one guarded CASE UPDATE for inventory, one for menu stock
   - Impact: I + L_nonrecipe -> 2 statements
3. Batch line inserts: one multi-row INSERT, then one SELECT of the ids in id order
   - Impact: L -> 2 statements
   - Code for 1-3: Appendix B (verified: identical writes over 1,000 random orders)
4. Constant trimming (optional): cache chart-of-accounts ids, check the period once per order, cache settings
   - Impact: ~32 -> ~26 statements

COMPONENT: All-time aggregates
CURRENT_APPROACH:
- Implementation: aggregate the whole history on every read
- Complexity: O(H)
- Limitations: the answer changes by a small delta per write, but is recomputed from scratch every time
OPTIMIZATION_PATH:
1. Ledger running balances: table + AFTER INSERT trigger; view_account_balances reads 52 rows
   - Impact: O(J) -> O(accounts) = O(1) in history size; exact, because the ledger is append-only
   - Code: §7, bottleneck #5
2. Sales rollups by day for the summary and reports (needs a product decision on historical COGS, see §7)
   - Impact: O(H) -> O(1) for today and all-time, O(days) for ranges

COMPONENT: GET /menu
CURRENT_APPROACH: filter all rows per product; O(P^2)
OPTIMIZATION_PATH:
1. Group the rows once with groupRowsByKey and hand each product only its own rows -> O(P); toProduct unchanged

COMPONENT: Open-shift lookup
CURRENT_APPROACH: range scan on (user_id, opened_at) filtered by status
OPTIMIZATION_PATH:
1. WHERE open_user_id = ?: the STORED generated column with a UNIQUE key (migration 040) -> one point lookup

COMPONENT: Frontend nested scans
CURRENT_APPROACH: .find / .filter inside .map / .forEach
OPTIMIZATION_PATH:
1. A WeakMap-cached id index in findProductById; Map-based memos in StaffMenu; one pass with binary search in salesBuckets
```

---

## 5. Phase 4 — System-wide impact

### 5.1 Memory

| Change | Extra memory |
|---|---|
| Formatter caches | One Intl object per distinct option set (the app uses fewer than 20): a few KB in total |
| `findProductById` index | One `Map` of P entries per live products array; freed automatically with the array (WeakMap) |
| Change counter | Two numbers on the server |
| Checkout batching | SQL text and parameter arrays of O(L + A + I), the same order as the data the original sends anyway |
| Running balances | One row per account (52) |
| Sales rollups | One row per trading day (~365 a year), or per day × product if per-product reports are rolled up |

### 5.2 Cache efficiency

- Reusing an Intl formatter skips ICU locale-data lookups and pattern generation, which are the cache-hostile part of formatting.
- Map lookups replace linear scans, which for large P also means fewer cache misses walking arrays of objects.
- The biggest cache effect is network-side. An unchanged poll moves 33 bytes instead of 695 KB, the browser parses nothing, and React keeps its previous state object, so nothing downstream recomputes.

### 5.3 Resource utilization (per open terminal, per hour)

| Resource | Today | After stages 1–2 |
|---|---|---|
| Orders-list transfer | 163 MB | ~0.4 MB of change polls (33-byte bodies; HTTP headers dominate) + one refetch per actual change |
| API CPU for the orders list | 0.8 s + ~1,900 queries | ~900 PK lookups (auth on `/changes`) + one refetch per change |
| Main-thread time on dashboard refreshes | ~128 ms × 2 passes × 240 refreshes ≈ 60 s/h (Admin Dashboard) | < 0.1 s/h |
| Checkout statements under lock (5 lines × 2 add-ons) | 68 | 28 |
| Login CPU (4 cashiers) | 0.6–1.2 s per login | 0.24 s per login |

### 5.4 Scalability (what grows with what)

| Dimension | Today | After |
|---|---|---|
| More terminals | Each adds 240 full order polls/h + menu/inventory/notification polls | Each adds 900 tiny polls/h; full refetches only when data changes |
| More orders per day | Dashboard memos and all-time aggregates grow with history | Formatting cost per order drops ~1,000×; aggregates become O(1)/O(days) after stage 4 |
| Bigger orders | Checkout statements grow 2L + A + I | Constant 30–33 |
| Bigger catalog | `GET /menu` grows quadratically (2.9× slower than needed at 800 products) | Linear |
| More staff | Login grows linearly at 241 ms per cashier | Constant |
| Years of history | Ledger views and all-time reports rescan everything | Running balances: constant; rollups: O(days) |

### 5.5 Maintenance

| Change | Risk | Mitigation |
|---|---|---|
| Formatter cache | Callers that relied on the toLocale*String default fields | `withLocaleDefaults` reproduces ECMA-402's rules; checked on 31 method/option pairs |
| Arithmetic day check | The Philippines adopting daylight saving | Documented assumption; the DB session's fixed `+08:00` carries the same one |
| Change counter | A write path that doesn't bump it | Coarse by design: the middleware bumps after any successful non-GET, so no route has to remember. A 5-minute safety-net refresh covers edits made outside the API. |
| Checkout batching | More intricate SQL in the most important handler | Small and commented; the fuzz harness is reusable; the DB-backed order tests must pass before merging |
| Running-balance trigger | Logic hidden in the DB | Documented in the migration; a reconciliation query compares against the raw ledger (run at period close) |
| Sales rollups | Drift if a mutating path forgets its delta | Same upsert helper in every path; reconciliation at period close |
| `findProductById` index | Someone mutating a products array in place | No in-place mutation exists today (checked); the invariant is in the comment |

---

## 6. Performance analysis (proofs)

```
COMPONENT: Formatter cache + arithmetic day check
ORIGINAL_COMPLEXITY: O(1) per call, 40-90 µs constant; isToday over N orders = 2N formatter builds
OPTIMIZED_COMPLEXITY: O(1) per call, 1-2 µs (format) / 0.1 µs (day check); N orders = 0 builds after the first
PROOF:
- Step 1: A formatter is a pure function of (locale, options). Caching by that key builds each distinct formatter once.
          The app uses a bounded set of option objects, so the cache size is O(1) and each later call is a Map hit plus format().
- Step 2: toLocale*String(locale, options) is defined by ECMA-402 as ToDateTimeOptions(options) plus a new DateTimeFormat
          plus FormatDateTime. withLocaleDefaults reproduces ToDateTimeOptions, so the output is the same text.
          Checked: 31 method/option pairs x 3 instants, and the 3 real helpers on the edge instants.
- Step 3: Asia/Manila has been UTC+8 with no daylight saving every year from 1991 to 2045 in the tz database (checked).
          The Manila calendar day of instant t is therefore floor((t + 8 h) / 24 h). Two instants fall on the same Manila
          day if and only if their day numbers are equal: one parse, one add, one divide, one floor.
- Step 4: "Today" is loop-invariant. It is computed once per call from Date.now() (~100 ns) instead of with a formatter.
IMPLEMENTATION: §7, bottleneck #1

COMPONENT: Staff login, targeted
ORIGINAL_COMPLEXITY: O(S) bcrypt compares
OPTIMIZED_COMPLEXITY: O(1): one indexed user read, one bcrypt compare
PROOF:
- Step 1: With cashierId present, findActiveStaffTarget reads at most one row (LIMIT 1, id match).
- Step 2: Exactly one bcrypt.compare runs, against the target's hash or the dummy hash. That is constant in S
          (241 ms by design, and it must stay that way).
IMPLEMENTATION: §7, bottleneck #2

COMPONENT: Change counter
ORIGINAL_COMPLEXITY: O(N) per poll
OPTIMIZED_COMPLEXITY: O(1) per unchanged poll
PROOF:
- Step 1: GET /api/changes runs requireAuth (one PK read) and serializes two numbers: O(1) work and a 33-byte body
          (measured).
- Step 2: The client compares two numbers and dispatches nothing when they are equal: O(1). React state is untouched,
          so nothing re-renders.
- Step 3: Correctness: every handler commits before it responds, and the middleware bumps on the response's
          'finish' event, so any poll that sees the new version runs after the commit. bootId changes on every API
          restart, so a restarted server can never match a client's old version.
IMPLEMENTATION: §7, bottleneck #3

COMPONENT: POST /api/orders, batched
ORIGINAL_COMPLEXITY: O(L + A + I) round trips
OPTIMIZED_COMPLEXITY: O(1) round trips (30-33). CPU stays O(L + A + R), which is the size of the input.
PROOF:
- Step 1: Every statement left in the handler runs a fixed number of times, independent of L, A and I. Sizes are read
          once with IN (...), add-ons once as a single UNION ALL statement, inventory and menu stock with one CASE
          UPDATE each, and lines with one multi-row INSERT plus one SELECT of their ids.
- Step 2: Variable-length data travels inside those statements, as parameters or VALUES rows. That costs bytes, not
          round trips: statement size grows O(L + A + I), but the number of statements does not.
- Step 3: Counted, not just argued: 30, 32, 32, 32, 32, 32, 32 and 32 statements for orders from 1 to 100 lines
          (Appendix A.1).
- Step 4: Lower bound: the handler must read every line it is given, so CPU cannot drop below Ω(L + A). Round trips can,
          and do.
IMPLEMENTATION: Appendix B (94 lines added, 41 removed in orders.js)

COMPONENT: GET /menu
ORIGINAL_COMPLEXITY: O(P^2)
OPTIMIZED_COMPLEXITY: O(P + rows) = O(P) for bounded recipes per product
PROOF:
- Step 1: groupRowsByKey is one pass over each row set, with O(1) amortized Map inserts.
- Step 2: Each product gets its own rows through Map.get, in O(1).
- Step 3: toProduct's internal filters then run over that product's rows only. The sum of all products' own rows is the
          total number of rows, so the whole mapping is linear.
- Step 4: Filtering a pre-filtered list returns the same rows in the same order, so the output is deep-equal (checked
          at 50-800 products).
IMPLEMENTATION: §7, bottleneck #6

COMPONENT: Open-shift lookup
ORIGINAL_COMPLEXITY: O(shifts of the user) in the worst case, with next-key locks on every scanned row
OPTIMIZED_COMPLEXITY: O(1)
PROOF:
- Step 1: open_user_id is STORED GENERATED: user_id while status = 'open', NULL otherwise. It has a UNIQUE key
          (migration 040), so each user has at most one matching row.
- Step 2: An equality lookup on a unique index is one B-tree descent: O(log n) page reads, which is constant in practice.
          FOR UPDATE locks that one index record, or the gap where it would be.
IMPLEMENTATION: §7, bottleneck #7

COMPONENT: Ledger running balances
ORIGINAL_COMPLEXITY: O(J) per balance read
OPTIMIZED_COMPLEXITY: O(accounts) = O(52) per read; O(1) extra per posted line
PROOF:
- Step 1: The ledger is append-only: no code UPDATEs or DELETEs journal_entry_lines (checked). Each account's balance
          is therefore a fold (sum) over inserts.
- Step 2: An AFTER INSERT trigger applies each line's debit and credit to its account's row in O(1), inside the same
          transaction, so a rollback undoes both.
- Step 3: DECIMAL addition is exact, so the running sum equals SUM() over the raw lines exactly, with no drift.
IMPLEMENTATION: §7, bottleneck #5

COMPONENT: findProductById / StaffMenu memos / salesBuckets
ORIGINAL_COMPLEXITY: O(P) per lookup; O(V·C), O(C·P), O(K·P) per render; O(B·N) per bucket pass
OPTIMIZED_COMPLEXITY: O(1) amortized per lookup; O(V + C + K) per render; O(N log B) per pass
PROOF:
- Step 1: The WeakMap index is built once per array identity, in O(P). React replaces arrays rather than mutating
          them, so each array is indexed at most once, and every lookup after that is O(1).
- Step 2: The cart-quantity and category-count Maps are built once per change of their inputs: O(C) and O(P).
- Step 3: The buckets are sorted and contiguous, so binary search finds an order's bucket in O(log B) (B <= 12, at most 4 comparisons).
IMPLEMENTATION: §7, bottleneck #8
```

---

## 7. Bottlenecks and fixes (code)

### Bottleneck #1 — Intl formatters rebuilt on every call

**LOCATION:**
- [shared/manilaDate.js:6-15](../shared/manilaDate.js#L6) (`getManilaDateString`) and [:46-86](../shared/manilaDate.js#L46) (`formatManilaDate`, `formatManilaTime`, `formatManilaDateTime`)
- [src/context/OrdersContext.jsx:255-260](../src/context/OrdersContext.jsx#L255) (`isToday`)
- [src/utils/financeFormat.js:3-7](../src/utils/financeFormat.js#L3) (`peso`) and [:27-29](../src/utils/financeFormat.js#L27) (`manilaToday`)
- 39 `toLocaleString(…, {…})` calls across `src/`
- Server side, the same pattern: [ordersQueryService.js:11-37](../api/src/services/ordersQueryService.js#L11) and [ledgerService.js:104-109](../api/src/utils/ledgerService.js#L104), which run 3–5 times per checkout (~0.3–0.45 ms of CPU each time)

**IMPACT:** 128.6 ms per 500-order `isToday` pass. The Admin Dashboard runs two per refresh and the Staff Dashboard runs one, every 15 s. Rendering 500 time labels costs 37.9 ms; 500 peso cells cost 19.8 ms.

**SOLUTION:** cache formatters by (kind, locale, options), and check "is it today?" with integer arithmetic.

**CODE:** `shared/manilaDate.js`. `isValidIsoDateOnly`, `formatDbDateOnly` and `getManilaTodayDateStr` stay as they are.

```js
export const MANILA_TIMEZONE = "Asia/Manila";

// Building an Intl.DateTimeFormat costs 75-90 µs; formatting with one that already exists costs
// 1-2 µs. A formatter depends only on (locale, options) and never changes, so one shared instance
// per option set is safe. The app uses a handful of option sets, so the cache stays tiny.
const formatterCache = new Map();
const DATE_FIELDS = ["weekday", "year", "month", "day"];
const TIME_FIELDS = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"];

// toLocaleDateString / toLocaleTimeString / toLocaleString add default fields when the options name
// none of the right kind (ECMA-402 ToDateTimeOptions). Reproduce that, so a cached formatter prints
// exactly what the toLocale*String call it replaces printed.
function withLocaleDefaults(kind, options) {
  if (options.dateStyle || options.timeStyle) return options;
  const has = (fields) => fields.some((field) => options[field] !== undefined);
  const needsDefaults = kind === "date" ? !has(DATE_FIELDS)
    : kind === "time" ? !has(TIME_FIELDS)
      : !has(DATE_FIELDS) && !has(TIME_FIELDS);
  if (!needsDefaults) return options;
  return {
    ...options,
    ...(kind !== "time" ? { year: "numeric", month: "numeric", day: "numeric" } : {}),
    ...(kind !== "date" ? { hour: "numeric", minute: "numeric", second: "numeric" } : {}),
  };
}

/** Shared Manila formatter. kind: "date" | "time" | "any" (toLocaleDateString / ...TimeString / ...String). */
export function manilaFormatter(kind, locale, options = {}) {
  const key = `${kind}|${locale}|${JSON.stringify(options)}`;
  let formatter = formatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { timeZone: MANILA_TIMEZONE, ...withLocaleDefaults(kind, options) });
    formatterCache.set(key, formatter);
  }
  return formatter;
}

const MANILA_DAY = manilaFormatter("any", "en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });

/**
 * Format a Date or timestamp as `YYYY-MM-DD` in Asia/Manila time.
 */
export function getManilaDateString(date = new Date()) {
  const target = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(target.getTime())) return "";
  return MANILA_DAY.format(target);
}

// Asia/Manila is UTC+8 with no daylight saving (checked against the tz database for 1991-2045), the
// same fixed offset the database session uses. So the Manila calendar day of an instant is
// floor((epoch ms + 8 h) / 24 h): integer maths, no Intl at all.
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Manila calendar day number of a Date, epoch ms or date string (NaN when invalid). */
export function manilaDayNumber(value = Date.now()) {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor((ms + MANILA_OFFSET_MS) / DAY_MS) : NaN;
}

export function formatManilaDate(value, options = { month: "short", day: "numeric", year: "numeric" }, fallback = "—") {
  if (!value && value !== 0) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return manilaFormatter("date", "en-US", options).format(parsed);
}

export function formatManilaTime(value, options = { hour: "numeric", minute: "2-digit" }, fallback = "—") {
  if (!value && value !== 0) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return manilaFormatter("time", "en-US", options).format(parsed);
}

export function formatManilaDateTime(
  value,
  options = { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" },
  fallback = "—",
) {
  if (!value && value !== 0) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return manilaFormatter("any", "en-US", options).format(parsed);
}
```

`src/context/OrdersContext.jsx`:

```js
import { formatManilaTime, manilaDayNumber } from "../../shared/manilaDate.js";

export function isToday(createdAt) {
  if (!createdAt) return false;
  const day = manilaDayNumber(createdAt);
  return Number.isFinite(day) && day === manilaDayNumber(Date.now());
}
```

`src/utils/financeFormat.js`, plus a shared helper for the other 39 `toLocaleString(…, {…})` calls:

```js
const PESO_FORMAT = new Intl.NumberFormat("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function peso(val) {
  const num = Number(val || 0);
  const safe = Number.isFinite(num) ? num : 0;
  return `₱${PESO_FORMAT.format(safe)}`;
}

export function manilaToday() {
  return getManilaDateString(); // import from shared/manilaDate.js; shares its cached formatter
}
```

```js
// src/utils/numberFormat.js: the same text as Number(value).toLocaleString(locale, options).
const numberFormatCache = new Map();

export function formatNumber(value, locale = "en-PH", options = {}) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let formatter = numberFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options);
    numberFormatCache.set(key, formatter);
  }
  return formatter.format(Number(value)); // Number(): strings would otherwise format as exact decimals
}
```

On the server, hoist the formatters in `formatManilaOrderStamp`, `getManilaTodayBounds` and `manilaMonthOf` to module scope, the same way.

**VERIFICATION:**
- The cached `getManilaDateString` returned the same string as the current one for 40,000 random instants between 1991 and 2045, and at the Manila-midnight edges (`2026-11-23T15:59:59.999Z` and `T16:00:00.000Z`).
- `withLocaleDefaults` matched `toLocale*String` on 31 method/option pairs.
- `formatManilaTime`, `formatManilaDateTime` and `peso` produced identical output on all samples.
- Add `tests/manilaDate.test.js` with those cases. Then check the dashboards with the browser profiler: the 15-second refresh should no longer show a ~100 ms long task.

---

### Bottleneck #2 — Staff login tries every cashier

**LOCATION:** [api/src/routes/auth.js:72-86](../api/src/routes/auth.js#L72) (`/login`) and [:165-173](../api/src/routes/auth.js#L165) (`/switch-cashier`); the client is [src/context/AuthContext.jsx:52-66](../src/context/AuthContext.jsx#L52).

**IMPACT:** Each login averages (S+1)/2 × 241 ms with the right password and (S+1) × 241 ms with a wrong one: 0.6 s / 1.2 s with 4 cashiers, and 1.1 s / 2.2 s with 8. All of that is CPU on the API's only thread. Separately, if two cashiers share a password, both always sign in as the lower id.

**SOLUTION A (recommended):** the login screen asks who is signing in (cashier tiles, then password) and sends `cashierId`. Both routes already have the O(1) branch (`hasTargetedCashierLookup`, [auth.js:14](../api/src/routes/auth.js#L14), used at [:64](../api/src/routes/auth.js#L64) and [:157](../api/src/routes/auth.js#L157)).

```js
// api/src/routes/auth.js: names only, for the "tap your name" screen (rate-limit it like /login).
router.get("/cashier-tiles", async (_request, response) => {
  const [rows] = await pool.execute(
    "SELECT id, COALESCE(NULLIF(display_name, ''), CONCAT('Cashier ', id)) AS name FROM users WHERE role = 'staff' AND is_active = 1 ORDER BY name, id",
  );
  response.set("Cache-Control", "no-store");
  response.json(rows.map((row) => ({ id: Number(row.id), name: row.name })));
});
```

```js
// src/context/AuthContext.jsx: pass the chosen tile's id; the server then checks exactly one hash.
body: JSON.stringify({ username, password, ...(cashierId != null ? { cashierId } : {}) }),
// switch-cashier:
body: JSON.stringify({ password, ...(cashierId != null ? { cashierId } : {}) }),
```

Once the UI always sends a target, delete the loop branch, or answer it with 400 "Pick your name first". Tradeoff: cashier first names become visible on the store-LAN login screen.

**SOLUTION B (no UI change):** a keyed lookup column.

```sql
ALTER TABLE users ADD COLUMN staff_password_lookup CHAR(64) NULL,
  ADD UNIQUE KEY uq_users_staff_password_lookup (staff_password_lookup);
```

```js
import { createHmac } from "node:crypto";

// Index into the right row, then verify with bcrypt as today. The pepper lives in .env, never in the DB.
const lookupKey = (password) =>
  createHmac("sha256", process.env.PASSWORD_LOOKUP_PEPPER).update(password, "utf8").digest("hex");

const [[candidate]] = await pool.execute(
  `SELECT id, username, display_name, password_hash, role, token_version, is_active
     FROM users WHERE staff_password_lookup = ? AND role = 'staff' AND is_active = 1`,
  [lookupKey(password)],
);
const match = await bcrypt.compare(password, candidate?.password_hash || DUMMY_HASH);
```

Set the column wherever a staff password is created, reset or changed. Backfill it lazily: fall back to the loop only for rows where the column is still NULL, and fill it in on that cashier's next successful login.

- **Security tradeoff:** if the database **and** the pepper both leak, an attacker can test guesses at HMAC speed instead of bcrypt speed. That matters for short PINs.
- **Side effect:** the unique key stops two cashiers from sharing a password, so the admin UI must show that error.

**VERIFICATION:** the existing auth tests, plus a new one: with 6 seeded cashiers, a targeted login performs exactly one `bcrypt.compare` (spy on bcrypt). By hand, time `/login` with 1 vs 8 active cashiers; the times should be the same.

---

### Bottleneck #3 — Polling re-downloads unchanged data

**LOCATION:**
- [OrdersContext.jsx:142](../src/context/OrdersContext.jsx#L142) (15 s)
- [MenuContext.jsx:118](../src/context/MenuContext.jsx#L118) (30 s)
- [InventoryContext.jsx:165](../src/context/InventoryContext.jsx#L165) (30 s, plus waste logs)
- [useNotifications.js:109](../src/hooks/useNotifications.js#L109) (12 s)

**IMPACT:** per open terminal per hour: 163 MB, 0.8 s of API CPU and ~1,900 queries for the orders list alone. Every poll also re-renders every consumer and reruns its memos, including the 128 ms `isToday` pass. The kitchen queue can be up to 15 s stale.

**SOLUTION:** an O(1) change counter. Any successful write through the API moves it. Clients poll it and refetch only when it moves.

**CODE:** `api/src/utils/changeFeed.js`

```js
// One in-memory counter that moves whenever the API writes anything. Polling clients ask for it
// (O(1): no SQL beyond auth) and refetch their heavy lists only when it moved. bootId changes on
// every API start, so a restart can never leave a client trusting an old copy.
const bootId = Date.now().toString(36);
let version = 0;

export function markChanged() {
  version += 1;
}

export function changeSnapshot() {
  return { bootId, version };
}

// Any successful write through the API moves the counter. Deliberately coarse: an extra refetch is
// harmless, a missed one shows stale data, so no route has to remember to call markChanged().
// Handlers commit before they respond, and 'finish' fires after the response, so a client that sees
// the new version always reads committed data.
export function markChangedOnWrite(request, response, next) {
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
    response.on("finish", () => {
      if (response.statusCode < 400) markChanged();
    });
  }
  next();
}
```

`api/src/server.js`: wire this in before the routers ([:101](../api/src/server.js#L101)), and bump from the background monitors ([:144](../api/src/server.js#L144)) whenever they write something:

```js
import { requireAuth } from "./middleware/auth.js";
import { changeSnapshot, markChanged, markChangedOnWrite } from "./utils/changeFeed.js";

app.use("/api", markChangedOnWrite);
app.get("/api/changes", requireAuth, (_request, response) => {
  response.set("Cache-Control", "no-store");
  response.json(changeSnapshot());
});

// in runBackgroundMonitors: call markChanged() when inactiveAlerts > 0 or purgedCount > 0
```

`src/utils/changeFeed.js`:

```js
import { apiRequest } from "./api.js";

// Polls the API's O(1) change counter and tells the data contexts to refresh only when it moved.
export function startChangeFeed({ intervalMs = 4000 } = {}) {
  let last = null;
  let inFlight = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || inFlight || document.visibilityState === "hidden") return;
    inFlight = true;
    try {
      const snapshot = await apiRequest("/changes");
      const moved = last && (snapshot.bootId !== last.bootId || snapshot.version !== last.version);
      last = snapshot;
      if (moved) window.dispatchEvent(new CustomEvent("amaya:data-changed", { detail: snapshot }));
    } catch {
      // Offline or signed out: the contexts' safety-net refresh still runs.
    } finally {
      inFlight = false;
    }
  };
  tick();
  const timer = window.setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    window.clearInterval(timer);
  };
}
```

Start it once per signed-in tab (for example in `PortalApp`, or `AuthProvider`):

```js
useEffect(() => (user ? startChangeFeed() : undefined), [user]);
```

In each context, listen for the event and turn the fast interval into a slow safety net. That net covers edits made outside the API, such as scripts or phpMyAdmin:

```js
const SAFETY_NET_MS = 5 * 60_000;
// OrdersContext (refresh), MenuContext / InventoryContext (load), useNotifications (syncRemote):
window.addEventListener("amaya:data-changed", refresh);
const interval = window.setInterval(onInterval, SAFETY_NET_MS); // was 15000 / 30000 / 12000
// ...and remove the listener in the cleanup.
```

**VERIFICATION:**
- Checked in a scratch Express app: reads and failed writes don't bump the counter, successful writes do, and an unchanged poll returns 33 bytes. Turn that into `tests/changeFeed.test.js`.
- By hand: open two terminals and place an order on one. The other should update within about 4 s, and while idle, the Network tab should show only `/api/changes` calls.

Later step: push `{ bootId, version }` over Server-Sent Events (`GET /api/changes/stream`), so even the tiny poll goes away.

---

### Bottleneck #4 — Checkout round trips

**LOCATION:** [api/src/routes/orders.js:152-217](../api/src/routes/orders.js#L152) (sizes and add-ons per line), [:431-440](../api/src/routes/orders.js#L431) (inventory per row), [:446-518](../api/src/routes/orders.js#L446) (menu stock and line insert per line).

**IMPACT:**
- Statements per order: 72 → 32 at 5 lines × 2 add-ons, 120 → 32 at 10 lines, 256 → 32 at 25.
- The locks are held for those statements. At a typical ~0.1 ms per local MariaDB statement (the loopback floor measured here is 20 µs), a 5-line order holds them for ~7 ms instead of ~3 ms, and a 25-line order for ~25 ms instead of ~3 ms.
- In absolute terms these are milliseconds. The benefit is less waiting between terminals, not throughput.

**SOLUTION:** batch the reads and the writes; Appendix B has the full diff. The essential pieces:

```js
// One statement for many guarded decrements (was one UPDATE per row).
async function decrementGuarded(connection, table, column, pairs, message) {
  if (!pairs.length) return;
  const amountById = pairs.map(() => "WHEN ? THEN ?").join(" ");
  const amountParams = pairs.flat();
  const [result] = await connection.execute(
    `UPDATE ${table}
        SET ${column} = ${column} - CASE id ${amountById} END
      WHERE id IN (${pairs.map(() => "?").join(",")})
        AND ${column} >= CASE id ${amountById} END`,
    [...amountParams, ...pairs.map(([id]) => id), ...amountParams],
  );
  if (result.affectedRows !== pairs.length) throw httpError(409, message);
}
```

```js
// All add-ons in one statement. Each UNION ALL branch IS the old per-add-on query, so `pa.label = ?`
// still compares with the column's case- and accent-insensitive collation.
const [addonRows] = await connection.execute(
  addonRequests.map((_, key) => `SELECT ${key} AS request_key, pa.label, pa.price, pa.inventory_item_id, pa.quantity_used, pa.usage_unit,
          i.name AS inventory_name, i.unit AS inventory_unit
     FROM product_addons pa LEFT JOIN inventory_items i ON i.id = pa.inventory_item_id
    WHERE pa.product_id = ? AND pa.label = ?`).join(" UNION ALL "),
  addonRequests.flat(),
);
```

```js
// All lines in one INSERT, then their ids in one SELECT. Rows from one INSERT get increasing
// AUTO_INCREMENT ids in VALUES order (true in every innodb_autoinc_lock_mode), so ORDER BY id lines up.
await connection.query(`INSERT INTO order_items (...) VALUES ?`, [lineRows]);
const [itemIdRows] = await connection.execute("SELECT id FROM order_items WHERE order_id = ? ORDER BY id ASC", [created.insertId]);
```

Why the add-on match must stay in SQL: `product_addons.label` uses a case-insensitive collation, and the POS sends labels through `normaliseLabel`, which title-cases them ([menuCatalogHelpers.js:15](../src/utils/menuCatalogHelpers.js#L15)). A naive in-memory `Map` lookup would turn "Oat Milk" (sent) vs "oat milk" (stored) into "add-on no longer available". The fuzz run sent 7,618 lower-cased add-on names, and every one still matched.

Optional constant trimming, about 6 fewer statements per order:
- cache the chart-of-accounts ids, invalidated when accounts are edited
- check the period once per order instead of once per entry
- skip the idempotency `SELECT` for a brand-new order id (the unique key still guards it)
- cache business settings, invalidated on `PUT /settings`
- drop the order-number pre-check and rely on the unique key plus a retry

On MariaDB 10.5 or later, `INSERT … RETURNING id` would also replace the id `SELECT`.

**VERIFICATION:**
- Mock-DB harness (Appendix A.1): constant 30–33 statements from 1 to 100 lines.
- 1,000 random orders, covering repeated products, four spellings of sizes, add-on casing, sugar/notes and 5 injected fault types: 797 produced byte-identical writes and 203 failed with the identical error. Orders with two faults returned the same *first* error.
- **Not yet run against MariaDB.** Before merging, run the DB-backed suite (`npm test` with XAMPP up). Add two tests: a lower-case add-on label is accepted, and a 12-line order with repeated products writes the same consumption rows as before.

---

### Bottleneck #5 — All-time aggregates

**LOCATION:**
- [ordersQueryService.js:283-353](../api/src/services/ordersQueryService.js#L283) (`loadOrderSummary`)
- [reportsQueryService.js:550](../api/src/services/reportsQueryService.js#L550) (product report)
- [migration 030:97-114](../database/migrations/030_double_entry_financial_management_system.sql#L97) (the view), read at [sessions.js:312](../api/src/routes/sessions.js#L312), [:466](../api/src/routes/sessions.js#L466), [finances.js:1592](../api/src/routes/finances.js#L1592) and [financesReportService.js:97](../api/src/services/financesReportService.js#L97)

**IMPACT:** O(H) on every read. Cheap today, but it grows every trading day. The view is also scanned inside the shift open/close transaction, which holds a `FOR UPDATE` lock.

**SOLUTION 5a (exact, low risk): ledger running balances.** This is the next migration, `057_account_running_balances.sql`; register it in [migrationList.js](../api/src/migrationList.js).

> **Superseded (2026-11-25).** The trigger sketch below can deadlock. Updating a running-balance row on every journal line makes each posting lock its accounts in its own line order: a sale locks 1010 (cash) first and 1050 (inventory) last, while a paid restock locks 1050 first and 1010 second ([inventory.js:986](../api/src/routes/inventory.js#L986)). Nothing in the API retries a deadlock, so the cashier would see an error. What shipped instead is migration `057_ledger_balance_cache.sql`, a cache that a background job folds about once a minute. The write path is untouched. See the Stage 4 status in §8.

```sql
-- A running balance per account, kept by a trigger, so reading balances no longer scans the whole
-- ledger. Exact: the ledger is append-only (nothing UPDATEs or DELETEs journal_entry_lines), and
-- DECIMAL addition does not drift.
CREATE TABLE IF NOT EXISTS account_running_balances (
  account_id BIGINT UNSIGNED NOT NULL,
  total_debit DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  total_credit DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  PRIMARY KEY (account_id),
  CONSTRAINT fk_arb_account FOREIGN KEY (account_id) REFERENCES chart_of_accounts (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Trigger first, backfill second. A line posted in between is added by the trigger, and the backfill
-- then overwrites every account with its full sum (INSERT ... SELECT takes shared next-key locks under
-- REPEATABLE READ, so a concurrent posting waits for it). Simplest: run it with the API stopped.
DROP TRIGGER IF EXISTS trg_jel_running_balance;
CREATE TRIGGER trg_jel_running_balance AFTER INSERT ON journal_entry_lines FOR EACH ROW
  INSERT INTO account_running_balances (account_id, total_debit, total_credit)
  VALUES (NEW.account_id, NEW.debit, NEW.credit)
  ON DUPLICATE KEY UPDATE total_debit = total_debit + NEW.debit, total_credit = total_credit + NEW.credit;

INSERT INTO account_running_balances (account_id, total_debit, total_credit)
SELECT account_id, COALESCE(SUM(debit), 0.00), COALESCE(SUM(credit), 0.00)
  FROM journal_entry_lines
 GROUP BY account_id
ON DUPLICATE KEY UPDATE total_debit = VALUES(total_debit), total_credit = VALUES(total_credit);

-- Same name, same columns: every reader keeps working unchanged, but reads 52 rows, not the ledger.
CREATE OR REPLACE VIEW view_account_balances AS
SELECT coa.id, coa.account_code, coa.account_name, coa.account_category, coa.normal_balance,
       COALESCE(b.total_debit, 0.00) AS total_debits,
       COALESCE(b.total_credit, 0.00) AS total_credits,
       CASE WHEN coa.normal_balance = 'debit'
            THEN COALESCE(b.total_debit, 0.00) - COALESCE(b.total_credit, 0.00)
            ELSE COALESCE(b.total_credit, 0.00) - COALESCE(b.total_debit, 0.00)
       END AS current_balance
  FROM chart_of_accounts coa
  LEFT JOIN account_running_balances b ON b.account_id = coa.id;
```

Reconciliation, to run at period close or as a health check. It is O(J), but it runs rarely and should return zero rows:

```sql
SELECT coa.account_code, s.d AS ledger_debit, b.total_debit, s.c AS ledger_credit, b.total_credit
  FROM (SELECT account_id, SUM(debit) AS d, SUM(credit) AS c FROM journal_entry_lines GROUP BY account_id) s
  JOIN chart_of_accounts coa ON coa.id = s.account_id
  LEFT JOIN account_running_balances b ON b.account_id = s.account_id
 WHERE b.account_id IS NULL OR s.d <> b.total_debit OR s.c <> b.total_credit;
```

Notes:
- The trigger needs the `TRIGGER` privilege; root has it, a least-privilege `DB_USER` would need it. With binary logging on, it would also need `log_bin_trust_function_creators=1`; XAMPP has binlog off.
- Each posting now also upserts the balance rows of the accounts it touches (Cash, Revenue, COGS, Inventory). Concurrent sales therefore queue briefly on those rows until commit, which costs milliseconds with 2–3 terminals.
- The migration runner sends each file as one multi-statement batch. A single-statement trigger body needs no `DELIMITER`.

**SOLUTION 5b (needs a product decision): sales rollups.**
- **Cheap win now:** compute the summary's *today* tiles with their own `WHERE created_at BETWEEN ? AND ?` query. That uses `idx_orders_created_at` and costs O(today's rows).
- **All-time:** a `sales_daily_totals` row per business date (paid orders, voids, gross sales, cash collected, units, COGS). Upsert it inside the checkout, payment, void and revert transactions with `INSERT … ON DUPLICATE KEY UPDATE`, using negative deltas for reversals. Today is then a PK read, all-time is SUM over days (or a single all-time row), and a range costs O(days).
- **The decision first:** for lines without a cost snapshot, the current all-time COGS falls back to today's `menu_products.cost_price`, so historical COGS changes whenever a product's cost changes. A rollup freezes COGS at sale time. That is arguably more correct, but it changes the numbers, so it is a product decision.
- **Range reports:** run `EXPLAIN` on `/reports/products?rangeKey=today`. If the consumption and add-on subqueries show `DERIVED` rather than `LATERAL DERIVED`, replace them with correlated sums on `order_item_id`, which cost O(lines in range).

**VERIFICATION:** run the reconciliation query after the migration and after the DB-backed finance tests. Compare the balance sheet before and after on a copy of the live database.

---

### Bottleneck #6 — `GET /menu` is quadratic

**LOCATION:** [api/src/routes/menu.js:69](../api/src/routes/menu.js#L69), [:72](../api/src/routes/menu.js#L72), [:75](../api/src/routes/menu.js#L75), [:153](../api/src/routes/menu.js#L153) (filters inside `toProduct`) and [:240](../api/src/routes/menu.js#L240) (the call site).

**IMPACT:** 0.4 ms per request at 100 products; 34.5 ms of pure overhead at 800 (52.6 ms vs 18.1 ms). It runs on the API's only thread, once per terminal every 30 s.

**CODE:** the end of `listProducts`. `toProduct` itself is unchanged.

```js
  const sizesByProduct = groupRowsByKey(sizeRows, "product_id");
  const addonsByProduct = groupRowsByKey(addonRows, "product_id");
  const ingredientsByProduct = groupRowsByKey(ingredientRows, "product_id");
  const sizeIngredientsBySize = groupRowsByKey(sizeIngredients, "product_size_id");
  return products.map((product) => {
    const ownSizes = sizesByProduct.get(Number(product.id)) || [];
    return toProduct(
      product,
      ownSizes,
      addonsByProduct.get(Number(product.id)) || [],
      ingredientsByProduct.get(Number(product.id)) || [],
      ownSizes.flatMap((size) => sizeIngredientsBySize.get(Number(size.id)) || []),
      includeInventory,
      includeCost,
      targetFoodCost,
      mediaMode,
    );
  });
```

Move `groupRowsByKey` from `ordersQueryService.js` into `api/src/utils/grouping.js` and re-export it from the service, so the menu route doesn't depend on the orders service.

**VERIFICATION:** the output was deep-equal to the current mapping at 50, 100, 200, 400 and 800 products (Appendix A.2). The existing menu tests cover the shape.

---

### Bottleneck #7 — Open-shift lookup

**LOCATION:** [api/src/routes/orders.js:128-131](../api/src/routes/orders.js#L128) and [api/src/utils/ledgerService.js:63-66](../api/src/utils/ledgerService.js#L63).

**CODE:**

```js
// open_user_id = user_id while the shift is open and NULL once it closes, with a UNIQUE key
// (migration 040): one point lookup that locks one index record instead of scanning the history.
const [[activeSession]] = await connection.execute(
  "SELECT id FROM cashier_sessions WHERE open_user_id = ? LIMIT 1 FOR UPDATE",
  [request.authUser.sub],
);
```

(`resolveActiveSessionId` uses the same query without `FOR UPDATE`.)

**VERIFICATION:** equivalent by construction, since the column is generated from exactly the old `WHERE` and is unique. Run the shift-gate and session tests. `EXPLAIN` should show `const`/`ref` on `uq_cashier_sessions_open_user`.

---

### Bottleneck #8 — Frontend nested scans (hygiene)

**LOCATION:**
- [menuCatalogHelpers.js:10-13](../src/utils/menuCatalogHelpers.js#L10)
- `StaffMenu.jsx`: [:182](../src/pages/staff/StaffMenu.jsx#L182), [:514](../src/pages/staff/StaffMenu.jsx#L514), [:540](../src/pages/staff/StaffMenu.jsx#L540), [:759](../src/pages/staff/StaffMenu.jsx#L759)
- [AdminDashboard.jsx:573](../src/pages/admin/AdminDashboard.jsx#L573)
- [utilityBills.js:134](../api/src/routes/utilityBills.js#L134)

**IMPACT:** measured in microseconds: 5.3 → 3.8 µs per render at 100 products and 10 cart lines, 45 → 5 µs at 400/30. `outOfStockSet` stayed linear in practice. Fix these for clarity and headroom, not speed.

**CODE:**

```js
// src/utils/menuCatalogHelpers.js
// id -> product index per products array: built once on first lookup (O(P)), then O(1) per lookup
// until the array is replaced. React state arrays are replaced, never mutated in place, so the
// WeakMap cannot go stale, and an index is garbage-collected together with its array.
const productIndexByArray = new WeakMap();

export function findProductById(products, id) {
  if (id === null || id === undefined || Number.isNaN(id) || !Array.isArray(products)) return null;
  let index = productIndexByArray.get(products);
  if (!index) {
    index = new Map();
    for (const product of products) {
      if (product && !index.has(product.id)) index.set(product.id, product); // first match wins, like .find()
    }
    productIndexByArray.set(products, index);
  }
  return index.get(id) ?? null;
}
```

```js
// src/pages/staff/StaffMenu.jsx
const categoryCounts = useMemo(() => {
  const counts = new Map();
  for (const product of allFormattedProducts) counts.set(product.category, (counts.get(product.category) || 0) + 1);
  return counts;
}, [allFormattedProducts]);
// tab:  key === "all" ? allFormattedProducts.length : categoryCounts.get(key) || 0

const cartQtyByProduct = useMemo(() => {
  const qty = new Map();
  for (const line of order) qty.set(line.productId, (qty.get(line.productId) || 0) + Number(line.quantity || 0));
  return qty;
}, [order]);
// card: const inCartQty = cartQtyByProduct.get(item.id) || 0;
// cart row: const catalogItem = findProductById(allFormattedProducts, item.productId);
```

```js
// src/pages/admin/AdminDashboard.jsx, salesBuckets' local branch: one pass over the orders. Each
// order finds its bucket by binary search over the sorted, contiguous starts (O(log B), B <= 12)
// instead of every bucket scanning every order (O(B·N)). Sums accumulate in the same order as before.
const starts = buckets.map((bucket) => bucket.start.getTime());
const sums = buckets.map(() => ({ total: 0, cogs: 0 }));
for (const order of orders) {
  if (!isOrderPaid(order)) continue;
  const t = new Date(order.createdAt).getTime();
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  if (!(t >= starts[lo] && t < buckets[lo].end.getTime())) continue;
  sums[lo].total += Number(order.total || 0);
  sums[lo].cogs += (order.items || []).reduce(
    (itemSum, item) => itemSum + (item.unitCost != null ? Number(item.unitCost) * Number(item.quantity || 0) : 0),
    0,
  );
}
return buckets.map((bucket, i) => ({ ...bucket, total: sums[i].total, cogs: sums[i].cogs, profit: sums[i].total - sums[i].cogs }));
```

```js
// api/src/routes/utilityBills.js
const partsByBill = groupRowsByKey(parts, "bill_id");
return rows.map((row) => toBill(row, partsByBill.get(Number(row.id)) || []));
```

**VERIFICATION:** `findProductById` with the index produced identical `outOfStockSet` results at 50–1,600 products (Appendix A.3). The render-path rewrites returned the same totals in the benchmark. The Map versions use strict-equality semantics, so they behave the same as `.filter`/`.find` on real ids.

---

## 8. Optimization roadmap

**STAGE 1 — Quick wins (about half a day, low risk)**
- **Changes:**
  - Bottleneck #1: formatter caches, the arithmetic `isToday`, `peso`, and the `formatNumber` sweep.
  - Bottleneck #6: group the menu rows.
  - Bottleneck #7: `open_user_id` lookups.
  - Bottleneck #8: `findProductById` index, `StaffMenu` memos, single-pass `salesBuckets`, `utilityBills` grouping.
- **Expected impact:** dashboard refresh 128–256 ms → < 1 ms of date work; 28–69× faster row formatting; `GET /menu` linear.
- **Implementation:** §7 #1, #6, #7, #8.
- **Verification:**
  - New `tests/manilaDate.test.js`: equality across options, Manila-midnight edges, invalid input.
  - The existing menu, order and session tests.
  - `npm run lint`.
  - The browser profiler on the Admin Dashboard: no more ~100 ms tasks on refresh.
- **Status (2026-11-25): applied, uncommitted.**
  - Measured on the changed modules, with identical output asserted: `isToday` × 500 went from 88.8 to 0.21 ms, `formatManilaTime` × 500 from 38.5 to 2.1 ms, `formatManilaDateTime` × 500 from 43.6 to 2.4 ms, and `peso()` × 500 from 19.5 to 1.2 ms.
  - The formatter gain is 16–18× rather than the 28–69× of a hand-hoisted formatter, because the drop-in helpers in `shared/intlCache.js` build a small cache key per call.
  - Tests: four new database-free test files (`intlCache`, `manilaDate`, `catalogLookup`, `menuGrouping`) and the 10 existing database-free test files pass (99/99). Both lints and both Vite builds pass.
  - The `salesBuckets` and `StaffMenu` rewrites returned identical results to the old code on 400 and 300 random inputs.
  - The open-shift change was applied to all six copies of that query (checkout, ledger, finances, inventory, sessions, reversals).
  - Database-backed suite (`npm test` on MariaDB 10.4.32, `amaya_test`): 288 of 288 pass.
  - One stale test, not caused by Stage 1, was fixed along the way. `tests/cashierSessionsAndVoid.test.js` still read `src/pages/staff/StaffOrderConfirmation.jsx`, which commit `3efca9d` deleted. It now checks the same rule (the total, short cash and change come from `grandTotal`) in `StaffCheckoutModal.jsx`.
  - `EXPLAIN` on the new open-shift lookup reports "Impossible WHERE noticed after reading const tables" when there is no open shift: MariaDB resolved it with a single lookup on `uq_cashier_sessions_open_user` at plan time.
  - Left as is on purpose: `StaffOperationsBar.jsx` and `StaffDashboard.jsx` (in-progress edits), two once-per-page `useMemo`s in `AdminReport.jsx`, and three rare server paths (`finances.js` PIN-lockout message, `notifications.js` inactivity notice, `payrollRuns.js` memo text).

**STAGE 2 — O(1) polling (about a day)**
- **Changes:** bottleneck #3: `changeFeed.js` on the server plus `/api/changes`, the client feed, and event-driven contexts with a 5-minute safety net.
- **Expected impact:** an unchanged poll goes from 695 KB to 33 bytes; API work per idle terminal drops to near zero; kitchen-queue freshness improves from ≤ 15 s to ≤ 4 s.
- **Implementation:** §7 #3.
- **Verification:** `tests/changeFeed.test.js` (bump semantics); a two-terminal manual test; the Network tab while idle.
- **Status (2026-11-25): applied, uncommitted.** Three differences from the §7 sketch:
  - Every finished write moves the counter, failed ones included. A request that commits and then fails while building its response still notifies the other terminals, and an extra refetch is harmless.
  - The route lives in `api/src/routes/changes.js`, and `tests/helpers/testServer.js` mounts it the same way `server.js` does.
  - The browser side is a pure `createChangeFeed()` in `src/utils/changeFeed.js`, so it runs under `node:test`. While the counter cannot be read (API offline, or an older API without `/api/changes`), it falls back to the old 15-second refresh instead of going quiet.
  - Tests: `tests/changeFeed.test.js` (feed logic and middleware, no database) and `tests/changeFeedRoute.test.js` (the real route on `amaya_test`). The full suite passes 299 of 299, and lint and both builds pass.
  - Not checked yet: the two-terminal test in a browser. Restart the API together with the web apps; until the API restarts, terminals use the 15-second fallback.

**STAGE 3 — Checkout and login (about a day)**
- **Changes:** bottleneck #4 (Appendix B diff) and bottleneck #2 option A (cashier tiles + `cashierId`).
- **Expected impact:** checkout statements 72 → 32 (typical) and 256 → 32 (large), with lock hold cut by more than half; staff login 0.6–1.2 s → 0.24 s, independent of staff count.
- **Implementation:** Appendix B; §7 #2.
- **Verification:**
  - The DB-backed suite with XAMPP up.
  - New tests: a lower-case add-on label is accepted; a multi-line order with repeated products and non-recipe items writes the same rows; a targeted login does one bcrypt compare.
  - Keep the fuzz harness as a dev script.
- **Status (2026-11-25): applied, uncommitted.**
  - **Checkout:** `api/src/routes/orders.js` is byte-identical (ignoring line endings) to the fuzz-verified source of Appendix B. A re-run of the harness against the repo file: 30–33 statements for orders of 1 to 100 lines; 1,000 random orders with identical writes or identical errors.
  - New `tests/checkoutBatching.test.js` runs on MariaDB 10.4 (`amaya_test`). A mixed four-line order (a lower-case add-on name, a size with its own recipe, a stock-tracked item, a repeated product) writes the expected lines, add-ons, consumptions and stock changes. An order that runs out of stock changes nothing. An unknown add-on is refused.
  - **Login:** a public, rate-limited `GET /api/auth/cashier-tiles` returns ids and display names only. The login page shows a tile per cashier, and `AuthContext` sends the picked `cashierId`.
  - New `tests/cashierLoginTiles.test.js` counts bcrypt calls: one for a picked cashier (right or wrong password), against several for the old password-only login (about 0.95 s against 0.02 s on the test database). The page was checked in the browser at desktop and phone widths, with no console errors.
  - The password-only staff login still works, because existing tests and habits rely on it; typing `staff` now shows a hint to tap your name instead.
  - **Still to wire:** the switch-cashier dialog in `StaffOperationsBar.jsx`, which has in-progress edits. The server already accepts `cashierId` there, and `switchCashier(password, { cashierId })` is ready to call.
  - Full suite: 307 of 307 pass; lint and both builds pass.

**STAGE 4 — History-proof aggregates (one to two days, plus a product decision)**
- **Changes:** bottleneck #5a (migration 057: running balances); then #5b (today tiles by index range, sales rollups, the EXPLAIN check on range reports).
- **Expected impact:** balance reads go from O(J) to 52 rows; summary and all-time reports go from O(H) to O(1)/O(days), and stay that fast as the years add up.
- **Implementation:** §7 #5.
- **Verification:** the reconciliation query returns zero rows; the balance sheet and P&L match before and after on a copy of the live DB; the finance test suite passes.

- **Status of 4a (2026-11-25): applied, uncommitted; migration 057 is on `amaya_test` and the live `amaya` database.**
  - **Design change, and why:** the §7 trigger would make concurrent postings lock running-balance rows in opposite orders (a sale takes 1010 before 1050, a paid restock takes 1050 before 1010). That can deadlock, and nothing in the API retries.
  - **What shipped:** `057_ledger_balance_cache.sql` adds `ledger_balance_cache` (one row per account) and `ledger_balance_cache_state` (the id up to which lines are folded). `view_account_balances` keeps its name and columns and now reads the cache plus only the lines after the fold point.
  - **The fold:** `api/src/utils/ledgerBalanceCache.js` runs from the API's one-minute background monitor. It folds only lines whose entry is at least 60 s old, reads them with a locking read, and works in short 20,000-id chunks. Nothing on the write path changed.
  - **Hand edits:** the app only appends to the ledger. Delete and update triggers keep the cache exact if a folded line is corrected or deleted by hand (the test cleanup does this).
  - **Measured on `amaya_test`:** after a fold, `EXPLAIN` shows the view reading journal lines with `type=range` on `PRIMARY` (rows=1), plus a `const` read of the state row, instead of an index scan of the whole ledger. The view matched a full `SUM` over the raw ledger (0 mismatches) before folding, after folding, after the full suite, and after test cleanup deleted folded lines.
  - **Tests:** `tests/ledgerBalanceCache.test.js` (4 tests). The full suite passes 311 of 311, and lint and both builds pass.
  - **Live database:** the owner applied 057 with the control panel's "Update the database", which backs up first. The API folded the whole history (126 lines) within a minute. A read-only check then found 0 accounts where the view differs from a full ledger `SUM`, and the view reading journal lines with `type=range` on `PRIMARY` (rows=1).
  - **4b:** see the 4b plan, the 4b.1 measurements and the 4b.2 results below.

#### Stage 4b plan (2026-11-25)

**Where it stands (measured read-only on 2026-11-25).**
- The live database holds 7 orders over 4 days: 11 order lines, 73 consumption rows and 18 status events. Every all-time read is instant at that size, so 4b is future-proofing.
- *Estimate:* at ~150 orders a day, one year is roughly 55k orders, 130k lines and 650k consumption rows.

**What reads the whole history:**

| Read | Used by | Grows with |
|---|---|---|
| `loadOrderSummary` all-time tiles (`/orders/summary`) | Admin Dashboard, on mount and after stock changes in that tab | every order, line and consumption |
| `/reports/products?rangeKey=all` | Admin Dashboard product leaderboard | every line, consumption and add-on |
| `/reports/staff-performance?rangeKey=all` | Admin Dashboard staff panel | orders, lines, shifts and inventory movements |
| Ranged reports (today, 7d, 30d, custom) | Dashboard trend, report pages | Should be the range only. On live, consumptions are already read per range (`LATERAL DERIVED`), but the add-ons subquery is materialized whole. That needs re-checking on a realistic data size. |

**Design rules (learned in 4a):**
1. Nothing new inside the checkout, payment, void or revert transactions: no shared rows to lock, so no new waits or deadlocks.
2. Exact: every number equals today's query on the same data, except where decision D1 says otherwise.
3. Today's figures stay live.

**Design: closed-day facts, plus live reads for changed days.**
- **Tables:**
  - `sales_day_product_facts`, grain (business_date, product_id, product_name_snapshot, size_label, category_name, staff = `COALESCE(paid_by, created_by)`, payment_method, order_type), with the product report's measures: orders_count, units_sold, sales, addon_sales, cogs, recipe_cogs, addon_cogs, uncosted_units. `COUNT(DISTINCT order_id)` stays additive because each order belongs to exactly one day.
  - `sales_day_order_facts`, grain (business_date, staff, payment_method, order_type, order_status, payment_status, owner_confirmed), with order counts and totals for the summary tiles and the staff panel.
  - `sales_fact_days` (business_date, computed_at) and `sales_facts_state` (id, through_event_id).
- **Change detection:** every code path that changes an order writes an `order_status_events` row in the same transaction. That covers create, status, confirm, payment, owner confirmation, void and revert (checked: 8 insert sites). The one-minute background job from 4a reads events past its watermark using the 4a safety rules (60 s margin, locking read). It collects the Manila days of those orders and recomputes each such day before today in one transaction: delete that day's facts, then re-insert them from source using the same SQL expressions as the live reports. A backfill computes closed days that have orders but no `sales_fact_days` row, 30 days per run.
- **Reads:** facts for clean closed days, plus the live query restricted to "dirty" days (days of orders whose events are past the watermark) and today. That keeps reads exact even when the job is behind, just like 4a's cache plus unfolded lines.
- **Cost:**
  - All-time product and staff figures become O(closed days × groups): bounded by the calendar, not by order volume. At a year of data that is roughly 10–20× less work than reading raw lines and consumptions.
  - An all-time totals row makes the KPI tiles O(1), plus today's orders.

**Decisions needed:**
- **D1 — COGS for items sold with no cost snapshot at all.** Either freeze them at what was known at the sale (recommended), or keep pricing them from the product's current `cost_price` (today's behaviour).
  - Freezing matches the ledger, which posted 0 COGS for such items at the sale.
  - The current behaviour would force recomputing past days whenever a product's cost changes or a product is purged.
  - Measured: **0 of 10** paid lines on live (and 0 on the test database) depend on this choice.
- **D2 — Dashboard panels.** Keep the staff and product panels all-time (needs the facts), or show "this month" (bounded immediately, no new tables). This is a UX change, so it is the owner's call.
- **D3 — Timing.** Build the facts now, or when a measured trigger fires: for example, `/orders/summary` taking more than 200 ms on the live data, which a small timing script can watch.

**Phasing:**
- **4b.1 — about half a day; exact; no schema change.**
  - (a) A synthetic-history generator for `amaya_test` (for example two years at 150 orders a day), so plans and timings are measured at a realistic size.
  - (b) `EXPLAIN` and timing for every ranged report at that size. Restrict any subquery that is still materialized whole (the add-ons one is the suspect) to the range's orders.
  - (c) Split `loadOrderSummary`'s today tiles into index-range queries.
  - (d) Only if D2 is "this month": switch the two dashboard panels.
- **4b.2 — about 1–2 days.** The fact tables, the background recompute and the fact-reading paths for the summary tiles and the product report. The staff report follows only if D2 keeps it all-time.

**Verification:**
- On the synthetic dataset, each endpoint's JSON must be deep-equal between the current queries and the new path, for all-time, every range and every filter combination.
- Mutation tests (void, partial revert, payment change, owner confirmation, Manila-midnight rollover) must show the affected days recomputed.
- `EXPLAIN` and timing before and after.

**Risks:** more reporting code to maintain; facts can lag the source (handled by reading dirty days live); a write path that changes an order without writing a status event would be missed. Guard against that last one with a test that inspects the order-mutating routes.

#### Stage 4b.1 results (2026-11-27)

**Tools added:**
- `scripts/perf/seed-synthetic-history.mjs` builds a throwaway `*_perf_test` schema with the project's migrations and fills it with a year of history. It refuses any other schema name, and `--reset` starts over.
- `scripts/perf/measure-reports.mjs` times the report endpoints through the real routers. `--save` and `--compare` prove that a change returns identical data.
- Seeded at 365 days × ~150 orders: 58,170 orders, 110,275 lines, 33,214 add-ons, 529,674 consumption rows and 116,340 status events, in 43 s.

**Baseline at one year of data** (median of 5, the PC also busy with other apps):

| Endpoint | today | 7d | 30d | all-time |
|---|---:|---:|---:|---:|
| `/orders/summary` | — | — | — | 3.9 s |
| `/reports/financial-summary` | 22 ms | 217 ms | 1.4 s | 12.9 s |
| `/reports/products` | 2 ms | 98 ms | 658 ms | 10.4 s |
| `/reports/staff-performance` | 6 ms | — | 250 ms | 3.4 s |
| `/reports/orders` | 4 ms | — | 637 ms | — |

The Admin Dashboard requests the summary, all-time products and all-time staff figures on every visit: about **17 s** of database work at one year of data.

**What the measurements showed:**
- **"Today" is cheap everywhere.** No ranged report reads whole child tables; MariaDB already runs the per-line sums only for the range (`LATERAL DERIVED`). The add-ons suspicion was wrong.
- **The cost is about 90 µs per order line**, and it scales with the range. Turning `LATERAL DERIVED` off was 2–20× slower. A covering index on consumptions made MariaDB switch plans and run slower (all-time summary 3.2 s → 12 s). After a reseed, the same query ran 3–12 s depending on the plan picked. Larger temp tables did not help.
- **Memory is a minor factor, not the cause.** XAMPP ships `innodb_buffer_pool_size=16M` (`C:\xampp\mysql\bin\my.ini`, line 144), while a year of order tables is ~250 MB of data and indexes. The reports did read from disk: about 700k buffer-pool misses during these runs. With the owner's approval the buffer pool was raised to 512 MB at runtime only, the reports were re-timed warm, and it was set back to 16 MB (confirmed by the server). The gain was modest:

  | All-time endpoint | 16 MB | 512 MB, warm |
  |---|---:|---:|
  | `/orders/summary` | 3.9 s | 2.8 s (−27%) |
  | `/reports/financial-summary` | 12.9 s | 7.7 s (−40%) |
  | `/reports/products` | 10.4 s | 8.9 s (−14%) |
  | `/reports/products`, 30d | 658 ms | 610 ms (−7%) |

- **So the time is CPU, spent executing the per-line expressions:** still about 80 µs per order line with everything in memory. The PC was also running other heavy apps at about 65% CPU, which inflates every figure here. A first draft of this section blamed the buffer pool; the trial above disproved that.

**Decisions:**
- No report query or schema change was made in 4b.1: nothing measured gave a reliable win.
- Item (c), separate "today" tiles, moves to 4b.2: it only helps once the all-time scan is gone.
- **Cheap configuration win** (the owner's change, optional): `innodb_buffer_pool_size=256M`–`512M` in `my.ini` on this 7.7 GB PC, then restart MariaDB with the control panel's clean stop. Expect 15–40% on the large reports. It is not a fix for history growth.
- **4b.2, the daily facts, is the fix that scales.** It replaces reading ~110k lines per year with summing per-day rows, so all-time figures stop growing with order volume.

#### Stage 4b.2 results (2026-11-28)

**What was built (uncommitted; migration 058 is on `amaya_test` and `amaya_perf_test` only):**
- **`database/migrations/058_sales_day_facts.sql`** adds five tables:
  - `sales_day_totals`: one row per computed closed day, with the summary tiles' counts, totals, units and COGS. A day with a row has complete facts.
  - `sales_day_product_facts`: the product report's measures per day, product line, staff member, payment method and order type.
  - `sales_month_product_facts` and `sales_fact_months`: each closed month rolled up per product line. The product report uses them when no staff, payment or order-type filter is set.
  - `sales_facts_state`: the order-event watermark.
- **`api/src/services/salesFactsService.js`** runs from the one-minute background monitor, in three steps:
  1. **Fold:** order events past the watermark delete the facts of their orders' days, and those days' months. It uses 4a's safety rules (60 s margin, locking read), and the locking read takes row locks on event rows only. Locking the orders rows could deadlock with a void.
  2. **Backfill:** every closed day without a totals row, newest first, one short transaction per day, about 3 s per run.
  3. **Rollup:** every closed month whose days all have facts.
  - Nothing on the checkout, void or revert path touches these tables.
- **`api/src/services/salesSql.js`** holds the SQL that both the live reports and the facts use, so the two cannot drift.
- **Reads:** `/orders/summary`, and `/reports/products` with its CSV export.
  - Everything is read inside one read-only consistent snapshot. Clean closed days come from facts, and whole months come from the rollup.
  - Today, days changed since the last fold, and days not computed yet come from the live query.
  - Fact and live parts are added in SQL as DECIMAL, never as floats.
- **Exceptions, by design:**
  - **Product search reads live.** It matches the raw category snapshot, which the facts store already defaulted to "Menu item".
  - **Purged menu products.** A purge sets the old lines' `product_id` to NULL through the foreign key, and writes no order event. The read maps a fact's product id through `menu_products` after grouping, which gives the same NULL with a few hundred lookups and no trigger.
  - **D1, as recommended.** An item with no cost snapshot and no ingredient cost keeps the cost price from when its day was computed.
- **Switch:** `SALES_FACTS=off` in `api/.env` makes every report read live. Until 058 is applied, reads fall back to live and the job skips quietly.

**Fixed on the way:**
- **`/reports/products` always returned zero totals.** `totals` were all zero and `total` was 0, because `const [[aggRow], [rows]] = await Promise.all([pool.query(…), …])` took the whole row list as `aggRow`. The screens read only `items`, so nothing visible changes.
- **Pages could overlap.** The product order now ends with the group key (size, category, product id), so pages never overlap.

**Measured at one year of data** (`amaya_perf_test`, median of 3, both runs back to back with the PC equally busy):

| Endpoint | Live (`SALES_FACTS=off`) | Facts |
|---|---:|---:|
| `/orders/summary` | 12,050 ms | **26 ms** |
| `/reports/products`, all-time | 20,774 ms | **74 ms** |
| `/reports/products`, 30d | 912 ms | 53 ms |
| `/reports/products`, 7d | 109 ms | 24 ms |
| `/reports/products`, today | 6 ms | 7 ms (live by design) |
| all-time products, filtered by staff or payment | 18–24 s | 0.4–0.5 s (daily rows) |

- **The facts:** 366 day rows, 101,563 daily product rows (about 277 a day, because of the staff × payment × order-type split), and 11 monthly rollups of about 120 rows each.
- **Why the monthly rollup:** with days only, the all-time product report took 0.73 s. Scanning 101k rows alone took 149 ms with XAMPP's 16 MB buffer pool. With months, it reads about 11 × 120 rows plus this month's days.
- **Backfill cost:** a year of history took about 20 s of database work. The job spreads it over about 7 minutes at 3 s a minute; after that, it computes one new day a day, plus changed days.

**Exactness:**
- The facts run's responses deep-equal the live-only run for all 15 endpoints (`measure-reports.mjs --compare`).
- The live-only run matches the 4b.1 baseline, except for two things: the products totals fix, and the today, 7d and 30d windows, which moved with the calendar.
- A direct comparison (the summary plus 14 product-report query shapes) matched for every range, filter, sort and page.
- **`tests/salesDayFacts.test.js`** (12 tests):
  - The planner: dirty days, clipping, Manila midnight, months, fragmentation.
  - Facts vs live after a backfill, a void, a partial revert, a status change and a product purge, each checked before and after the refresh.
  - The `SALES_FACTS=off` switch and the missing-table fallback.
  - A pinned list of every write to the order tables, each beside an `order_status_events` insert.
- **Mutation checks:** breaking the purge mapping, or ignoring dirty days, makes these tests fail.
- **Full suite:** 323 of 323 pass on `amaya_test`. The new test empties the facts when it finishes. Both lints and both Vite builds pass.

**Still live after 4b.2:**
- **`/reports/staff-performance?rangeKey=all`** (16–17 s at one year): done in 4b.3 below.
- **`/reports/financial-summary?rangeKey=all`:** only when "All time" is picked on the reports page.

#### Stage 4b.3 results: staff facts (2026-11-28)

**Where the time went** (`/reports/staff-performance?rangeKey=all`, one year, timed per query):

| Query | Time |
|---|---:|
| Units and COGS per staff member (the per-line pass) | 14,352 ms |
| Stock movements per user, all time / last 30 days | 307 / 509 ms |
| Unconfirmed paid order ids | 211 ms |
| Order sums per staff member | 118 ms |
| Voids per user, shifts | 34 ms, < 1 ms |

The perf seeder made no stock movements, while checkout writes one per ingredient per order. `seed-synthetic-history.mjs` now writes them, and the existing perf schema got the same rows: 485,481 movements at one year.

**What was built (still in migration 058, still on the test databases only):**
- **`sales_day_staff_facts`:** one row per day and order shape (staff member, payment method, order type, order status, voiding user).
  - It stores the live report's own order measures, evaluated per shape when the day is computed (`staffOrderMeasuresSql` in `salesSql.js`), plus the units, COGS and uncosted units of the shape's paid, not voided lines.
  - Reading is plain sums. Evaluating the 13 conditional sums at read time took 55–93 ms over 16.5k rows.
  - The rows are computed in the same transaction as the day's other facts, and invalidated with the day.
- **`sales_month_staff_facts`:** the same shape per closed month, rolled up with the product rollup. All of the report's filters are shape columns, so whole months always apply.
- **Stock movement counts:** `inventory_movement_day_counts` with a state row, folded by `api/src/utils/movementCounts.js` like 4a's ledger cache. Readers add the movements past the fold point in the same statement.
  - **Locking:** a reversal updates a movement row, so the fold's locking read uses `NOWAIT`. If a row in the range is locked, the fold gives up at once and retries on the next run. It never waits, so it cannot take part in a deadlock.
  - **Hand deletes:** a delete trigger keeps the counts exact when a folded movement is deleted by hand (test cleanup does this).
  - **Pinned rules:** the app never deletes movements, and updates only `reversed_by_movement_id`. A test pins both.
- **Unconfirmed orders:** the list now uses `order_status IN (…)` instead of `<> 'Cancelled'`. MariaDB then reads only the unconfirmed rows from `idx_orders_owner_confirmation` (294 index rows instead of every paid order): 33 → 3 ms warm. A test pins the list to the column's ENUM.
- **Still live:** users and shifts (a few a day).
- **`SALES_FACTS=off`:** now also turns off the movement counts.

**Measured at one year of data** (median of 3, live and facts runs back to back, the PC busy):

| All-time endpoint | Live (`SALES_FACTS=off`) | Facts |
|---|---:|---:|
| `/orders/summary` | 15,070 ms | **48 ms** |
| `/reports/products` | 27,071 ms | **58 ms** |
| `/reports/staff-performance` | 18,031 ms | **51 ms** |
| `/reports/staff-performance`, 30d | 466 ms | 25 ms |
| `/reports/staff-performance`, 7d | — | 13 ms |

- **One Admin Dashboard visit** (summary, all-time products, all-time staff): about **60 s → 0.16 s** of database work on this run.
- **Facts size:** 16,513 daily staff rows (about 42 a day), 12 monthly rollups and 2,190 movement-count rows.
- **Build cost:** a year's backfill took about 21 s, and the first movement fold about 8 s. The job spreads both over the first minutes.

**Exactness:**
- **Perf schema:** all 15 endpoints deep-equal the live-only run (`measure-reports.mjs --compare`). The harness now also ignores `inspectedBefore`, which is the database clock.
- **Direct comparison:** 12 staff-report query shapes matched the live twin: every range, payment, type and status filter, role, active, search and sort.
- **`tests/salesDayFacts.test.js`** (15 tests). Every facts-vs-live check now also covers the staff report and the movement counts. New tests cover:
  - an owner confirmation (its days read live until recomputed),
  - a locked movement (the fold returns "busy" within 5 s instead of waiting),
  - a hand-deleted folded movement,
  - the status-list pin.
- **Mutation checks:** ignoring the movements past the fold point, or skipping the monthly staff rollup, makes these tests fail.
- **Full suite:** 326 of 326 pass on `amaya_test`. Both lints and both Vite builds pass.

**Still live:** `/reports/financial-summary?rangeKey=all` (40–47 s at one year on this PC). It runs only when "All time" is picked on the reports page. Its daily series, channels, payments, waste and VAT figures would need their own facts.

**Live database:** apply 058 with the control panel's "Update the database". The API then computes the existing history and folds the movements within a minute.

**STAGE 5 — Optional**
- Server-Sent Events for the change feed.
- Checkout constant trimming (about −6 statements).
- List virtualization if any table grows past a few hundred rows.

---

## 9. What cannot be O(1), and should not be

- **Rendering N rows** is Ω(N) DOM work. If a list ever grows large, the fix is virtualization (render only the visible rows), not a cleverer data structure.
- **A checkout must read every line it is given:** Ω(L + A) CPU, and the bytes travel to the database once. What became O(1) is the number of round trips.
- **A full menu payload is Ω(P).** It only becomes cheaper by not sending it when nothing changed (Stage 2).
- **A report over an arbitrary range is Ω(rows in range)** unless it is pre-aggregated, in which case it is O(days in range).
- **bcrypt is a constant, slow on purpose.** Never lower the cost factor for speed. The fix is *one* compare, not a faster compare.
- **Proving the running balances right** (reconciliation) is inherently O(J). Run it rarely, not on every read.
- **The receipt barcode is Ω(n) in the order-number length**, and it is already O(n) and memoized.

---

## 10. Assumptions, tradeoffs and open checks

- **Fixed UTC+8.** This holds in the tz database from 1991 to at least 2045, and the DB session already assumes `+08:00`. If the Philippines ever adopted daylight saving, `manilaDayNumber` would have to go back to the cached formatter, and the DB offset would need changing too.
- **The change counter is per process.** That is true today (one API process). With more than one, it would move to a one-row version table bumped in the same transactions, or to Redis.
- **Out-of-band edits** (scripts, phpMyAdmin) don't bump the counter. The 5-minute safety net and the `bootId` on restart bound how stale a client can get.
- **The batched checkout SQL was exercised against a mock, not MariaDB.** Run the DB-backed suite and check the `UNION ALL` and `CASE UPDATE` plans with `EXPLAIN` on a copy before merging.
- **Prepared statements.** mysql2's `execute` prepares one server statement per distinct SQL text per connection, and the batched statements vary in text with L, A and I. That is fine at café scale (a few hundred shapes). If `max_prepared_stmt_count` errors ever appear, switch those statements to `query`, the client-side escaping that the existing bulk INSERTs already use.
- **Guard messages.** The batched stock guards no longer name the ingredient. That branch is defensive: the rows are locked `FOR UPDATE` and pre-checked earlier in the same transaction, and that pre-check still produces the named "Not enough X in Inventory" error.
- **Trigger-maintained balances** put logic in the database. Keep the comment, the migration and the reconciliation query together.
- **Daily sales facts freeze one COGS fallback (decision D1, applied in 4b.2).** An item sold with no cost snapshot and no ingredient cost keeps the product cost price from when its day was computed; the live query uses the current one. No line on live or on the test database depends on this.
- **The daily sales facts rely on order events.** Every code path that changes an order writes an `order_status_events` row in the same transaction; `tests/salesDayFacts.test.js` pins the list of write sites. A hand edit or migration that changes past orders must also empty the fact tables (058's header shows how), and the job rebuilds them.
- **Measurements come from Node 24 on the development PC.** The browser on the store PC will differ in absolute terms, but not in direction.

---

## Appendix A — Benchmark results

### A.1 Checkout round trips (mock DB; every statement counted)

| Lines | Add-ons / line | Distinct inventory rows | Original | Batched |
|---:|---:|---:|---:|---:|
| 1 | 0 | 3 | 31 | 30 |
| 1 | 1 | 4 | 34 | 32 |
| 3 | 1 | 14 | 50 | 32 |
| 5 | 2 | 25 | 72 | 32 |
| 10 | 2 | 53 | 120 | 32 |
| 25 | 2 | 129 | 256 | 32 |
| 50 | 2 | 274 | 501 | 32 |
| 100 | 2 | 458 | 885 | 32 |

(Worst case: every product has its own ingredients. In a real café drinks share milk, cups and ice, so I is smaller.)

Breakdown for 5 lines × 2 add-ons (original → batched): sizes 5 → 1, add-ons 10 → 1, inventory decrements 25 → 1, line inserts 5 → 1 (+1 id read). Everything else is unchanged: settings 1, BEGIN 1, order-number check 1, shift lock 1, product lock 1, recipes 2, inventory lock 1, order + status event 2, bulk inserts 3, ledger 10, COMMIT 1, reload 3.

Fuzz: 1,000 random orders → 797 with byte-identical writes, 203 with the identical error (52 unknown size, 48 unavailable product, 55 not enough stock, 48 unknown add-on). 7,618 add-ons were sent in lower case and still matched.

### A.2 `GET /menu` mapping (admin view, median ms per request)

| Products | Rows | Current | Grouped | Speed-up |
|---:|---:|---:|---:|---:|
| 50 | 890 | 1.51 | 1.19 | 1.3× |
| 100 | 1,780 | 2.69 | 2.29 | 1.2× |
| 200 | 3,560 | 6.20 | 4.67 | 1.3× |
| 400 | 7,120 | 16.91 | 9.28 | 1.8× |
| 800 | 14,240 | 52.55 | 18.06 | 2.9× |

Growth exponent (log-log slope from 50 to 800): current 1.28, grouped 0.98. Output deep-equal at every size.

### A.3 `StaffMenu` `outOfStockSet` (median ms per menu refresh)

| Products | Current | Indexed |
|---:|---:|---:|
| 50 | 1.03 | 1.02 |
| 100 | 1.97 | 1.93 |
| 200 | 2.41 | 2.41 |
| 400 | 7.80 | 4.87 |
| 800 | 16.97 | 16.15 |
| 1,600 | 35.84 | 32.46 |

Growth exponents 1.02 vs 1.00: quadratic on paper, linear in practice. Identical blocked sets at every size. Render-path scans: 5.3 → 3.8 µs per render (P = 100, C = 10) and 45.2 → 5.2 µs (P = 400, C = 30).

### A.4 Date and money formatting

| | Current | Cached Intl | Arithmetic |
|---|---:|---:|---:|
| `getManilaDateString`, one call | 90.2 µs | 2.3 µs | 0.1 µs (day number) |
| `isToday` over 500 orders | 128.57 ms | 1.373 ms (94×) | 0.087 ms (1,473×) |
| `formatManilaTime`, one call | 75.8 µs | 1.10 µs (69×) | — |
| `formatManilaDateTime`, one call | 78.6 µs | 1.40 µs (56×) | — |
| `peso()`, one call | 39.5 µs | 1.40 µs (28×) | — |

The fixed UTC+8 day arithmetic agreed with the tz database for every year sampled from 1991 to 2045.

### A.5 Login, network floor, polling

- bcryptjs compare at cost 12: **241 ms** (median of 5).

  | Cashiers | Right password (avg) | Wrong password | Targeted |
  |---:|---:|---:|---:|
  | 2 | 361 ms | 723 ms | 241 ms |
  | 4 | 602 ms | 1,204 ms | 241 ms |
  | 6 | 843 ms | 1,686 ms | 241 ms |
  | 8 | 1,084 ms | 2,168 ms | 241 ms |
  | 12 | 1,566 ms | 3,131 ms | 241 ms |

- Loopback TCP round trip: median 20 µs, p95 38 µs. That is the floor under one MariaDB statement.
- One `GET /orders` poll (500 orders, 1,233 lines) when nothing changed:
  - body: 695 KB
  - API map + `JSON.stringify`: 3.38 ms (plus 3 SQL queries)
  - browser `JSON.parse`: 1.41 ms
  - normalise + merge: 0.24 ms. A keyed sort measured 0.18 ms, which is negligible, so it is not recommended.
- Change-counter poll: 33 bytes.

---

## Appendix B — Checkout batching diff

Generated from the working-tree `orders.js` (which includes the uncommitted `station_name` change). It applies cleanly to that file. 94 lines are added and 41 removed. Verified against the mock DB as described in Appendix A.1; not yet run against MariaDB.

```diff
diff --git a/api/src/routes/orders.js b/api/src/routes/orders.js
--- a/api/src/routes/orders.js
+++ b/api/src/routes/orders.js
@@ -8,4 +8,5 @@ import { loadBusinessSettings } from "./settings.js";
 import {
   findUnusedOrderNumber,
+  groupRowsByKey,
   loadOrderByNumber,
   loadOrders,
@@ -27,4 +28,21 @@ export { selectRecipe };
 const router = Router();
 
+// Subtract an amount from one numeric column on many rows in a single UPDATE, refusing any row that
+// would go below zero. pairs = [[id, amount], ...]. If a row is refused this throws, and the caller's
+// transaction rolls back, so an order never half-applies. table and column are code constants.
+async function decrementGuarded(connection, table, column, pairs, message) {
+  if (!pairs.length) return;
+  const amountById = pairs.map(() => "WHEN ? THEN ?").join(" ");
+  const amountParams = pairs.flat();
+  const [result] = await connection.execute(
+    `UPDATE ${table}
+        SET ${column} = ${column} - CASE id ${amountById} END
+      WHERE id IN (${pairs.map(() => "?").join(",")})
+        AND ${column} >= CASE id ${amountById} END`,
+    [...amountParams, ...pairs.map(([id]) => id), ...amountParams],
+  );
+  if (result.affectedRows !== pairs.length) throw httpError(409, message);
+}
+
 router.get("/summary", requireAuth, requireRole("admin"), async (_request, response) => {
   response.json(await loadOrderSummary());
@@ -150,13 +168,39 @@ router.post("/", requireAuth, requireRole("admin", "staff"), async (request, res
     let subtotal = 0;
 
-    for (const { item, productId, quantity } of validatedItems) {
+    // Sizes for every product in one round trip (was one query per line). Matching stays in JS below.
+    const [sizeRows] = await connection.execute(
+      `SELECT id, product_id, label, price FROM product_sizes
+        WHERE product_id IN (${lockProductMarks})
+        ORDER BY display_order ASC, id ASC`,
+      sortedProductIds,
+    );
+    const sizesByProduct = groupRowsByKey(sizeRows, "product_id");
+
+    // Every requested add-on in one round trip (was one query per add-on). Each UNION ALL branch is
+    // the old single-add-on query, so `pa.label = ?` still compares with the column's collation
+    // (case- and accent-insensitive): "pearl" keeps matching "Pearl".
+    const addonRequests = [];
+    const addonKeysByLine = validatedItems.map(({ item, productId }) => {
+      const names = Array.isArray(item.addons) ? [...new Set(item.addons.map((addon) => String(addon).trim()).filter(Boolean))] : [];
+      return names.map((name) => addonRequests.push([productId, name]) - 1);
+    });
+    const addonsByKey = new Map();
+    if (addonRequests.length) {
+      const [addonRows] = await connection.execute(
+        addonRequests.map((_, key) => `SELECT ${key} AS request_key, pa.label, pa.price, pa.inventory_item_id, pa.quantity_used, pa.usage_unit,
+                i.name AS inventory_name, i.unit AS inventory_unit
+           FROM product_addons pa LEFT JOIN inventory_items i ON i.id = pa.inventory_item_id
+          WHERE pa.product_id = ? AND pa.label = ?`).join(" UNION ALL "),
+        addonRequests.flat(),
+      );
+      for (const row of addonRows) addonsByKey.set(Number(row.request_key), row);
+    }
+
+    for (const [lineIndex, { item, productId, quantity }] of validatedItems.entries()) {
       const product = productsById.get(productId);
       if (!product || !product.is_available) throw httpError(409, "A selected menu item is unavailable.");
 
       const requestedSizeLabel = String(item.size || "Regular").trim().slice(0, 80);
-      const [productSizes] = await connection.execute(
-        "SELECT id, label, price FROM product_sizes WHERE product_id = ? ORDER BY display_order ASC, id ASC",
-        [productId],
-      );
+      const productSizes = sizesByProduct.get(productId) || [];
       let size = productSizes.find(
         (s) => String(s.label || "").trim().toLowerCase() === requestedSizeLabel.toLowerCase(),
@@ -171,14 +215,7 @@ router.post("/", requireAuth, requireRole("admin", "staff"), async (request, res
       if (!size) throw httpError(400, `The selected size for ${product.name} is no longer available.`);
       const canonicalSizeLabel = String(size.label).trim().slice(0, 80);
-      const addonNames = Array.isArray(item.addons) ? [...new Set(item.addons.map((addon) => String(addon).trim()).filter(Boolean))] : [];
       const addonPrices = [];
-      for (const addonName of addonNames) {
-        const [[addon]] = await connection.execute(
-          `SELECT pa.label, pa.price, pa.inventory_item_id, pa.quantity_used, pa.usage_unit,
-                  i.name AS inventory_name, i.unit AS inventory_unit
-             FROM product_addons pa LEFT JOIN inventory_items i ON i.id = pa.inventory_item_id
-            WHERE pa.product_id = ? AND pa.label = ?`,
-          [productId, addonName],
-        );
+      for (const key of addonKeysByLine[lineIndex]) {
+        const addon = addonsByKey.get(key);
         if (!addon) throw httpError(400, `An add-on for ${product.name} is no longer available.`);
         const stockQuantityPerServing = toInventoryQuantity(addon.quantity_used, addon.usage_unit || addon.inventory_unit, addon.inventory_unit);
@@ -429,14 +466,13 @@ router.post("/", requireAuth, requireRole("admin", "staff"), async (request, res
     );
 
-    for (const [inventoryItemId, ingredient] of inventoryNeeds) {
-      if (ingredient.required <= 0) continue;
-      const [stockResult] = await connection.execute(
-        "UPDATE inventory_items SET quantity = quantity - ? WHERE id = ? AND quantity >= ?",
-        [ingredient.required, inventoryItemId, ingredient.required],
-      );
-      if (!stockResult.affectedRows) {
-        throw httpError(409, `${ingredient.inventoryName} stock changed while the order was being placed. Please try again.`);
-      }
-    }
+    // Every ingredient decrement in one statement (was one UPDATE per ingredient). The rows are
+    // already locked FOR UPDATE above, so the guard stays a safety net, as it was before.
+    await decrementGuarded(
+      connection,
+      "inventory_items",
+      "quantity",
+      [...inventoryNeeds].filter(([, need]) => need.required > 0).map(([inventoryItemId, need]) => [inventoryItemId, need.required]),
+      "Inventory stock changed while the order was being placed. Please try again.",
+    );
 
     let orderTotalCogs = 0;
@@ -444,14 +480,15 @@ router.post("/", requireAuth, requireRole("admin", "staff"), async (request, res
     const movementRows = [];
     const addonRows = [];
-    for (const line of lineItems) {
-      // Only non-recipe products track stock via menu_products.stock_quantity (recipe items track ingredients).
-      if (!line.hasRecipe) {
-        const [stockResult] = await connection.execute(
-          "UPDATE menu_products SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity >= ?",
-          [line.quantity, line.product.id, line.quantity],
-        );
-        if (!stockResult.affectedRows) throw httpError(409, `${line.product.name} stock changed while the order was being placed. Please try again.`);
-      }
+    // Only non-recipe products track stock via menu_products.stock_quantity (recipe items track
+    // ingredients). One guarded decrement per product for the whole order (was one UPDATE per line).
+    await decrementGuarded(
+      connection,
+      "menu_products",
+      "stock_quantity",
+      [...nonRecipeProductTotals].map(([productId, entry]) => [productId, entry.totalQty]),
+      "A menu item's stock changed while the order was being placed. Please try again.",
+    );
 
+    const preparedLines = lineItems.map((line) => {
       const lineConsumptions = line.inventoryConsumptions.map((ingredient) => {
         const quantityUsed = Math.round(ingredient.quantityPerServing * line.quantity * 1000000) / 1000000;
@@ -476,13 +513,29 @@ router.post("/", requireAuth, requireRole("admin", "staff"), async (request, res
       }
 
-      const [createdItem] = await connection.execute(
-        `INSERT INTO order_items (order_id, product_id, product_name_snapshot, category_name_snapshot, quantity, size_label, sugar_level, unit_price, unit_cost_snapshot, instructions)
-         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
-        [created.insertId, line.product.id, line.product.name, line.product.category || "Menu item", line.quantity, line.sizeLabel, line.sugarLevel, line.unitPrice, itemUnitCostSnapshot, line.instructions],
-      );
+      return { line, lineConsumptions, itemUnitCostSnapshot };
+    });
+
+    // Every order line in one INSERT, then their ids in one SELECT (was one INSERT per line).
+    // Rows from one INSERT get increasing AUTO_INCREMENT ids in VALUES order, so ORDER BY id
+    // lines the ids back up with preparedLines.
+    await connection.query(
+      `INSERT INTO order_items (order_id, product_id, product_name_snapshot, category_name_snapshot, quantity, size_label, sugar_level, unit_price, unit_cost_snapshot, instructions)
+       VALUES ?`,
+      [preparedLines.map(({ line, itemUnitCostSnapshot }) => [created.insertId, line.product.id, line.product.name, line.product.category || "Menu item", line.quantity, line.sizeLabel, line.sugarLevel, line.unitPrice, itemUnitCostSnapshot, line.instructions])],
+    );
+    const [itemIdRows] = await connection.execute(
+      "SELECT id FROM order_items WHERE order_id = ? ORDER BY id ASC",
+      [created.insertId],
+    );
+    if (itemIdRows.length !== preparedLines.length) {
+      throw httpError(500, "Some order lines were not saved. Please try again.");
+    }
+
+    preparedLines.forEach(({ line, lineConsumptions }, lineIndex) => {
+      const orderItemId = Number(itemIdRows[lineIndex].id);
       for (const ingredient of lineConsumptions) {
         consumptionRows.push([
           created.insertId,
-          createdItem.insertId,
+          orderItemId,
           orderNumber,
           line.product.name,
@@ -514,7 +567,7 @@ router.post("/", requireAuth, requireRole("admin", "staff"), async (request, res
       }
       for (const addon of line.addonPrices) {
-        addonRows.push([createdItem.insertId, addon.label, addon.price]);
+        addonRows.push([orderItemId, addon.label, addon.price]);
       }
-    }
+    });
 
     if (consumptionRows.length > 0) {
```

---

## Appendix C — Reproducing the measurements

The measurements came from small Node scripts, run from a temporary folder outside the repository. Each one imports the real modules from this repo, and none of them opens a database connection.

| Script | Measures |
|---|---|
| `checkout_roundtrips.mjs` | Builds the batched `orders.js` from the real source, counts statements per order size, and fuzzes 1,000 orders for identical writes and errors |
| `menu_list.mjs` | `toProduct` mapping, current vs grouped; asserts deep equality |
| `cart_stock.mjs` | `outOfStockSet` with linear vs indexed `findProductById`; render-path scans |
| `dates.mjs` | `getManilaDateString` vs cached formatter vs day arithmetic; tz-database agreement 1991–2045 |
| `formatters.mjs` | `formatManilaTime`, `formatManilaDateTime`, `peso` vs cached Intl |
| `login_rtt_poll.mjs` | bcryptjs cost-12 compare; loopback TCP round trip; the cost of one unchanged orders poll |
| `design_checks.mjs` | `withLocaleDefaults` vs `toLocale*String`; change-feed bump semantics |
| `await_in_loop.mjs` | ESLint `no-await-in-loop` across `api/src` |

To keep them, move them to `scripts/perf/` and replace their absolute repository path with one relative to the script.
