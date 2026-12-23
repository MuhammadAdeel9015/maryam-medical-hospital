-- Maryam Medical Hospital: empty staging baseline
-- Intended target: staging project iqjhfujkydczrfsarnth ONLY.
-- PostgreSQL cannot identify its Supabase project reference from this script.
-- Before execution, independently verify the project ID in the Supabase dashboard
-- or deployment tool, then run:
-- SET hms.verified_project_ref = 'iqjhfujkydczrfsarnth';
-- in the SAME session before this file.
-- The setting check below is only an operator acknowledgement, not identity proof.
-- No production rows, credentials, or named doctor fixtures are included.
-- Column/constraint definitions reflect documented facts and application needs;
-- they are not represented as a new independent production catalog inspection.
-- Staging-specific behavior: cancelled appointments retain their token, avoiding
-- duplicate token numbers in the UI, which displays cancelled appointments too.

BEGIN;

DO $guard$
BEGIN
  IF current_setting('hms.verified_project_ref', true)
       IS DISTINCT FROM 'iqjhfujkydczrfsarnth' THEN
    RAISE EXCEPTION
      'Set hms.verified_project_ref only after independently verifying staging project iqjhfujkydczrfsarnth';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r','p','v','m','f')
      AND c.relname IN (
        'app_users','doctors','patients','medical_notes','appointments',
        'medicines','inventory_movements','sales','invoices','invoice_items'
      )
  ) THEN
    RAISE EXCEPTION 'Staging baseline refused: one or more target objects already exist in public schema';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (ARRAY[
        'set_updated_at',
        'enforce_appointment_doctor_schedule',
        'apply_sale_stock',
        'book_appointment',
        'change_appointment_status',
        'create_appointment_invoice',
        'create_app_user',
        'create_medicine',
        'update_medicine',
        'adjust_medicine_stock',
        'record_medicine_sale'
      ])
  ) THEN
    RAISE EXCEPTION 'Staging baseline refused: a baseline function name already exists in public schema';
  END IF;
  IF to_regclass('public.hms_staging_baseline_installation') IS NOT NULL THEN
    RAISE EXCEPTION 'Staging baseline refused: installation marker already exists';
  END IF;
END;
$guard$;

-- Tables are created in FK dependency order. Staging-only differences are labeled below.

CREATE TABLE public.doctors (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  name text NOT NULL,
  specialization text NOT NULL DEFAULT ''::text,
  start_time time without time zone NOT NULL DEFAULT '09:00:00'::time without time zone,
  end_time time without time zone NOT NULL DEFAULT '16:00:00'::time without time zone,
  consultation_fee numeric(12,2),
  daily_capacity integer NOT NULL DEFAULT 50,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  working_days smallint[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,6]::smallint[],
  CONSTRAINT doctors_pkey PRIMARY KEY (id),
  CONSTRAINT doctors_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT doctors_check CHECK (end_time > start_time),
  CONSTRAINT doctors_consultation_fee_check CHECK (consultation_fee >= 0::numeric),
  CONSTRAINT doctors_daily_capacity_check CHECK (daily_capacity > 0),
  CONSTRAINT doctors_working_days_valid CHECK (
    cardinality(working_days) > 0
    AND working_days <@ ARRAY[0,1,2,3,4,5,6]::smallint[]
  )
);

CREATE TABLE public.app_users (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  username text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL,
  doctor_id uuid,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT app_users_pkey PRIMARY KEY (id),
  CONSTRAINT app_users_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT app_users_username_key UNIQUE (username),
  CONSTRAINT app_users_role_check CHECK (
    role = ANY (ARRAY['Admin'::text, 'Doctor'::text, 'Receptionist'::text, 'Pharmacy Staff'::text])
  ),
  CONSTRAINT app_users_doctor_id_fkey FOREIGN KEY (doctor_id)
    REFERENCES public.doctors(id) ON DELETE RESTRICT
);

CREATE TABLE public.patients (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  name text NOT NULL,
  phone text NOT NULL,
  gender text NOT NULL,
  date_of_birth date,
  address text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT patients_pkey PRIMARY KEY (id),
  CONSTRAINT patients_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT patients_phone_key UNIQUE (phone),
  CONSTRAINT patients_gender_check CHECK (
    gender = ANY (ARRAY['Male'::text, 'Female'::text, 'Other'::text])
  )
);

CREATE TABLE public.medical_notes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  patient_id uuid NOT NULL,
  note text NOT NULL,
  actor_user_id uuid,
  actor_username text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT medical_notes_pkey PRIMARY KEY (id),
  CONSTRAINT medical_notes_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT medical_notes_patient_id_fkey FOREIGN KEY (patient_id)
    REFERENCES public.patients(id) ON DELETE RESTRICT,
  CONSTRAINT medical_notes_actor_user_id_fkey FOREIGN KEY (actor_user_id)
    REFERENCES public.app_users(id) ON DELETE SET NULL
);

CREATE TABLE public.appointments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  patient_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  appointment_date date NOT NULL,
  token integer NOT NULL,
  estimated_time time without time zone,
  auto_rescheduled boolean NOT NULL DEFAULT false,
  consultation_fee numeric(12,2),
  status text NOT NULL DEFAULT 'Scheduled'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT appointments_pkey PRIMARY KEY (id),
  CONSTRAINT appointments_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT appointments_doctor_id_appointment_date_token_key
    UNIQUE (doctor_id, appointment_date, token),
  CONSTRAINT appointments_token_check CHECK (token > 0),
  CONSTRAINT appointments_consultation_fee_check CHECK (consultation_fee >= 0::numeric),
  CONSTRAINT appointments_status_check CHECK (
    status = ANY (ARRAY['Scheduled'::text, 'Completed'::text, 'Cancelled'::text])
  ),
  CONSTRAINT appointments_patient_id_fkey FOREIGN KEY (patient_id)
    REFERENCES public.patients(id) ON DELETE RESTRICT,
  CONSTRAINT appointments_doctor_id_fkey FOREIGN KEY (doctor_id)
    REFERENCES public.doctors(id) ON DELETE RESTRICT
);

CREATE TABLE public.medicines (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  name text NOT NULL,
  category text NOT NULL,
  price numeric(12,2) NOT NULL DEFAULT 0,
  stock integer NOT NULL DEFAULT 0,
  low_stock_threshold integer NOT NULL DEFAULT 10,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT medicines_pkey PRIMARY KEY (id),
  CONSTRAINT medicines_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT medicines_category_check CHECK (
    category = ANY (ARRAY['Tablet'::text, 'Syrup'::text, 'Injection'::text, 'Capsule'::text, 'Other'::text])
  ),
  CONSTRAINT medicines_price_check CHECK (price >= 0::numeric),
  CONSTRAINT medicines_stock_check CHECK (stock >= 0),
  CONSTRAINT medicines_low_stock_threshold_check CHECK (low_stock_threshold >= 0)
);

CREATE TABLE public.inventory_movements (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  medicine_id uuid NOT NULL,
  movement_type text NOT NULL,
  quantity integer NOT NULL,
  previous_stock integer,
  resulting_stock integer,
  reference_id uuid,
  note text,
  actor_user_id uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT inventory_movements_pkey PRIMARY KEY (id),
  CONSTRAINT inventory_movements_movement_type_check CHECK (
    movement_type = ANY (ARRAY['Restock'::text, 'Sale'::text, 'Adjustment'::text])
  ),
  CONSTRAINT inventory_movements_quantity_check CHECK (quantity > 0),
  CONSTRAINT inventory_movements_previous_stock_check CHECK (
    previous_stock IS NULL OR previous_stock >= 0
  ),
  CONSTRAINT inventory_movements_resulting_stock_check CHECK (
    resulting_stock IS NULL OR resulting_stock >= 0
  ),
  CONSTRAINT inventory_movements_medicine_id_fkey FOREIGN KEY (medicine_id)
    REFERENCES public.medicines(id) ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_actor_user_id_fkey FOREIGN KEY (actor_user_id)
    REFERENCES public.app_users(id) ON DELETE SET NULL
);

CREATE TABLE public.invoices (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  patient_id uuid NOT NULL,
  appointment_id uuid,
  consultation_fee numeric(12,2) NOT NULL,
  medicine_charges numeric(12,2) NOT NULL DEFAULT 0,
  total numeric(12,2) NOT NULL,
  invoice_date timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT invoices_pkey PRIMARY KEY (id),
  CONSTRAINT invoices_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT invoices_appointment_id_key UNIQUE (appointment_id),
  CONSTRAINT invoices_consultation_fee_check CHECK (consultation_fee >= 0::numeric),
  CONSTRAINT invoices_medicine_charges_check CHECK (medicine_charges >= 0::numeric),
  CONSTRAINT invoices_total_check CHECK (total >= 0::numeric),
  CONSTRAINT invoices_patient_id_fkey FOREIGN KEY (patient_id)
    REFERENCES public.patients(id) ON DELETE RESTRICT,
  CONSTRAINT invoices_appointment_id_fkey FOREIGN KEY (appointment_id)
    REFERENCES public.appointments(id) ON DELETE RESTRICT
);

CREATE TABLE public.invoice_items (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  medicine_id uuid,
  medicine_name text NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(12,2) NOT NULL,
  line_total numeric(12,2) NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT invoice_items_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT invoice_items_unit_price_check CHECK (unit_price >= 0::numeric),
  CONSTRAINT invoice_items_line_total_check CHECK (line_total >= 0::numeric),
  CONSTRAINT invoice_items_invoice_id_fkey FOREIGN KEY (invoice_id)
    REFERENCES public.invoices(id) ON DELETE CASCADE,
  CONSTRAINT invoice_items_medicine_id_fkey FOREIGN KEY (medicine_id)
    REFERENCES public.medicines(id) ON DELETE SET NULL
);

CREATE TABLE public.sales (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legacy_id text,
  patient_id uuid NOT NULL,
  medicine_id uuid NOT NULL,
  appointment_id uuid,
  invoice_id uuid,
  quantity integer NOT NULL,
  unit_price numeric(12,2) NOT NULL,
  amount numeric(12,2) NOT NULL,
  sale_date timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT sales_pkey PRIMARY KEY (id),
  CONSTRAINT sales_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT sales_quantity_check CHECK (quantity > 0),
  CONSTRAINT sales_unit_price_check CHECK (unit_price >= 0::numeric),
  CONSTRAINT sales_amount_check CHECK (amount >= 0::numeric),
  CONSTRAINT sales_patient_id_fkey FOREIGN KEY (patient_id)
    REFERENCES public.patients(id) ON DELETE RESTRICT,
  CONSTRAINT sales_medicine_id_fkey FOREIGN KEY (medicine_id)
    REFERENCES public.medicines(id) ON DELETE RESTRICT,
  CONSTRAINT sales_appointment_id_fkey FOREIGN KEY (appointment_id)
    REFERENCES public.appointments(id) ON DELETE SET NULL,
  CONSTRAINT sales_invoice_id_fkey FOREIGN KEY (invoice_id)
    REFERENCES public.invoices(id) ON DELETE SET NULL
);

-- Staging indexes: lookup indexes and active-patient duplicate protection.
CREATE INDEX appointments_date_idx ON public.appointments USING btree (appointment_date);
CREATE INDEX appointments_patient_idx ON public.appointments USING btree (patient_id);
CREATE UNIQUE INDEX appointments_no_duplicate_active
  ON public.appointments USING btree (patient_id, doctor_id, appointment_date)
  WHERE status IS DISTINCT FROM 'Cancelled';

-- Staging keeps cancelled tokens reserved. The frontend includes cancelled rows
-- in the token list, so reusing a token would show duplicate token numbers.
-- This is a staging choice, not a claim about production appointment indexes.

-- Trigger helpers for this staging baseline.
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_appointment_doctor_schedule()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_working_days smallint[];
  v_start_time time without time zone;
  v_end_time time without time zone;
BEGIN
  SELECT d.working_days, d.start_time, d.end_time
  INTO v_working_days, v_start_time, v_end_time
  FROM public.doctors AS d
  WHERE d.id = NEW.doctor_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DOCTOR_NOT_FOUND';
  END IF;

  IF NEW.appointment_date IS NULL
     OR NOT (EXTRACT(DOW FROM NEW.appointment_date)::smallint = ANY(v_working_days)) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DOCTOR_UNAVAILABLE_ON_DATE';
  END IF;

  IF NEW.estimated_time IS NULL
     OR NEW.estimated_time < v_start_time
     OR NEW.estimated_time >= v_end_time THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DOCTOR_TIME_OUTSIDE_WORKING_HOURS';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_sale_stock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor_user_id uuid;
  v_previous_stock integer;
  v_resulting_stock integer;
BEGIN
  v_actor_user_id := NULLIF(
    current_setting('hms.inventory_actor_user_id', true), ''
  )::uuid;

  UPDATE public.medicines AS m
     SET stock = m.stock - NEW.quantity,
         updated_at = now()
   WHERE m.id = NEW.medicine_id AND m.stock >= NEW.quantity
   RETURNING m.stock + NEW.quantity, m.stock
   INTO v_previous_stock, v_resulting_stock;
  if not found then
    raise exception 'Insufficient medicine stock';
  end if;
  INSERT INTO public.inventory_movements
    (medicine_id, movement_type, quantity, previous_stock, resulting_stock,
     reference_id, note, actor_user_id)
  values
    (NEW.medicine_id, 'Sale', NEW.quantity, v_previous_stock, v_resulting_stock,
     NEW.id, 'Automatic stock deduction for sale', v_actor_user_id);
  RETURN NEW;
END;
$function$;

-- RPCs required by the current backend. Inventory implementations below are
-- staging-compatible additions, not claims about production function presence.
CREATE OR REPLACE FUNCTION public.book_appointment(
  p_patient_id uuid,
  p_doctor_id uuid,
  p_date date,
  p_legacy_id text
)
RETURNS public.appointments
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_doctor public.doctors%ROWTYPE;
  v_appointment public.appointments%ROWTYPE;
  v_date date := p_date;
  v_token integer;
  v_attempt integer;
  v_rescheduled boolean := false;
BEGIN
  IF p_date IS NULL OR p_date < CURRENT_DATE THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_APPOINTMENT_DATE';
  END IF;

  SELECT * INTO v_doctor
  FROM public.doctors
  WHERE id = p_doctor_id AND active
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DOCTOR_NOT_FOUND';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.patients WHERE id = p_patient_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'PATIENT_NOT_FOUND';
  END IF;

  FOR v_attempt IN 1..365 LOOP
    IF EXTRACT(DOW FROM v_date)::smallint = ANY(v_doctor.working_days) THEN
      IF EXISTS (
        SELECT 1
        FROM public.appointments
        WHERE doctor_id = p_doctor_id
          AND appointment_date = v_date
          AND patient_id = p_patient_id
          AND status IS DISTINCT FROM 'Cancelled'
      ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DUPLICATE_PATIENT_APPOINTMENT';
      END IF;

      SELECT series.token_number INTO v_token
      FROM generate_series(1, GREATEST(v_doctor.daily_capacity, 0))
        AS series(token_number)
      WHERE (
        v_doctor.start_time
        + ((series.token_number - 1) * INTERVAL '8 minutes')
      ) < v_doctor.end_time
        AND NOT EXISTS (
          SELECT 1
          FROM public.appointments
          WHERE doctor_id = p_doctor_id
            AND appointment_date = v_date
            AND token = series.token_number
        )
      ORDER BY series.token_number
      LIMIT 1;

      IF v_token IS NOT NULL THEN
        INSERT INTO public.appointments (
          legacy_id, patient_id, doctor_id, appointment_date, token,
          estimated_time, auto_rescheduled, consultation_fee, status
        ) VALUES (
          p_legacy_id, p_patient_id, p_doctor_id, v_date, v_token,
          v_doctor.start_time + ((v_token - 1) * INTERVAL '8 minutes'),
          v_rescheduled, v_doctor.consultation_fee, 'Scheduled'
        )
        RETURNING * INTO v_appointment;

        RETURN v_appointment;
      END IF;
    END IF;

    v_date := v_date + 1;
    v_rescheduled := true;
    v_token := NULL;
  END LOOP;

  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'NO_APPOINTMENT_DATE_AVAILABLE';
END;
$function$;

CREATE OR REPLACE FUNCTION public.change_appointment_status(
  p_appointment_id uuid,
  p_status text,
  p_doctor_id uuid DEFAULT NULL::uuid
)
RETURNS public.appointments
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_appointment public.appointments%ROWTYPE;
BEGIN
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'APPOINTMENT_NOT_FOUND';
  END IF;
  IF p_doctor_id IS NOT NULL AND v_appointment.doctor_id <> p_doctor_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DOCTOR_APPOINTMENT_FORBIDDEN';
  END IF;
  -- The database stores Scheduled; the API maps it to Booked for the UI.
  IF v_appointment.status <> 'Scheduled' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'APPOINTMENT_NOT_ACTIVE';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('Cancelled', 'Completed') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_APPOINTMENT_STATUS';
  END IF;

  UPDATE public.appointments
  SET status = p_status, updated_at = now()
  WHERE id = p_appointment_id
  RETURNING * INTO v_appointment;

  RETURN v_appointment;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_app_user(
  p_legacy_id text,
  p_username text,
  p_password_hash text,
  p_role text,
  p_doctor_id uuid
)
RETURNS public.app_users
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user public.app_users%ROWTYPE;
  v_username text := btrim(p_username);
BEGIN
  IF v_username IS NULL OR v_username = ''
     OR p_password_hash IS NULL OR p_password_hash = '' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_USER_INPUT';
  END IF;
  IF p_role IS NULL
     OR p_role NOT IN ('Admin', 'Doctor', 'Receptionist', 'Pharmacy Staff') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_USER_ROLE';
  END IF;
  IF p_role = 'Doctor' THEN
    IF p_doctor_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.doctors WHERE id = p_doctor_id AND active
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DOCTOR_NOT_FOUND';
    END IF;
  ELSIF p_doctor_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_USER_DOCTOR';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(lower(v_username)));
  IF EXISTS (
    SELECT 1 FROM public.app_users
    WHERE lower(username) = lower(v_username)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'USERNAME_ALREADY_EXISTS';
  END IF;

  INSERT INTO public.app_users (
    legacy_id, username, password_hash, role, doctor_id, active
  ) VALUES (
    p_legacy_id, v_username, p_password_hash, p_role, p_doctor_id, true
  )
  RETURNING * INTO v_user;

  RETURN v_user;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_medicine(
  p_legacy_id text,
  p_name text,
  p_category text,
  p_price numeric,
  p_stock integer,
  p_low_stock_threshold integer,
  p_actor_user_id uuid
)
RETURNS public.medicines
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_medicine public.medicines%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.app_users
    WHERE id = p_actor_user_id
      AND active
      AND role IN ('Admin', 'Pharmacy Staff')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_STOCK_ACTOR';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = ''
     OR p_category IS NULL
     OR p_category NOT IN ('Tablet', 'Syrup', 'Injection', 'Capsule', 'Other')
     OR p_price IS NULL OR p_price < 0
     OR p_stock IS NULL OR p_stock < 0
     OR p_low_stock_threshold IS NULL OR p_low_stock_threshold < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
  END IF;

  INSERT INTO public.medicines (
    legacy_id, name, category, price, stock, low_stock_threshold, active
  ) VALUES (
    p_legacy_id, btrim(p_name), p_category, p_price, p_stock,
    p_low_stock_threshold, true
  )
  RETURNING * INTO v_medicine;

  IF p_stock > 0 THEN
    INSERT INTO public.inventory_movements (
      medicine_id, movement_type, quantity, previous_stock, resulting_stock,
      note, actor_user_id
    ) VALUES (
      v_medicine.id, 'Restock', p_stock, 0, p_stock,
      'Opening stock', p_actor_user_id
    );
  END IF;

  RETURN v_medicine;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_medicine(
  p_medicine_id uuid,
  p_updates jsonb,
  p_actor_user_id uuid
)
RETURNS public.medicines
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_medicine public.medicines%ROWTYPE;
  v_name text;
  v_category text;
  v_price numeric;
  v_stock integer;
  v_threshold integer;
  v_previous_stock integer;
  v_stock_value numeric;
  v_threshold_value numeric;
  v_movement_type text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.app_users
    WHERE id = p_actor_user_id
      AND active
      AND role IN ('Admin', 'Pharmacy Staff')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_STOCK_ACTOR';
  END IF;
  IF p_updates IS NULL OR jsonb_typeof(p_updates) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
  END IF;
  IF (p_updates - ARRAY['name', 'category', 'price', 'stock', 'low_stock_threshold'])
       <> '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
  END IF;

  SELECT * INTO v_medicine
  FROM public.medicines
  WHERE id = p_medicine_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'MEDICINE_NOT_FOUND';
  END IF;

  v_name := v_medicine.name;
  v_category := v_medicine.category;
  v_price := v_medicine.price;
  v_stock := v_medicine.stock;
  v_threshold := v_medicine.low_stock_threshold;
  v_previous_stock := v_medicine.stock;

  IF p_updates ? 'name' THEN
    IF jsonb_typeof(p_updates->'name') IS DISTINCT FROM 'string'
       OR btrim(p_updates->>'name') = '' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_name := btrim(p_updates->>'name');
  END IF;
  IF p_updates ? 'category' THEN
    IF jsonb_typeof(p_updates->'category') IS DISTINCT FROM 'string'
       OR p_updates->>'category' NOT IN ('Tablet', 'Syrup', 'Injection', 'Capsule', 'Other') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_category := p_updates->>'category';
  END IF;
  IF p_updates ? 'price' THEN
    IF jsonb_typeof(p_updates->'price') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_price := (p_updates->>'price')::numeric;
    IF v_price < 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
  END IF;
  IF p_updates ? 'stock' THEN
    IF jsonb_typeof(p_updates->'stock') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_stock_value := (p_updates->>'stock')::numeric;
    IF v_stock_value < 0 OR trunc(v_stock_value) <> v_stock_value
       OR v_stock_value > 2147483647 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_stock := v_stock_value::integer;
  END IF;
  IF p_updates ? 'low_stock_threshold' THEN
    IF jsonb_typeof(p_updates->'low_stock_threshold') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_threshold_value := (p_updates->>'low_stock_threshold')::numeric;
    IF v_threshold_value < 0 OR trunc(v_threshold_value) <> v_threshold_value
       OR v_threshold_value > 2147483647 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_MEDICINE_INPUT';
    END IF;
    v_threshold := v_threshold_value::integer;
  END IF;

  IF p_updates = '{}'::jsonb THEN
    RETURN v_medicine;
  END IF;

  UPDATE public.medicines
  SET name = v_name,
      category = v_category,
      price = v_price,
      stock = v_stock,
      low_stock_threshold = v_threshold
  WHERE id = p_medicine_id
  RETURNING * INTO v_medicine;

  IF v_stock <> v_previous_stock THEN
    v_movement_type := CASE
      WHEN v_stock > v_previous_stock THEN 'Restock'
      ELSE 'Adjustment'
    END;
    INSERT INTO public.inventory_movements (
      medicine_id, movement_type, quantity, previous_stock, resulting_stock,
      note, actor_user_id
    ) VALUES (
      p_medicine_id, v_movement_type, abs(v_stock - v_previous_stock),
      v_previous_stock, v_stock,
      CASE v_movement_type
        WHEN 'Restock' THEN 'Stock increased'
        ELSE 'Stock decreased'
      END,
      p_actor_user_id
    );
  END IF;

  RETURN v_medicine;
END;
$function$;

CREATE OR REPLACE FUNCTION public.adjust_medicine_stock(
  p_medicine_id uuid,
  p_quantity integer,
  p_actor_user_id uuid
)
RETURNS public.medicines
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_medicine public.medicines%ROWTYPE;
  v_previous_stock integer;
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_ADJUSTMENT_QUANTITY';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.app_users
    WHERE id = p_actor_user_id
      AND active
      AND role IN ('Admin', 'Pharmacy Staff')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_STOCK_ACTOR';
  END IF;

  SELECT * INTO v_medicine
  FROM public.medicines
  WHERE id = p_medicine_id AND active
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'MEDICINE_NOT_FOUND';
  END IF;
  v_previous_stock := v_medicine.stock;

  UPDATE public.medicines
  SET stock = stock + p_quantity, updated_at = now()
  WHERE id = p_medicine_id
  RETURNING * INTO v_medicine;

  INSERT INTO public.inventory_movements (
    medicine_id, movement_type, quantity, previous_stock, resulting_stock,
    note, actor_user_id
  ) VALUES (
    p_medicine_id, 'Restock', p_quantity, v_previous_stock, v_medicine.stock,
    'Inventory adjustment', p_actor_user_id
  );

  RETURN v_medicine;
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_medicine_sale(
  p_patient_id uuid,
  p_medicine_id uuid,
  p_quantity integer,
  p_appointment_id uuid,
  p_legacy_id text,
  p_actor_user_id uuid
)
RETURNS public.sales
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_medicine public.medicines%ROWTYPE;
  v_sale public.sales%ROWTYPE;
  v_appointment public.appointments%ROWTYPE;
  v_previous_actor text := current_setting('hms.inventory_actor_user_id', true);
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_SALE_QUANTITY';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.app_users
    WHERE id = p_actor_user_id
      AND active
      AND role IN ('Admin', 'Pharmacy Staff')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_SALE_ACTOR';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.patients WHERE id = p_patient_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'PATIENT_NOT_FOUND';
  END IF;
  IF p_appointment_id IS NOT NULL THEN
    SELECT * INTO v_appointment
    FROM public.appointments
    WHERE id = p_appointment_id
    FOR UPDATE;
    IF NOT FOUND
       OR v_appointment.patient_id <> p_patient_id
       OR v_appointment.status <> 'Completed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_SALE_APPOINTMENT';
    END IF;
  END IF;

  SELECT * INTO v_medicine
  FROM public.medicines
  WHERE id = p_medicine_id AND active
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'MEDICINE_NOT_FOUND';
  END IF;
  IF v_medicine.stock < p_quantity THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INSUFFICIENT_MEDICINE_STOCK';
  END IF;

  -- Staging-specific attribution context; this trusts the authenticated backend
  -- service role and is not a cryptographic assertion against a compromised key.
  PERFORM set_config('hms.inventory_actor_user_id', p_actor_user_id::text, true);

  -- Stock is deducted only by sales_stock_trigger.
  INSERT INTO public.sales (
    legacy_id, patient_id, medicine_id, appointment_id, quantity,
    unit_price, amount, sale_date
  ) VALUES (
    p_legacy_id, p_patient_id, p_medicine_id, p_appointment_id, p_quantity,
    v_medicine.price, v_medicine.price * p_quantity, now()
  )
  RETURNING * INTO v_sale;

  PERFORM set_config(
    'hms.inventory_actor_user_id', COALESCE(v_previous_actor, ''), true
  );

  RETURN v_sale;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_appointment_invoice(
  p_appointment_id uuid,
  p_legacy_id text
)
RETURNS public.invoices
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_appointment public.appointments%ROWTYPE;
  v_invoice public.invoices%ROWTYPE;
  v_sale public.sales%ROWTYPE;
  v_medicine_name text;
  v_medicine_charges numeric := 0;
BEGIN
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'APPOINTMENT_NOT_FOUND';
  END IF;
  IF v_appointment.status <> 'Completed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'APPOINTMENT_NOT_COMPLETED';
  END IF;
  IF v_appointment.consultation_fee IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'CONSULTATION_FEE_NOT_CONFIGURED';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.invoices WHERE appointment_id = p_appointment_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVOICE_ALREADY_EXISTS';
  END IF;

  PERFORM 1 FROM public.patients WHERE id = v_appointment.patient_id FOR UPDATE;

  SELECT COALESCE(sum(amount), 0) INTO v_medicine_charges
  FROM public.sales
  WHERE patient_id = v_appointment.patient_id
    AND invoice_id IS NULL
    AND (appointment_id IS NULL OR appointment_id = p_appointment_id);

  INSERT INTO public.invoices (
    legacy_id, patient_id, appointment_id, consultation_fee,
    medicine_charges, total, invoice_date
  ) VALUES (
    p_legacy_id, v_appointment.patient_id, p_appointment_id,
    v_appointment.consultation_fee, v_medicine_charges,
    v_appointment.consultation_fee + v_medicine_charges, now()
  )
  RETURNING * INTO v_invoice;

  FOR v_sale IN
    SELECT * FROM public.sales
    WHERE patient_id = v_appointment.patient_id
      AND invoice_id IS NULL
      AND (appointment_id IS NULL OR appointment_id = p_appointment_id)
    FOR UPDATE
  LOOP
    SELECT name INTO v_medicine_name
    FROM public.medicines WHERE id = v_sale.medicine_id;

    INSERT INTO public.invoice_items (
      invoice_id, medicine_id, medicine_name, quantity, unit_price, line_total
    ) VALUES (
      v_invoice.id, v_sale.medicine_id, COALESCE(v_medicine_name, 'Medicine'),
      v_sale.quantity, v_sale.unit_price, v_sale.amount
    );

    UPDATE public.sales SET invoice_id = v_invoice.id WHERE id = v_sale.id;
  END LOOP;

  RETURN v_invoice;
END;
$function$;

-- Keep this AFTER INSERT trigger as the sole stock-deduction mechanism.
-- Actor attribution via the transaction-local setting is staging-specific.
CREATE TRIGGER app_users_updated_at
BEFORE UPDATE ON public.app_users
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER doctors_updated_at
BEFORE UPDATE ON public.doctors
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER patients_updated_at
BEFORE UPDATE ON public.patients
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER appointments_updated_at
BEFORE UPDATE ON public.appointments
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER appointments_doctor_schedule_guard
BEFORE INSERT OR UPDATE OF doctor_id, appointment_date, estimated_time
ON public.appointments
FOR EACH ROW EXECUTE FUNCTION public.enforce_appointment_doctor_schedule();

CREATE TRIGGER medicines_updated_at
BEFORE UPDATE ON public.medicines
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER sales_stock_trigger
AFTER INSERT ON public.sales
FOR EACH ROW EXECUTE FUNCTION public.apply_sale_stock();

-- Match the documented RLS posture: enabled, with no policies on these tables.
ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.doctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.medical_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.medicines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_items ENABLE ROW LEVEL SECURITY;

-- Backend access is service_role-only (apart from object ownership).
REVOKE ALL PRIVILEGES ON TABLE
  public.app_users, public.doctors, public.patients, public.medical_notes,
  public.appointments, public.medicines, public.inventory_movements,
  public.sales, public.invoices, public.invoice_items
FROM PUBLIC, anon, authenticated;

GRANT ALL PRIVILEGES ON TABLE
  public.app_users, public.doctors, public.patients, public.medical_notes,
  public.appointments, public.medicines, public.inventory_movements,
  public.sales, public.invoices, public.invoice_items
TO service_role;

-- Application RPCs are callable by service_role, not anon/authenticated/PUBLIC.
REVOKE ALL ON FUNCTION public.book_appointment(uuid, uuid, date, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.book_appointment(uuid, uuid, date, text) TO service_role;

REVOKE ALL ON FUNCTION public.change_appointment_status(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_appointment_status(uuid, text, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.create_appointment_invoice(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_appointment_invoice(uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.create_app_user(text, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_app_user(text, text, text, text, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.create_medicine(text, text, text, numeric, integer, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_medicine(text, text, text, numeric, integer, integer, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.update_medicine(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_medicine(uuid, jsonb, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.adjust_medicine_stock(uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_medicine_stock(uuid, integer, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.record_medicine_sale(uuid, uuid, integer, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_medicine_sale(uuid, uuid, integer, uuid, text, uuid) TO service_role;

-- Trigger-only helpers are not exposed as direct API/RPC calls.
REVOKE ALL ON FUNCTION public.set_updated_at() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_appointment_doctor_schedule() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_sale_stock() FROM PUBLIC, anon, authenticated, service_role;

-- Private installation marker used by the rollback guard; it contains no secrets.
CREATE TABLE public.hms_staging_baseline_installation (
  migration_id text PRIMARY KEY,
  target_project_ref text NOT NULL,
  installed_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT hms_staging_baseline_installation_target_check
    CHECK (target_project_ref = 'iqjhfujkydczrfsarnth')
);
ALTER TABLE public.hms_staging_baseline_installation ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.hms_staging_baseline_installation
  FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public.hms_staging_baseline_installation (migration_id, target_project_ref)
VALUES ('maryam_hms_staging_baseline_v1', 'iqjhfujkydczrfsarnth');

COMMIT;
