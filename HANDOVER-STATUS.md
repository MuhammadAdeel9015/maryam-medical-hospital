# Maryam Medical Hospital — Handover Status

## Repository
- Project: Maryam Medical Hospital
- Working branch: `staging-security`
- Production branch/database must remain unchanged until a separately approved release.
- Staging Supabase project: `iqjhfujkydczrfsarnth` (`maryam-hospital-staging`).
- Production Supabase project: `nqjoihomdalfswoidzme` — do not run staging SQL here.

## Verified in this work
- GitHub Actions workflow: `.github/workflows/staging-security-ci.yml`.
- Latest verified workflow run at the time this document was written: run #4, commit `882ea97ee4e89f31dcc74da148922e12021d9658`.
- CI completed successfully: `npm ci`, `npm run check`, and `npm test`.
- Node assertion helper and unit tests exist in `inventory-assertion.js` and `test/inventory-assertion.test.js`.
- Request-scoped Supabase client support exists in `supabase.js`; it avoids mutating shared client headers.
- Existing inventory API tests verify authenticated actor IDs are used and that sales are sent once through the sale RPC.
- Existing sales AFTER INSERT trigger remains the stock deduction mechanism; do not add a second deduction in the sale RPC.
- Doctor-to-assigned-patient access tests are present.

## Not yet completed — release blockers
1. The Node HMAC assertion helper is not yet integrated with the inventory RPC calls.
2. Matching PostgreSQL canonicalization/signature verification and fixed cross-language test vectors are not yet implemented/verified.
3. Replay/nonce consumption and transaction-bound actor context are not yet verified in the database.
4. Secure one-time Admin bootstrap and Admin-authorized user activate/deactivate RPC are not yet completed end-to-end.
5. Direct table write permissions have not been restricted. Do not revoke them until all replacement API paths are implemented and tested.
6. Staging migration has not been applied and no signing secret has been provisioned.
7. No production migration or deployment has been performed as part of this security work.

## Important database findings from the staging read-only audit
- PostgreSQL 17.12; `pgcrypto` is installed.
- Existing inventory RPCs are SECURITY INVOKER and owned by postgres.
- The existing sales trigger is enabled and is attached to the sales table.
- `previous_stock` and `resulting_stock` columns already exist.
- The `inventory_owner` role was absent at audit time.
- Staging Vault privileges require hardening review; `service_role` had Vault access at audit time. Do not assume a Vault secret is hidden from service_role.
- RLS was enabled on the audited application tables, but no policies were found in that audit.
- The legacy `supabase/rpc.sql` is not a safe blanket migration: it has unrelated appointment constraint changes and an unsafe sale implementation that can double-deduct stock when combined with the existing trigger. It also omits `create_medicine` and `update_medicine`.

## Safe next steps
1. Confirm the current staging schema against `maryam_hms_staging_baseline.sql` and the read-only preflight; never run the staging baseline on production.
2. Design and review a dedicated staging-only security migration. It must create a constrained NOLOGIN owner role, restrict Vault access, implement canonical HMAC verification, enforce actor/role/op/args/expiry checks, consume each nonce once, and bind the verified actor to the current transaction.
3. Add the Admin bootstrap and user-status RPCs; update backend calls to sign only the intended RPCs using the authenticated server-side user ID.
4. Add cross-language fixed test vectors and staging integration tests, including replay, wrong actor/role/op/args, expiry, bootstrap reuse, status authorization, and sale trigger single-deduction behavior.
5. Apply the reviewed migration to staging only after explicit approval and provision secrets through a protected secret store. Do not put secrets in Git, SQL source, logs, or frontend variables.
6. Only after staging passes, prepare a separate production change plan and obtain explicit approval. Do not promote the staging baseline or staging secrets to production.


## Latest staging audit update (reported by the Supabase-connected session)
- Staging identity was reported as confirmed: `maryam-hospital-staging`, ref `iqjhfujkydczrfsarnth`, status `ACTIVE_HEALTHY`, PostgreSQL 17.12.
- The later audit reported baseline `maryam_hms_staging_baseline_v1`, 11 public tables with RLS enabled and zero public policies, one active Admin (one total user), and no `inventory_owner` role or `inventory_private` schema.
- It confirmed the existing sales AFTER INSERT trigger is enabled and must remain the sole stock-deduction mechanism.
- It again reported broad `service_role` table writes and Vault schema/secret-read/secret-management access; these require a carefully scoped review before any privilege changes.
- The staging session reported that the one-time Admin bootstrap latch must start closed because an Admin already exists. Do not create another initial Admin.
- These are findings reported by the connected Supabase session; this repository session has not independently re-queried the database.

## Current GitHub task document
- `supabase/SUPABASE-STAGING-SECURITY-TASK.md` contains the detailed migration, implementation, approval, and test contract for the Supabase session.
- `.env.example` now documents placeholders for `HMS_INVENTORY_HMAC_SECRET`, `HMS_INVENTORY_SIGNING_KID`, and `HMS_INVENTORY_ASSERTION_TTL_SECONDS`. No secret values are committed.
- Latest commits must pass CI before being treated as verified. The earlier successful CI run does not cover these newest commits.

## Handover warning
The successful CI run proves the committed Node syntax/unit/route tests pass. It does **not** prove that the database security migration is deployed or that production is ready. Treat the security work as in progress until the release blockers above are closed.
