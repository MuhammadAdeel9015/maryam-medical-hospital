-- Maryam Medical Hospital: read-only staging security preflight
-- Run ONLY after independently selecting Supabase staging project:
-- iqjhfujkydczrfsarnth (maryam-hospital-staging).
-- This file contains SELECT statements only. It does not generate secrets,
-- change grants, create objects, apply migrations, or write application data.

SELECT current_database() AS database_name,
       current_user AS executing_role,
       current_setting('server_version') AS postgres_version,
       now() AS checked_at;

-- Role capabilities relevant to SECURITY DEFINER ownership.
SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
       rolcanlogin, rolreplication, rolbypassrls
FROM pg_roles
WHERE rolname IN ('postgres','service_role','anon','authenticated','inventory_owner')
ORDER BY rolname;

-- Vault schema and object privileges. Do not return secret values.
SELECT n.nspname AS schema_name,
       has_schema_privilege(r.rolname, n.oid, 'USAGE') AS has_usage
FROM pg_namespace n
CROSS JOIN (VALUES ('postgres'),('service_role'),('anon'),('authenticated'),('inventory_owner')) r(rolname)
WHERE n.nspname IN ('vault','supabase_vault')
ORDER BY n.nspname, r.rolname;

SELECT table_schema, table_name, grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema IN ('vault','supabase_vault')
  AND table_name IN ('secrets','decrypted_secrets')
ORDER BY table_schema, table_name, grantee, privilege_type;

-- Existing relevant RPC signatures, owners, security mode, search_path and ACL.
SELECT n.nspname AS schema_name,
       p.proname AS function_name,
       pg_get_function_identity_arguments(p.oid) AS identity_arguments,
       pg_get_userbyid(p.proowner) AS owner,
       p.prosecdef AS security_definer,
       p.proconfig AS function_settings,
       p.proacl AS acl
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'create_app_user','create_medicine','update_medicine',
    'adjust_medicine_stock','record_medicine_sale',
    'apply_sale_stock','set_updated_at'
  )
ORDER BY p.proname, identity_arguments;

-- Trigger wiring and trigger function ownership.
SELECT t.tgname,
       t.tgenabled,
       pg_get_triggerdef(t.oid, true) AS trigger_definition,
       p.proname AS trigger_function,
       pg_get_userbyid(p.proowner) AS function_owner,
       p.prosecdef AS function_security_definer
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE n.nspname = 'public'
  AND c.relname = 'sales'
  AND NOT t.tgisinternal
ORDER BY t.tgname;

-- Current RLS state and policy inventory for application tables.
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS force_rls,
       count(pol.oid) AS policy_count
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_policy pol ON pol.polrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relkind IN ('r','p')
  AND c.relname IN (
    'app_users','doctors','patients','medical_notes','appointments',
    'medicines','inventory_movements','sales','invoices','invoice_items'
  )
GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity
ORDER BY c.relname;

-- Effective table privileges for service_role and the API-facing roles.
SELECT table_name, grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name IN (
    'app_users','doctors','patients','medical_notes','appointments',
    'medicines','inventory_movements','sales','invoices','invoice_items'
  )
  AND grantee IN ('PUBLIC','anon','authenticated','service_role','inventory_owner')
ORDER BY table_name, grantee, privilege_type;
