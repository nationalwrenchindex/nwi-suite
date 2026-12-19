-- 202: schema batch (overnight run, Dec 19, 2026) - everything schema-related left
--
-- One migration for Phases 11-14 and the open schema items. Sections:
--   1. UNIT REMOVAL (10.1)   vehicles.retired_at/retired_by; LD document snapshot
--                            columns (year, make, model, VIN, engine, trim) BACKFILLED
--                            from today's live joins; document FKs at vehicles.id and
--                            hd_units.id made nullable + ON DELETE SET NULL, including
--                            the three HD inspection tables that had NO rule and would
--                            block a delete. Tables the unit OWNS (service_history,
--                            Fleet Pro, reefer_unit_details, photos, readings) are NOT
--                            touched and stay CASCADE. hd_units keeps its existing
--                            boolean `active` (161) as the retired flag - no new flag.
--   2. CUSTOMER DELETE (10.2) vehicles.customer_id CASCADE -> RESTRICT: a customer
--                            delete can never destroy a vehicle or its service history.
--                            (Not SET NULL: vehicles has no user_id, so a vehicle with
--                            no customer would belong to nobody.) Document FKs at
--                            customers.id (quotes, inspections, invoices, work_orders,
--                            jobs) SET NULL; the three HD inspection tables'
--                            fleet_account_id SET NULL. retired_at/retired_by on
--                            customers and hd_fleet_accounts.
--   3. QUOTE DRAFTS (10.3)    quote_number nullable on quotes and hd_quotes; is_autosave
--                            marks a numberless autosave (today's status 'draft' still
--                            means saved-and-numbered); a CHECK keeps every non-autosave
--                            numbered; the HD numbering trigger skips an autosave and
--                            numbers it when it is saved for real.
--   4. VEHICLE DETAIL (10.4)  Phase 9: the decoded engine was dropped at every HD hop
--                            (no column) and lost on LD quote -> WO/invoice. Adds
--                            truck_engine + truck_engine_info (HD documents) and
--                            vehicle_engine_info (LD documents + vehicles). engine_info
--                            is NHTSA "Other Engine Info", where cylinder deactivation
--                            (AFM/DOD) is stated - nothing decodes it yet (Phase 14).
--   5. LABOR ADJUSTMENTS (10.5) the missing UPDATE policy (own rows, authenticated).
--   6. Phase 8 needed no schema.
--
-- FOREIGN KEYS ARE FOUND, NOT ASSUMED. The live database and the migration files can
-- differ, so every FK change below reads pg_constraint for the actual constraint on that
-- column, drops it whatever it is called, and adds the intended one. The rules found
-- BEFORE this migration are saved and shown beside the rules AFTER it, at the end.
--
-- THE BACKFILL WRITES TO LIVE ROWS: section 1 copies the vehicle's year/make/model/VIN/
-- engine/trim onto every LD quote, work order and invoice that has a vehicle_id and no
-- snapshot yet. Row triggers on those three tables are disabled for the backfill only,
-- so updated_at and audit triggers do not record it as an edit.
--
-- Plain ASCII. The repo copy ends ROLLBACK; the applied copy ends COMMIT.

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. The FK rules as they are now, for the comparison at the end.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE nwi_202_fk_before ON COMMIT DROP AS
SELECT c.conrelid::regclass::text AS tbl, a.attname::text AS col,
       c.confrelid::regclass::text AS ref, c.confdeltype::text AS rule
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
 WHERE c.contype = 'f'
   AND c.confrelid IN ('public.vehicles'::regclass, 'public.hd_units'::regclass,
                       'public.customers'::regclass, 'public.hd_fleet_accounts'::regclass);

-- Set the FK on public.<tbl>(<col>) -> public.<ref>(id) to ON DELETE <rule>, whatever it
-- is now and whatever it is called. A table or column that does not exist is skipped
-- and said. SET NULL also drops NOT NULL on the column.
CREATE FUNCTION pg_temp.nwi_set_fk(p_tbl text, p_col text, p_ref text, p_rule text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_attnum smallint;
BEGIN
  IF p_rule NOT IN ('SET NULL', 'RESTRICT') THEN
    RAISE EXCEPTION '202: nwi_set_fk refuses rule %', p_rule;
  END IF;
  IF to_regclass('public.' || p_tbl) IS NULL THEN
    RETURN p_tbl || '.' || p_col || ': no such table - skipped';
  END IF;
  SELECT attnum INTO v_attnum FROM pg_attribute
   WHERE attrelid = ('public.' || p_tbl)::regclass AND attname = p_col AND NOT attisdropped;
  IF v_attnum IS NULL THEN
    RETURN p_tbl || '.' || p_col || ': no such column - skipped';
  END IF;
  FOR r IN
    SELECT conname FROM pg_constraint
     WHERE contype = 'f'
       AND conrelid = ('public.' || p_tbl)::regclass
       AND confrelid = ('public.' || p_ref)::regclass
       AND conkey = ARRAY[v_attnum]
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', p_tbl, r.conname);
  END LOOP;
  IF p_rule = 'SET NULL' THEN
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I DROP NOT NULL', p_tbl, p_col);
  END IF;
  EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I(id) ON DELETE %s',
                 p_tbl, left(p_tbl || '_' || p_col || '_' || p_ref || '_fkey', 63), p_col, p_ref, p_rule);
  RETURN p_tbl || '.' || p_col || ' -> ' || p_ref || ': ON DELETE ' || p_rule;
END $$;

-- The rule now on public.<tbl>(<col>) -> public.<ref>: a, r, c, n, d - or NULL when none.
CREATE FUNCTION pg_temp.nwi_fk_rule(p_tbl text, p_col text, p_ref text)
RETURNS text LANGUAGE sql AS $$
  SELECT c.confdeltype::text FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
   WHERE c.contype = 'f' AND c.conrelid = to_regclass('public.' || p_tbl)
     AND c.confrelid = to_regclass('public.' || p_ref) AND a.attname = p_col
   LIMIT 1
$$;

-- ---------------------------------------------------------------------------
-- 1. UNIT REMOVAL
-- ---------------------------------------------------------------------------
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS retired_at  timestamptz,
  ADD COLUMN IF NOT EXISTS retired_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS engine_info text;
CREATE INDEX IF NOT EXISTS vehicles_customer_retired_idx ON public.vehicles (customer_id, retired_at);

-- LD document snapshots: what the vehicle WAS when the document was written, so a
-- retired or deleted vehicle never empties a past quote, work order or invoice.
ALTER TABLE public.quotes
  ADD COLUMN IF NOT EXISTS vehicle_year        text,
  ADD COLUMN IF NOT EXISTS vehicle_make        text,
  ADD COLUMN IF NOT EXISTS vehicle_model       text,
  ADD COLUMN IF NOT EXISTS vehicle_vin         text,
  ADD COLUMN IF NOT EXISTS vehicle_engine      text,
  ADD COLUMN IF NOT EXISTS vehicle_trim        text,
  ADD COLUMN IF NOT EXISTS vehicle_engine_info text;
ALTER TABLE public.work_orders
  ADD COLUMN IF NOT EXISTS vehicle_year        text,
  ADD COLUMN IF NOT EXISTS vehicle_make        text,
  ADD COLUMN IF NOT EXISTS vehicle_model       text,
  ADD COLUMN IF NOT EXISTS vehicle_vin         text,
  ADD COLUMN IF NOT EXISTS vehicle_engine      text,
  ADD COLUMN IF NOT EXISTS vehicle_trim        text,
  ADD COLUMN IF NOT EXISTS vehicle_engine_info text;
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS vehicle_year        text,
  ADD COLUMN IF NOT EXISTS vehicle_make        text,
  ADD COLUMN IF NOT EXISTS vehicle_model       text,
  ADD COLUMN IF NOT EXISTS vehicle_vin         text,
  ADD COLUMN IF NOT EXISTS vehicle_engine      text,
  ADD COLUMN IF NOT EXISTS vehicle_trim        text,
  ADD COLUMN IF NOT EXISTS vehicle_engine_info text;

-- The backfill. Only rows with a vehicle_id and no snapshot yet; a value already on the
-- document (quotes.vehicle_engine from QuickWrench, migration 072) is kept.
ALTER TABLE public.quotes      DISABLE TRIGGER USER;
ALTER TABLE public.work_orders DISABLE TRIGGER USER;
ALTER TABLE public.invoices    DISABLE TRIGGER USER;

DO $$
DECLARE
  nq int; nw int; ni int;
BEGIN
  UPDATE public.quotes d
     SET vehicle_year   = v.year::text,
         vehicle_make   = v.make,
         vehicle_model  = v.model,
         vehicle_vin    = v.vin,
         vehicle_engine = COALESCE(d.vehicle_engine, v.engine),
         vehicle_trim   = v.trim
    FROM public.vehicles v
   WHERE d.vehicle_id = v.id
     AND d.vehicle_year IS NULL AND d.vehicle_make IS NULL AND d.vehicle_model IS NULL AND d.vehicle_vin IS NULL;
  GET DIAGNOSTICS nq = ROW_COUNT;

  UPDATE public.work_orders d
     SET vehicle_year   = v.year::text,
         vehicle_make   = v.make,
         vehicle_model  = v.model,
         vehicle_vin    = v.vin,
         vehicle_engine = v.engine,
         vehicle_trim   = v.trim
    FROM public.vehicles v
   WHERE d.vehicle_id = v.id
     AND d.vehicle_year IS NULL AND d.vehicle_make IS NULL AND d.vehicle_model IS NULL AND d.vehicle_vin IS NULL;
  GET DIAGNOSTICS nw = ROW_COUNT;

  UPDATE public.invoices d
     SET vehicle_year   = v.year::text,
         vehicle_make   = v.make,
         vehicle_model  = v.model,
         vehicle_vin    = v.vin,
         vehicle_engine = v.engine,
         vehicle_trim   = v.trim
    FROM public.vehicles v
   WHERE d.vehicle_id = v.id
     AND d.vehicle_year IS NULL AND d.vehicle_make IS NULL AND d.vehicle_model IS NULL AND d.vehicle_vin IS NULL;
  GET DIAGNOSTICS ni = ROW_COUNT;

  RAISE NOTICE '202 backfill: % quotes, % work orders, % invoices given their vehicle snapshot', nq, nw, ni;
END $$;

ALTER TABLE public.quotes      ENABLE TRIGGER USER;
ALTER TABLE public.work_orders ENABLE TRIGGER USER;
ALTER TABLE public.invoices    ENABLE TRIGGER USER;

-- Document FKs at vehicles.id and hd_units.id: nullable, ON DELETE SET NULL.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['quotes', 'work_orders', 'invoices', 'jobs'] LOOP
    RAISE NOTICE '202: %', pg_temp.nwi_set_fk(t, 'vehicle_id', 'vehicles', 'SET NULL');
  END LOOP;
  FOREACH t IN ARRAY ARRAY['hd_work_orders', 'hd_quotes', 'hd_invoices', 'hd_pm_checklists', 'hd_epa_log',
                           'hd_dot_inspections', 'hd_aerial_inspections', 'hd_equipment_inspections'] LOOP
    RAISE NOTICE '202: %', pg_temp.nwi_set_fk(t, 'unit_id', 'hd_units', 'SET NULL');
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. CUSTOMER DELETE
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  RAISE NOTICE '202: %', pg_temp.nwi_set_fk('vehicles', 'customer_id', 'customers', 'RESTRICT');
  FOREACH t IN ARRAY ARRAY['quotes', 'inspections', 'invoices', 'work_orders', 'jobs'] LOOP
    RAISE NOTICE '202: %', pg_temp.nwi_set_fk(t, 'customer_id', 'customers', 'SET NULL');
  END LOOP;
  FOREACH t IN ARRAY ARRAY['hd_dot_inspections', 'hd_aerial_inspections', 'hd_equipment_inspections'] LOOP
    RAISE NOTICE '202: %', pg_temp.nwi_set_fk(t, 'fleet_account_id', 'hd_fleet_accounts', 'SET NULL');
  END LOOP;
END $$;

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS retired_at timestamptz,
  ADD COLUMN IF NOT EXISTS retired_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS customers_user_retired_idx ON public.customers (user_id, retired_at);

ALTER TABLE public.hd_fleet_accounts
  ADD COLUMN IF NOT EXISTS retired_at timestamptz,
  ADD COLUMN IF NOT EXISTS retired_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS hd_fleet_accounts_user_retired_idx ON public.hd_fleet_accounts (user_id, retired_at);

-- ---------------------------------------------------------------------------
-- 3. QUOTE DRAFTS
-- ---------------------------------------------------------------------------
ALTER TABLE public.quotes    ALTER COLUMN quote_number DROP NOT NULL;
ALTER TABLE public.hd_quotes ALTER COLUMN quote_number DROP NOT NULL;
ALTER TABLE public.quotes    ADD COLUMN IF NOT EXISTS is_autosave boolean NOT NULL DEFAULT false;
ALTER TABLE public.hd_quotes ADD COLUMN IF NOT EXISTS is_autosave boolean NOT NULL DEFAULT false;

ALTER TABLE public.quotes    DROP CONSTRAINT IF EXISTS quotes_autosave_number_chk;
ALTER TABLE public.quotes    ADD CONSTRAINT quotes_autosave_number_chk
  CHECK (is_autosave OR quote_number IS NOT NULL);
ALTER TABLE public.hd_quotes DROP CONSTRAINT IF EXISTS hd_quotes_autosave_number_chk;
ALTER TABLE public.hd_quotes ADD CONSTRAINT hd_quotes_autosave_number_chk
  CHECK (is_autosave OR quote_number IS NOT NULL);

-- The HD numbering trigger (186), unchanged for an ordinary insert. An autosave insert
-- is left numberless; the update that turns it into a real quote takes the next number.
CREATE OR REPLACE FUNCTION public.hd_quotes_assign_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  yr text;
BEGIN
  IF NEW.user_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_autosave THEN
      RETURN NEW;
    END IF;
    IF NEW.quote_number IS NULL OR NEW.quote_number ~ '^Q-[0-9]{4}-[0-9]+$' THEN
      yr := COALESCE(substring(NEW.quote_number FROM '^Q-([0-9]{4})-'), to_char(now(), 'YYYY'));
      NEW.quote_number := 'Q-' || yr || '-' ||
        lpad(public.hd_take_document_number(NEW.user_id, 'hd_quote')::text, 4, '0');
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.is_autosave AND NOT NEW.is_autosave AND NEW.quote_number IS NULL THEN
      NEW.quote_number := 'Q-' || to_char(now(), 'YYYY') || '-' ||
        lpad(public.hd_take_document_number(NEW.user_id, 'hd_quote')::text, 4, '0');
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.hd_quotes_assign_number() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS hd_quotes_assign_number ON public.hd_quotes;
CREATE TRIGGER hd_quotes_assign_number
  BEFORE INSERT OR UPDATE OF is_autosave ON public.hd_quotes
  FOR EACH ROW EXECUTE FUNCTION public.hd_quotes_assign_number();

-- ---------------------------------------------------------------------------
-- 4. DECODED VEHICLE DETAIL (HD documents; LD columns are in section 1)
-- ---------------------------------------------------------------------------
ALTER TABLE public.hd_quotes
  ADD COLUMN IF NOT EXISTS truck_engine      text,
  ADD COLUMN IF NOT EXISTS truck_engine_info text;
ALTER TABLE public.hd_work_orders
  ADD COLUMN IF NOT EXISTS truck_engine      text,
  ADD COLUMN IF NOT EXISTS truck_engine_info text;
ALTER TABLE public.hd_invoices
  ADD COLUMN IF NOT EXISTS truck_engine      text,
  ADD COLUMN IF NOT EXISTS truck_engine_info text;

-- ---------------------------------------------------------------------------
-- 5. LABOR ADJUSTMENTS - the UPDATE policy 200 never had
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS labor_adjustments_update_own ON public.labor_adjustments;
CREATE POLICY labor_adjustments_update_own ON public.labor_adjustments
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());
GRANT UPDATE ON public.labor_adjustments TO authenticated;

-- ---------------------------------------------------------------------------
-- SELF-CHECK. Any failure raises, and the whole transaction is undone.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n int;
  t text;
BEGIN
  -- 1. Columns.
  SELECT count(*) INTO n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'vehicles'
     AND column_name IN ('retired_at', 'retired_by', 'engine_info');
  IF n <> 3 THEN RAISE EXCEPTION '202: vehicles has % of 3 new columns', n; END IF;

  FOREACH t IN ARRAY ARRAY['quotes', 'work_orders', 'invoices'] LOOP
    SELECT count(*) INTO n FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t AND is_nullable = 'YES'
       AND column_name IN ('vehicle_year', 'vehicle_make', 'vehicle_model', 'vehicle_vin',
                           'vehicle_engine', 'vehicle_trim', 'vehicle_engine_info');
    IF n <> 7 THEN RAISE EXCEPTION '202: % has % of 7 vehicle snapshot columns', t, n; END IF;
  END LOOP;

  FOREACH t IN ARRAY ARRAY['hd_quotes', 'hd_work_orders', 'hd_invoices'] LOOP
    SELECT count(*) INTO n FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t AND column_name IN ('truck_engine', 'truck_engine_info');
    IF n <> 2 THEN RAISE EXCEPTION '202: % has % of 2 engine columns', t, n; END IF;
  END LOOP;

  FOREACH t IN ARRAY ARRAY['customers', 'hd_fleet_accounts'] LOOP
    SELECT count(*) INTO n FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t AND column_name IN ('retired_at', 'retired_by');
    IF n <> 2 THEN RAISE EXCEPTION '202: % has % of 2 retire columns', t, n; END IF;
  END LOOP;

  -- No competing retired flag on hd_units: 161's `active` is the one.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
              AND table_name = 'hd_units' AND column_name IN ('retired_at', 'retired', 'deleted_at')) THEN
    RAISE EXCEPTION '202: hd_units has a second retired flag - 161 active is the one';
  END IF;

  -- 2. FK rules. 'n' = SET NULL, 'r' = RESTRICT.
  FOREACH t IN ARRAY ARRAY['quotes', 'work_orders', 'invoices', 'jobs'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL
       AND pg_temp.nwi_fk_rule(t, 'vehicle_id', 'vehicles') IS DISTINCT FROM 'n' THEN
      RAISE EXCEPTION '202: %.vehicle_id is not ON DELETE SET NULL', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['hd_work_orders', 'hd_quotes', 'hd_invoices', 'hd_pm_checklists', 'hd_epa_log',
                           'hd_dot_inspections', 'hd_aerial_inspections', 'hd_equipment_inspections'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL
       AND pg_temp.nwi_fk_rule(t, 'unit_id', 'hd_units') IS DISTINCT FROM 'n' THEN
      RAISE EXCEPTION '202: %.unit_id is not ON DELETE SET NULL', t;
    END IF;
  END LOOP;
  IF pg_temp.nwi_fk_rule('vehicles', 'customer_id', 'customers') IS DISTINCT FROM 'r' THEN
    RAISE EXCEPTION '202: vehicles.customer_id is not ON DELETE RESTRICT - a customer delete could destroy vehicles';
  END IF;
  FOREACH t IN ARRAY ARRAY['quotes', 'inspections', 'invoices', 'work_orders', 'jobs'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = t AND column_name = 'customer_id')
       AND pg_temp.nwi_fk_rule(t, 'customer_id', 'customers') IS DISTINCT FROM 'n' THEN
      RAISE EXCEPTION '202: %.customer_id is not ON DELETE SET NULL', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['hd_dot_inspections', 'hd_aerial_inspections', 'hd_equipment_inspections'] LOOP
    IF pg_temp.nwi_fk_rule(t, 'fleet_account_id', 'hd_fleet_accounts') IS DISTINCT FROM 'n' THEN
      RAISE EXCEPTION '202: %.fleet_account_id is not ON DELETE SET NULL', t;
    END IF;
  END LOOP;

  -- Nothing anywhere still CASCADEs from customers into vehicles.
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'f' AND conrelid = 'public.vehicles'::regclass
              AND confrelid = 'public.customers'::regclass AND confdeltype = 'c') THEN
    RAISE EXCEPTION '202: a customer delete still cascades into vehicles';
  END IF;

  -- 3. Quote drafts.
  SELECT count(*) INTO n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name IN ('quotes', 'hd_quotes')
     AND column_name = 'quote_number' AND is_nullable = 'YES';
  IF n <> 2 THEN RAISE EXCEPTION '202: quote_number is not nullable on both quote tables'; END IF;
  SELECT count(*) INTO n FROM pg_constraint
   WHERE conname IN ('quotes_autosave_number_chk', 'hd_quotes_autosave_number_chk');
  IF n <> 2 THEN RAISE EXCEPTION '202: the autosave CHECKs are missing'; END IF;
  SELECT count(*) INTO n FROM pg_trigger
   WHERE tgrelid = 'public.hd_quotes'::regclass AND tgname = 'hd_quotes_assign_number'
     AND (tgtype & 16) <> 0 AND (tgtype & 4) <> 0;   -- fires on UPDATE and on INSERT
  IF n <> 1 THEN RAISE EXCEPTION '202: hd_quotes_assign_number does not fire on insert and update'; END IF;

  -- 5. labor_adjustments.
  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'labor_adjustments'
     AND policyname = 'labor_adjustments_update_own' AND cmd = 'UPDATE' AND roles = '{authenticated}';
  IF n <> 1 THEN RAISE EXCEPTION '202: the labor_adjustments UPDATE policy is missing or not TO authenticated'; END IF;
  IF has_table_privilege('anon', 'public.labor_adjustments', 'UPDATE') THEN
    RAISE EXCEPTION '202: anon can update labor_adjustments';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.labor_adjustments'::regclass) THEN
    RAISE EXCEPTION '202: row level security is off on labor_adjustments';
  END IF;

  RAISE NOTICE '202: OK - unit removal, customer delete, quote drafts, vehicle detail and labor_adjustments update all in place';
END $$;

-- Every FK into vehicles, hd_units, customers and hd_fleet_accounts: the rule before this
-- migration and after it. a = NO ACTION, r = RESTRICT, c = CASCADE, n = SET NULL.
SELECT COALESCE(a.tbl, b.tbl) AS table_name, COALESCE(a.col, b.col) AS column_name,
       COALESCE(a.ref, b.ref) AS references_table, b.rule AS rule_before, a.rule AS rule_after
  FROM (SELECT c.conrelid::regclass::text AS tbl, att.attname::text AS col,
               c.confrelid::regclass::text AS ref, c.confdeltype::text AS rule
          FROM pg_constraint c
          JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = c.conkey[1]
         WHERE c.contype = 'f'
           AND c.confrelid IN ('public.vehicles'::regclass, 'public.hd_units'::regclass,
                               'public.customers'::regclass, 'public.hd_fleet_accounts'::regclass)) a
  FULL JOIN nwi_202_fk_before b ON b.tbl = a.tbl AND b.col = a.col AND b.ref = a.ref
 ORDER BY 3, 1, 2;

ROLLBACK;
