# Fix plan: stock movement counts refresh (`NOWAIT` syntax error)

Written 2026-12-08. This is the first step before testing GCash on Railway.

## The problem

Railway logs show this error once a minute, on the live API (deploy `d9ae9b33`, commit `69f85c1`):

```
Stock movement counts refresh failed: You have an error in your SQL syntax; ... near 'NOWAIT' at line 5
```

The one-minute monitor in `api/src/server.js` calls `refreshMovementCounts()`, and that function never succeeds. The result is that `inventory_movement_day_counts` never gets folded. The staff report's "inventory actions" count still works, because it adds a live count of every movement past the fold point. It gets slower as the movements table grows, and the error log fills with noise.

## Root cause

`api/src/utils/movementCounts.js:76` ends the locking read with:

```sql
LOCK IN SHARE MODE NOWAIT
```

MySQL 8 only accepts `NOWAIT` after the new syntax (`FOR SHARE` or `FOR UPDATE`). The old `LOCK IN SHARE MODE` cannot take `NOWAIT`, so the statement fails to parse.

## Second problem hiding behind the first

When a `NOWAIT` read hits a locked row, MySQL returns error **3572** (`ER_LOCK_NOWAIT`). The code only catches **1205** (`ER_LOCK_WAIT_TIMEOUT`, line 18 and line 39). Once the syntax is fixed, a busy row would throw instead of returning `{ skipped: "busy" }`, and the error log would fill up again. The comment on lines 11 to 13 says it should "give up at once and retry on the next run", so catching 3572 is what the code already intends.

## Update after implementing

Local MySQL is XAMPP **MariaDB 10.4.32**, while Railway runs MySQL 8. MariaDB accepts `LOCK IN SHARE MODE NOWAIT` but has no `FOR SHARE`, and MySQL 8 is the opposite. That is why the bug never showed up locally. The portable form is `FOR UPDATE NOWAIT`, which both accept, so that is what was used instead of `FOR SHARE NOWAIT`. MariaDB reports a busy row as error 1205, MySQL 8 as 3572, and both are now caught.

## Changes

1. In `api/src/utils/movementCounts.js`:
   - Line 76: `LOCK IN SHARE MODE NOWAIT` becomes `FOR SHARE NOWAIT`.
   - Add `const ER_LOCK_NOWAIT = 3572;` next to the other error constants.
   - In `refreshMovementCounts`, treat 3572 like 1205 and return `{ skipped: "busy", folded, foldedThrough }`.
2. Nothing else changes. No migration is needed, because the tables already exist from migration 058.

## Checks before deploying

1. **MySQL version.** `FOR SHARE` and `NOWAIT` need MySQL 8.0.1 or newer (or MariaDB 10.3+ for `NOWAIT`, which uses a different form). Run `SELECT VERSION();` on local MySQL and on Railway's MySQL service. If local is MariaDB, `FOR SHARE` will not parse there. In that case use `FOR UPDATE NOWAIT`, which both accept.
2. **`GROUP BY` with a locking read.** Confirm in a local test that `SELECT ... GROUP BY ... FOR SHARE NOWAIT` runs on this MySQL version. If it is rejected, split it into a locking `SELECT id ... FOR SHARE NOWAIT` followed by the grouped count.
3. **Tests.** Run `tests/salesDayFacts.test.js`, which covers `movementCounts`. Add a case that locks one movement row in a second connection and expects `{ skipped: "busy" }` instead of a throw.
4. **Local run.** Start the API locally, wait for two monitor ticks, and check there is no `refresh failed` line. Then check that `inventory_movement_counts_state.folded_through_id` has moved forward.

## Deploy

1. Commit only `api/src/utils/movementCounts.js` and its test. Leave the unrelated dashboard and expense board changes out.
2. This fix has to reach `main` so that Railway picks it up. Railway currently deploys from `main`. The branch with the GCash work is `feat/gcash-paymongo-qrph`, so decide whether the fix goes on its own branch first or travels with the merge.
3. After the deploy, check the Railway logs for 5 minutes. The `refresh failed` line should be gone.
4. Confirm `folded_through_id` is advancing on Railway's database.

## Rollback

Revert the single commit. The old behavior is the same error as today, with no data changes. Nothing is written until a fold succeeds, and a fold only adds counts for movements past `folded_through_id`.

## After this fix

Next steps, in order:

1. Run the GCash tests (`tests/gcashGateway.test.js`) locally.
2. Merge the GCash branch into `main` (after sorting out the uncommitted dashboard files).
3. Add the PayMongo test keys and webhook secret on Railway, then set `GCASH_GATEWAY_ENABLED=true`. The keys have to be pasted in by the owner.
4. Point PayMongo's webhook to `https://amaya-api-production-7e65c2fe.up.railway.app/api/webhooks/paymongo`.
5. Run a test-mode GCash payment and check that it lands in account 1020 and in the `gcash_sales` line, and not in drawer cash.
