-- Maryam Medical Hospital staging baseline rollback.
-- DANGER: destructive. Run ONLY against staging project iqjhfujkydczrfsarnth,
-- after independently verifying the selected project in the Supabase dashboard
-- or deployment tool. PostgreSQL cannot identify its Supabase project reference
-- from this script. The session-setting check is operator acknowledgement only,
-- not identity proof. After external verification, run:
-- SET hms.verified_project_ref = 'iqjhfujkydczrfsarnth';
-- in the SAME session before this file.
-- Run only when the baseline installation marker exists, all baseline tables
-- are empty, and no later objects or work depend on the baseline. Never run on
-- production. DROP statements intentionally omit CASCADE.

BEGIN;

DO $guard$
BEGIN
  IF current_setting('hms.verified_project_ref', true)
       IS DISTINCT FROM 'iqjhfujkydczrfsarnth' THEN
    RAISE EXCEPTION
      'Rollback refused: independently verify staging project iqjhfujkydczrfsarnth and set hms.verified_project_ref in this session';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.hms_staging_baseline_installation
    WHERE migration_id = 'maryam_hms_staging_baseline_v1'
      AND target_project_ref = 'iqjhfujkydczrfsarnth'
  ) THEN
    RAISE EXCEPTION 'Rollback refused: matching staging baseline installation marker not found';
  END IF;

  IF EXISTS (SELECT 1 FROM public.app_users)
     OR EXISTS (SELECT 1 FROM public.doctors)
     OR EXISTS (SELECT 1 FROM public.patients)
     OR EXISTS (SELECT 1 FROM public.medical_notes)
     OR EXISTS (SELECT 1 FROM public.appointments)
     OR EXISTS (SELECT 1 FROM public.medicines)
     OR EXISTS (SELECT 1 FROM public.inventory_movements)
     OR EXISTS (SELECT 1 FROM public.sales)
     OR EXISTS (SELECT 1 FROM public.invoices)
     OR EXISTS (SELECT 1 FROM public.invoice_items) THEN
    RAISE EXCEPTION 'Rollback refused: baseline tables contain data';
  END IF;
END;
$guard$;

-- Drop table-bound triggers explicitly (dropping their tables would also remove them).
DROP TRIGGER IF EXISTS sales_stock_trigger ON public.sales;
DROP TRIGGER IF EXISTS medicines_updated_at ON public.medicines;
DROP TRIGGER IF EXISTS appointments_doctor_schedule_guard ON public.appointments;
DROP TRIGGER IF EXISTS appointments_updated_at ON public.appointments;
DROP TRIGGER IF EXISTS patients_updated_at ON public.patients;
DROP TRIGGER IF EXISTS doctors_updated_at ON public.doctors;
DROP TRIGGER IF EXISTS app_users_updated_at ON public.app_users;

-- Remove only the functions created by the baseline.
DROP FUNCTION IF EXISTS public.create_appointment_invoice(uuid, text);
DROP FUNCTION IF EXISTS public.change_appointment_status(uuid, text, uuid);
DROP FUNCTION IF EXISTS public.book_appointment(uuid, uuid, date, text);
DROP FUNCTION IF EXISTS public.record_medicine_sale(uuid, uuid, integer, uuid, text, uuid);
DROP FUNCTION IF EXISTS public.adjust_medicine_stock(uuid, integer, uuid);
DROP FUNCTION IF EXISTS public.update_medicine(uuid, jsonb, uuid);
DROP FUNCTION IF EXISTS public.create_medicine(text, text, text, numeric, integer, integer, uuid);
DROP FUNCTION IF EXISTS public.create_app_user(text, text, text, text, uuid);
DROP FUNCTION IF EXISTS public.apply_sale_stock();
DROP FUNCTION IF EXISTS public.enforce_appointment_doctor_schedule();
DROP FUNCTION IF EXISTS public.set_updated_at();

-- Reverse FK dependency order; no CASCADE is used.
DROP TABLE IF EXISTS public.sales;
DROP TABLE IF EXISTS public.invoice_items;
DROP TABLE IF EXISTS public.invoices;
DROP TABLE IF EXISTS public.inventory_movements;
DROP TABLE IF EXISTS public.medicines;
DROP TABLE IF EXISTS public.appointments;
DROP TABLE IF EXISTS public.medical_notes;
DROP TABLE IF EXISTS public.patients;
DROP TABLE IF EXISTS public.app_users;
DROP TABLE IF EXISTS public.doctors;
DROP TABLE IF EXISTS public.hms_staging_baseline_installation;

COMMIT;
