# Supabase staging security task — execution contract

Target: staging project `iqjhfujkydczrfsarnth` (`maryam-hospital-staging`), PostgreSQL 17.12.
Forbidden target: production project `nqjoihomdalfswoidzme`. Do not connect, inspect with write-capable tools, migrate, alter, or deploy to production.

## Before changing anything
1. Verify the connected project reference is exactly `iqjhfujkydczrfsarnth`. Stop if it is not.
2. Run read-only catalog/schema checks against staging. Compare current schema to `maryam_hms_staging_baseline.sql`, `supabase/staging-security-preflight.sql`, and existing functions/triggers. Do not apply the baseline.
3. Confirm the live signatures and definitions of all five inventory RPCs, `apply_sale_stock()`, user creation RPC, relevant table grants, RLS, Vault grants, and current trigger behavior.
4. Return the exact read-only findings before any migration is applied.

## Required dedicated migration
Prepare a new, narrowly scoped migration file; do not run or replace `supabase/rpc.sql` and do not drop appointment constraints/indexes.

Implement:
- A dedicated `inventory_owner` NOLOGIN role with no SUPERUSER/BYPASSRLS and only the minimum required privileges.
- A secure secret lookup/verification design. Review and harden Vault ACLs; current audit found service_role had Vault usage and SELECT access, so do not assume Vault secrets are hidden from service_role. Do not expose secrets through a callable public RPC.
- PostgreSQL canonical JSON and HMAC-SHA256 verification that exactly matches Node's `inventory-assertion.js`. Before integration, define fixed cross-language vectors covering nested objects, arrays, nulls, strings, integers, decimals, and key ordering. Resolve JSONB numeric/key-order differences explicitly; do not guess.
- Verify assertion version, key id, actor UUID, operation, exact args hash, issued/expiry times (TTL max 120 seconds), signature, active actor and permitted role.
- Consume a unique nonce exactly once in the same transaction as the protected operation; reject replay.
- Bind the verified actor to transaction-local context for the existing sale trigger. The trigger must not trust unsigned caller-set GUC values.
- Protect these existing inventory RPCs: `create_medicine`, `update_medicine`, `adjust_medicine_stock`, `record_medicine_sale`, plus secure initial Admin bootstrap and Admin-authorized user activate/deactivate RPC.
- Keep the existing `sales AFTER INSERT` trigger as the ONLY stock deduction and Sale movement mechanism. `record_medicine_sale` must insert the sale only; never decrement stock or insert a second Sale movement.
- Ensure SECURITY DEFINER functions have fixed safe search_path, strict input validation, narrow EXECUTE grants, and no PUBLIC/anon/authenticated access unless specifically required and justified.
- Do not revoke direct table writes until every affected backend API write path has a tested replacement. Inventory and user-status paths must use signed RPCs; other application write routes must remain functional.

## Backend integration expected after SQL contract is proven
- Use `inventory-assertion.js` and request-scoped Supabase client support in `supabase.js`; never mutate the shared singleton headers.
- Assertion actor must come from verified `req.user.dbId`, never request body.
- Sign only protected RPCs. Preserve all existing API response shapes and role checks.
- Replace direct `app_users` status UPDATE with the new status RPC; prevent self-deactivation and require active Admin.
- Make bootstrap one-time, race-safe, and unusable after initial Admin exists. Never leave bootstrap credentials in Git or frontend.
- Do not change unrelated patient/doctor/appointment/invoice behavior.

## Mandatory tests on staging
Use synthetic records only. Verify:
1. Node/Postgres canonicalization and HMAC fixed vectors match byte-for-byte.
2. Valid assertion succeeds; bad signature, wrong key id, actor, role, operation, args, future iat, expired assertion and TTL over 120 fail.
3. Reusing the same nonce fails, including concurrent/replayed requests.
4. Sale decrements stock exactly once and creates exactly one Sale movement through the existing trigger; failed sale changes neither stock nor movements.
5. Opening stock, stock update and restock preserve expected movement snapshots.
6. Bootstrap succeeds once only, is race-safe, and cannot be reused.
7. User status RPC permits only active Admin, rejects self-deactivation and invalid target, and persists active/inactive status.
8. Existing doctor assigned-patient restrictions and application regression tests remain passing.
9. Verify effective grants/RLS/Vault access after migration and confirm no secrets in logs, SQL source, Git, or client bundle.

## Apply/approval gate
Do not apply any migration or provision/rotate secrets until the user explicitly approves the reviewed staging migration and the exact staging project reference has been re-confirmed. Never apply anything to production. After approval, apply only the new dedicated migration to staging, provision secrets through a protected secret manager, run tests, and report exact evidence.

## Required hand-back
Return:
- verified project ref and database version;
- read-only findings;
- complete migration SQL and its repository path;
- exact SQL apply result;
- secret names and where they were provisioned (never reveal values);
- test results with actual evidence;
- post-migration grants/RLS/Vault audit;
- any remaining blockers.
If any requirement cannot be safely completed, stop and explain precisely. Do not claim PASS without execution evidence.
