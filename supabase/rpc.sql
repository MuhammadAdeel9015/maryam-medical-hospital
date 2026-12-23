DO $$
DECLARE
  v_constraint_name text;
BEGIN
  FOR v_constraint_name IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'public.appointments'::regclass
      AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::text ORDER BY a.attname::text)
        FROM unnest(c.conkey) AS cols(attnum)
        JOIN pg_attribute a
          ON a.attrelid = c.conrelid AND a.attnum = cols.attnum
      ) = ARRAY['appointment_date', 'doctor_id', 'token']::text[]
  LOOP
    EXECUTE format('ALTER TABLE public.appointments DROP CONSTRAINT %I', v_constraint_name);
  END LOOP;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS appointments_active_doctor_day_token_uidx
  ON public.appointments (doctor_id, appointment_date, token)
  WHERE status IS DISTINCT FROM 'Cancelled';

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

    IF EXTRACT(DOW FROM v_date) <> 5 THEN
      SELECT token_number INTO v_token
      FROM generate_series(1, GREATEST(v_doctor.daily_capacity, 0)) AS series(token_number)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.appointments
        WHERE doctor_id = p_doctor_id
          AND appointment_date = v_date
          AND token = token_number
          AND status IS DISTINCT FROM 'Cancelled'
      )
      ORDER BY token_number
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
    WHILE EXTRACT(DOW FROM v_date) = 5 LOOP
      v_date := v_date + 1;
    END LOOP;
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
  IF p_status NOT IN ('Cancelled', 'Completed') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_APPOINTMENT_STATUS';
  END IF;

  UPDATE public.appointments
  SET status = p_status, updated_at = now()
  WHERE id = p_appointment_id
  RETURNING * INTO v_appointment;

  RETURN v_appointment;
END;
$$;

CREATE OR REPLACE FUNCTION public.adjust_medicine_stock(
  p_medicine_id uuid,
  p_quantity integer,
  p_actor_user_id uuid
)
RETURNS public.medicines
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_medicine public.medicines%ROWTYPE;
BEGIN
  IF p_quantity <= 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_ADJUSTMENT_QUANTITY';
  END IF;

  SELECT * INTO v_medicine
  FROM public.medicines
  WHERE id = p_medicine_id AND active
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'MEDICINE_NOT_FOUND';
  END IF;

  UPDATE public.medicines
  SET stock = stock + p_quantity, updated_at = now()
  WHERE id = p_medicine_id
  RETURNING * INTO v_medicine;

  INSERT INTO public.inventory_movements (
    medicine_id, movement_type, quantity, note, actor_user_id
  ) VALUES (
    p_medicine_id, 'restock', p_quantity, 'Inventory adjustment', p_actor_user_id
  );

  RETURN v_medicine;
END;
$$;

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
SET search_path = public, pg_temp
AS $$
DECLARE
  v_medicine public.medicines%ROWTYPE;
  v_sale public.sales%ROWTYPE;
  v_appointment public.appointments%ROWTYPE;
BEGIN
  IF p_quantity <= 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'INVALID_SALE_QUANTITY';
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

  PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'PATIENT_NOT_FOUND';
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

  UPDATE public.medicines
  SET stock = stock - p_quantity, updated_at = now()
  WHERE id = p_medicine_id;

  INSERT INTO public.sales (
    legacy_id, patient_id, medicine_id, appointment_id, quantity,
    unit_price, amount, sale_date
  ) VALUES (
    p_legacy_id, p_patient_id, p_medicine_id, p_appointment_id, p_quantity,
    v_medicine.price, v_medicine.price * p_quantity, now()
  )
  RETURNING * INTO v_sale;

  INSERT INTO public.inventory_movements (
    medicine_id, movement_type, quantity, reference_id, note, actor_user_id
  ) VALUES (
    p_medicine_id, 'sale', -p_quantity, v_sale.id, 'Medicine sale', p_actor_user_id
  );

  RETURN v_sale;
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
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user public.app_users%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(lower(trim(p_username))));
  IF EXISTS (
    SELECT 1 FROM public.app_users
    WHERE lower(username) = lower(trim(p_username))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'USERNAME_ALREADY_EXISTS';
  END IF;

  INSERT INTO public.app_users (
    legacy_id, username, password_hash, role, doctor_id, active
  ) VALUES (
    p_legacy_id, trim(p_username), p_password_hash, p_role, p_doctor_id, true
  )
  RETURNING * INTO v_user;

  RETURN v_user;
END;
$$;

REVOKE ALL ON FUNCTION public.book_appointment(uuid, uuid, date, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.change_appointment_status(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.adjust_medicine_stock(uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_medicine_sale(uuid, uuid, integer, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_appointment_invoice(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_app_user(text, text, text, text, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.book_appointment(uuid, uuid, date, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.change_appointment_status(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.adjust_medicine_stock(uuid, integer, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_medicine_sale(uuid, uuid, integer, uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_appointment_invoice(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_app_user(text, text, text, text, uuid) TO service_role;
