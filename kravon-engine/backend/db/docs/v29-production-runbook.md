# v29 (inventory purchasing — expand) production runbook

**Status: NOT APPROVED FOR PRODUCTION.** Execution requires the founder's explicit approval of this runbook,
after the restored-copy rehearsal (step 0) has passed.

Scope: `db/migrations/v29-inventory-purchasing-expand.js` only. **Out of scope** (separately approved, never
bundled): v21, the roles repair, v28, v30, enabling `has_inventory` for any tenant, any application deploy.
v29 changes no application code — nothing is redeployed; the migration runs from a checkout of the reviewed commit.

All commands run from `kravon-engine/backend` at the reviewed commit, with `DATABASE_URL` set to the target.

## 0. Prerequisites (before the window)

1. Fresh Railway backup taken; restored into a **separate, isolated** PostgreSQL 17 instance; restore verified.
2. Rehearsal on the restored copy — never production credentials:
   ```
   node db/scripts/rehearse-v29-on-copy.js --target-url "<restored-copy-url>" --identify
   # inspect host, database, start time, data recency, migration history — then:
   node db/scripts/rehearse-v29-on-copy.js --target-url "<restored-copy-url>" --confirm-identity <token> --out rehearsal/
   ```
   Must end `PASS`. If step 1 (schema vs audited catalog) fails, **stop**: production has drifted since the
   2026-10-21 audit — re-audit before anything else.
3. Record from `rehearsal/rehearsal-report.json`: `v29.wall_ms`, `v29.statements`, `latency.median_ms`, lock samples.
4. Confirm the checked-out commit and file checksums equal those in the approval request.

## 1. Window

- Low traffic; no deploy in flight; nobody editing restaurant settings or outlets (those writes pause during v29).
- `has_inventory` is false for every tenant (pre-check below proves it) and stays false.
- Run from a host close to the database (e.g. inside Railway) — the lock window ≈ statements × round-trip time.

## 2. Pre-checks — read-only; any failure = ABORT

```
node db/scripts/schema-snapshot.js --compare test/fixtures/production-history/production-catalog-2026-10-21.json
node db/migrations/v29-inventory-purchasing-expand.js --check
node db/scripts/schema-snapshot.js --out prod-before-schema.json
node db/scripts/data-fingerprint.js --out prod-before-data.json
```
And `SELECT count(*) FROM tenant.restaurants WHERE has_inventory` must be `0`.

## 3. Execute

```
node db/migrations/v29-inventory-purchasing-expand.js
```
Expected: every step `✓`, ending `✓ All steps applied and v29 recorded.` One transaction: on any error it
prints `rolled back, nothing changed` and production is exactly as before.

Lock timeout (`lock_timeout = 5s`): the migration aborts cleanly rather than queue. Retry **once** in a quieter
moment; if it times out again, ABORT and investigate what holds locks (`pg_stat_activity`).

## 4. Post-validation — read-only

```
node db/scripts/verify-v29.js
node db/scripts/data-fingerprint.js --compare prod-before-data.json --allow-migration v29 --allow-seeded platform.currencies
node db/scripts/schema-snapshot.js --compare test/fixtures/production-history/expected-catalog-after-v29.json
```
Then smoke: `/config` for all four tenants, dashboard login, tenant pages load.

## 5. If something fails — diagnose before acting

**Do not roll back merely because a smoke test fails.** First decide whether v29 is the cause:

| Signal | Attributable to v29? |
|---|---|
| `verify-v29` ✗, schema compare ✗ on v29 objects, fingerprint shows changed legacy data | Yes |
| Error mentions `platform.currencies`, new `inventory.*` objects, new constraint names (`chk_movement_*`, `fk_inv_*`, `uq_*`) | Yes |
| Error unrelated to those objects; same behaviour reproducible pre-v29 (compare the rehearsal's pre/post E2E runs) | No — fix forward; do not roll back |
| Lock waits on `tenant.restaurants` / `tenant.locations` writes during the window | Expected, transient; clears at commit |

### 5a. Schema rollback — only for a defect in v29 itself, while no feature data exists

```
node db/migrations/rollback/v29-inventory-purchasing-expand.down.js --check
node db/migrations/rollback/v29-inventory-purchasing-expand.down.js
node db/scripts/schema-snapshot.js --compare prod-before-schema.json
node db/scripts/data-fingerprint.js --compare prod-before-data.json
```
The rollback **refuses** (and changes nothing) if any invoice, line, import batch, alias, invoice-posted
movement, new-code cost data, located multi-outlet movement exists, or if v30 is recorded. It only ever drops
what v29 added; the values it drops are derived copies of legacy columns.

### 5b. Recovery — when rollback is refused or unsafe

Applies once the feature has been used (or after v30). Never force a destructive rollback.

1. **Stop writes to the affected area** — keep/turn `has_inventory` off for affected tenants (the API is gated
   by `requireFeature('has_inventory')`); for wider damage, put the platform in maintenance.
2. **Capture state** — `schema-snapshot --out`, `data-fingerprint --out`, logs.
3. **Prefer a reviewed corrective migration (forward fix)** — data written since the backup is preserved.
4. **Restore from backup only as a last resort** — into a new instance, verified, then cut over; every write
   since the backup is lost and must be reconciled. Requires explicit approval.

## Abort criteria (any one)

- Backup not taken, or restore not verified.
- Restored-copy rehearsal not `PASS`, or checksums/commit differ from the approved ones.
- Pre-check schema compare fails (drift since audit) or `v29 --check` fails.
- `has_inventory` true for any tenant.
- Second lock timeout.
- Post-validation fails → 5 (diagnose) → 5a only if attributable to v29.
