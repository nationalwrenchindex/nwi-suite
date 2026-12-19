-- 201: labor_adjustments - which unit the job was on (HD typed jobs, Dec 19, 2026)
--
-- Migration 200 recorded the vehicle (year, make, model, engine, VIN). An HD job is
-- often on a machine that is not the truck: a reefer unit or a trailer. A labor time
-- is close to worthless without knowing whether it was a Vector or an X2, so each HD
-- record now carries the unit too.
--
-- The four columns Brock asked for:
--   equipment_type  - reefer | truck | trailer (the QuickWrench tab the job came from)
--   unit_number     - the shop's unit number
--   serial_number   - the unit's serial
--   unit_id         - the linked unit row, when the quote had one
-- Plus two more, stated in the report rather than added silently:
--   unit_manufacturer, unit_model - a free-typed unit has no unit_id, so without these
--   the make and model of a reefer or trailer would be lost. vehicle_make/vehicle_model
--   stay the TRUCK (the one a reefer is mounted on).
--
-- All six are nullable text/uuid, no default, no constraint, no FK (a deleted unit must
-- not take its labor history with it). LD rows leave them NULL. Nothing else changes:
-- the demo-account CHECK, RLS, the two policies and the grants from 200 are untouched.
--
-- Plain ASCII. The repo copy ends ROLLBACK; the applied copy ends COMMIT.

BEGIN;

ALTER TABLE public.labor_adjustments
  ADD COLUMN IF NOT EXISTS equipment_type    text,
  ADD COLUMN IF NOT EXISTS unit_number       text,
  ADD COLUMN IF NOT EXISTS serial_number     text,
  ADD COLUMN IF NOT EXISTS unit_id           uuid,
  ADD COLUMN IF NOT EXISTS unit_manufacturer text,
  ADD COLUMN IF NOT EXISTS unit_model        text;

-- SELF-CHECK. Any failure raises, and the whole transaction is undone.
DO $$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'labor_adjustments'
     AND column_name IN ('equipment_type', 'unit_number', 'serial_number', 'unit_id',
                         'unit_manufacturer', 'unit_model')
     AND is_nullable = 'YES';
  IF n <> 6 THEN
    RAISE EXCEPTION '201: labor_adjustments has % of 6 new nullable columns - nothing applied', n;
  END IF;

  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.labor_adjustments'::regclass) THEN
    RAISE EXCEPTION '201: row level security is not enabled - nothing applied';
  END IF;

  IF has_table_privilege('anon', 'public.labor_adjustments', 'SELECT')
     OR has_table_privilege('anon', 'public.labor_adjustments', 'INSERT') THEN
    RAISE EXCEPTION '201: anon can read or write labor_adjustments - nothing applied';
  END IF;

  SELECT count(*) INTO n FROM pg_constraint
   WHERE conrelid = 'public.labor_adjustments'::regclass
     AND conname = 'labor_adjustments_not_demo_chk';
  IF n <> 1 THEN
    RAISE EXCEPTION '201: the demo-account CHECK from 200 is missing - nothing applied';
  END IF;

  RAISE NOTICE '201: labor_adjustments OK - 6 unit columns added, RLS on, anon revoked, demo account still refused';
END $$;

ROLLBACK;
