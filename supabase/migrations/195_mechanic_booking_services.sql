-- 195: which services a MECHANIC shop offers on its public booking page.
--
-- WHY. Every mechanic account's booking page lists all of MECHANIC_SERVICES
-- (src/lib/scheduler.ts). A shop that does not do tires was offering tires to its
-- customers under its own business name.
--
-- WHAT THIS DOES. Creates public.mechanic_booking_services: one row per (shop, service
-- name) the shop has made a choice about, is_offered true or false. Nothing else.
-- No existing table, column, view or policy is touched. profiles_booking (122) is NOT
-- changed: the booking page reads this table with the service client.
--
-- ABSENCE MEANS OFFERED. A shop with no rows offers every service, exactly as today,
-- and a service with no row for a shop is offered. Only is_offered = false hides a
-- service. So a mechanic who never opens the setting sees no change, and a service
-- added to MECHANIC_SERVICES later is offered until the shop turns it off.
--
-- service_name is not checked against the list here: the list lives in code, and a
-- CHECK would need a migration every time it changed. The save route only accepts
-- names that are in MECHANIC_SERVICES, and a stray name matches nothing on the page.
--
-- RLS: the owning account only, TO authenticated. anon has no privilege at all.
--
-- Preview and production share one database. Applying this applies it to both.
-- Plain ASCII. The committed file ends in ROLLBACK: run the COMMIT copy to apply.

BEGIN;

CREATE TABLE IF NOT EXISTS public.mechanic_booking_services (
  user_id       UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  service_name  TEXT        NOT NULL,
  is_offered    BOOLEAN     NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT mechanic_booking_services_pkey PRIMARY KEY (user_id, service_name),
  CONSTRAINT mechanic_booking_services_name_not_blank CHECK (btrim(service_name) <> '')
);

ALTER TABLE public.mechanic_booking_services ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "own mechanic booking services" ON public.mechanic_booking_services;
CREATE POLICY "own mechanic booking services" ON public.mechanic_booking_services
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

REVOKE ALL ON public.mechanic_booking_services FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.mechanic_booking_services TO authenticated;

COMMENT ON TABLE public.mechanic_booking_services IS
  'Per mechanic shop: services from MECHANIC_SERVICES it has turned on or off for its public booking page. No row = offered. Only is_offered = false hides a service.';

-- -- Self-checks. Any failure raises and rolls the whole migration back. -------------
DO $$
DECLARE
  n       INTEGER;
  user_a  UUID;
  user_b  UUID;
  seen    INTEGER;
BEGIN
  -- anon holds no privilege on the table.
  IF has_table_privilege('anon', 'public.mechanic_booking_services', 'SELECT')
     OR has_table_privilege('anon', 'public.mechanic_booking_services', 'INSERT') THEN
    RAISE EXCEPTION '195: anon has a privilege on mechanic_booking_services - nothing applied';
  END IF;

  -- Every policy on it names authenticated, never PUBLIC.
  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'mechanic_booking_services'
     AND NOT (roles = ARRAY['authenticated']::name[]);
  IF n > 0 THEN
    RAISE EXCEPTION '195: % policy(ies) on mechanic_booking_services not limited to authenticated - nothing applied', n;
  END IF;

  -- As anon: nothing readable, nothing writable.
  SET LOCAL ROLE anon;
  BEGIN
    SELECT count(*) INTO seen FROM public.mechanic_booking_services;
    RAISE EXCEPTION '195: anon could read mechanic_booking_services - nothing applied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;

  -- As a signed-in account: its own rows only. Two probe rows on two real accounts,
  -- removed again below (and the whole thing is inside this transaction anyway).
  SELECT id INTO user_a FROM auth.users ORDER BY created_at LIMIT 1;
  SELECT id INTO user_b FROM auth.users WHERE id <> user_a ORDER BY created_at LIMIT 1;
  IF user_a IS NOT NULL AND user_b IS NOT NULL THEN
    INSERT INTO public.mechanic_booking_services (user_id, service_name, is_offered)
    VALUES (user_a, '__195_probe__', false), (user_b, '__195_probe__', false);

    PERFORM set_config('request.jwt.claims', json_build_object('sub', user_a, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', user_a::text, true);
    SET LOCAL ROLE authenticated;
    SELECT count(*) INTO seen FROM public.mechanic_booking_services WHERE service_name = '__195_probe__';
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '', true);
    PERFORM set_config('request.jwt.claim.sub', '', true);

    DELETE FROM public.mechanic_booking_services WHERE service_name = '__195_probe__';

    IF seen <> 1 THEN
      RAISE EXCEPTION '195: a signed-in account sees % probe rows, expected only its own 1 - nothing applied', seen;
    END IF;
  END IF;

  SELECT count(*) INTO n FROM public.mechanic_booking_services;
  IF n <> 0 THEN
    RAISE EXCEPTION '195: % row(s) left after the probe - nothing applied', n;
  END IF;
END $$;

-- What the editor shows last. Expect: table_exists = true, anon_select = false,
-- policies = 1, rows = 0.
SELECT to_regclass('public.mechanic_booking_services') IS NOT NULL                       AS table_exists,
       has_table_privilege('anon', 'public.mechanic_booking_services', 'SELECT')        AS anon_select,
       (SELECT count(*) FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'mechanic_booking_services')       AS policies,
       (SELECT count(*) FROM public.mechanic_booking_services)                          AS rows;

ROLLBACK;
