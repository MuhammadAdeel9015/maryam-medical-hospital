BEGIN;

ALTER TABLE public.doctors
  ADD COLUMN IF NOT EXISTS working_days smallint[];

UPDATE public.doctors
SET working_days = ARRAY[0,1,2,3,4,6]::smallint[]
WHERE working_days IS NULL;

ALTER TABLE public.doctors
  ALTER COLUMN working_days SET DEFAULT ARRAY[0,1,2,3,4,6]::smallint[],
  ALTER COLUMN working_days SET NOT NULL,
  ALTER COLUMN consultation_fee DROP NOT NULL,
  ALTER COLUMN consultation_fee DROP DEFAULT;

ALTER TABLE public.appointments
  ALTER COLUMN consultation_fee DROP NOT NULL,
  ALTER COLUMN consultation_fee DROP DEFAULT;

ALTER TABLE public.invoices
  ALTER COLUMN consultation_fee DROP DEFAULT,
  ALTER COLUMN total DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.doctors'::regclass
      AND conname = 'doctors_working_days_valid'
  ) THEN
    ALTER TABLE public.doctors
      ADD CONSTRAINT doctors_working_days_valid
      CHECK (
        cardinality(working_days) > 0
        AND working_days <@ ARRAY[0,1,2,3,4,5,6]::smallint[]
      );
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    WHERE i.indrelid = 'public.doctors'::regclass
      AND i.indisunique
      AND i.indpred IS NULL
      AND i.indnkeyatts = 1
      AND (
        SELECT a.attname::text
        FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinality)
        JOIN pg_attribute a
          ON a.attrelid = i.indrelid AND a.attnum = key.attnum
        WHERE key.ordinality = 1
      ) = 'legacy_id'
  ) THEN
    EXECUTE 'CREATE UNIQUE INDEX doctors_legacy_id_uidx ON public.doctors (legacy_id)';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_appointment_doctor_schedule()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
$$;

DROP TRIGGER IF EXISTS appointments_doctor_schedule_guard
  ON public.appointments;

CREATE TRIGGER appointments_doctor_schedule_guard
BEFORE INSERT OR UPDATE OF doctor_id, appointment_date, estimated_time
ON public.appointments
FOR EACH ROW
EXECUTE FUNCTION public.enforce_appointment_doctor_schedule();

CREATE OR REPLACE FUNCTION public.book_appointment(
  p_patient_id uuid,
  p_doctor_id uuid,
  p_date date,
  p_legacy_id text
)
RETURNS public.appointments
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
          legacy_id,
          patient_id,
          doctor_id,
          appointment_date,
          token,
          estimated_time,
          auto_rescheduled,
          consultation_fee,
          status
        ) VALUES (
          p_legacy_id,
          p_patient_id,
          p_doctor_id,
          v_date,
          v_token,
          v_doctor.start_time + ((v_token - 1) * INTERVAL '8 minutes'),
          v_rescheduled,
          v_doctor.consultation_fee,
          'Scheduled'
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
$$;

CREATE OR REPLACE FUNCTION public.change_appointment_status(
  p_appointment_id uuid,
  p_status text,
  p_doctor_id uuid DEFAULT NULL
)
RETURNS public.appointments
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
  IF v_appointment.status NOT IN ('Scheduled', 'Booked') THEN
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
$$;

CREATE OR REPLACE FUNCTION public.create_appointment_invoice(
  p_appointment_id uuid,
  p_legacy_id text
)
RETURNS public.invoices
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
$$;

REVOKE ALL ON FUNCTION public.enforce_appointment_doctor_schedule() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_appointment(uuid, uuid, date, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.change_appointment_status(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_appointment_invoice(uuid, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.enforce_appointment_doctor_schedule() TO service_role;
GRANT EXECUTE ON FUNCTION public.book_appointment(uuid, uuid, date, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.change_appointment_status(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_appointment_invoice(uuid, text) TO service_role;

INSERT INTO public.doctors (
  legacy_id, name, specialization, start_time, end_time,
  consultation_fee, working_days, active
) VALUES
  ('D001', 'Dr. Abdur Rauf', 'Medical Specialist',
   TIME '09:30', TIME '14:00', NULL, ARRAY[0,1,2,3,4,6]::smallint[], true),
  ('D002', 'Dr. Mujahid', 'Child Specialist',
   TIME '09:30', TIME '14:00', NULL, ARRAY[0,1,2,3,4,6]::smallint[], true),
  ('D003', 'Dr. Semab Sarfraz', 'Gynecologist',
   TIME '14:00', TIME '18:00', NULL, ARRAY[1,2]::smallint[], true)
ON CONFLICT (legacy_id) DO UPDATE
SET name = EXCLUDED.name,
    specialization = EXCLUDED.specialization,
    start_time = EXCLUDED.start_time,
    end_time = EXCLUDED.end_time,
    working_days = EXCLUDED.working_days,
    updated_at = now();

COMMIT;
