-- 200: labor_adjustments - what the AI suggested, and what the shop actually billed.
--
-- WHY. Brock, Dec 14, 2026 (Brief F, C5). LD QuickWrench now starts a job's labor at
-- the AI's estimate (the midpoint of its range, marked ESTIMATED with the range beside
-- it) and the shop can change it up or down; the shop's figure is what bills. When the
-- shop does change it, both figures are kept here with the job description and the
-- vehicle, so the data exists when the real-world labor guide is built. Without this
-- every override between now and then is lost.
--
-- NOTHING READS THIS YET. No view, no report, no learning. Whatever reads it later
-- must apply the allowlist of real subscriber accounts (CLAUDE.md, "Learning from
-- completed work"); this table only makes sure the rows exist.
--
-- ONE ROW per overridden line per save (lib/labor-adjustments). A line billed exactly
-- at the AI's suggestion is not written: the shop did not adjust it.
--
-- THE DEMO / SMOKE ACCOUNT NEVER FEEDS IT. 4a8c046f-7db3-42bb-8422-fd47efb7678c is
-- refused by the code that writes, and again here by a CHECK constraint, so a row for
-- it cannot exist however it is written.
--
-- SECURITY. Row level security on. The shop reads and inserts its OWN rows only; both
-- policies name their role (TO authenticated). No update, no delete policy: a recorded
-- adjustment is a record. anon is revoked explicitly. Not a view, so security_invoker
-- does not apply.
--
-- SAFE TO RUN AGAIN: IF NOT EXISTS throughout; policies are dropped and re-created.
--
-- Plain 7-bit ASCII (scripts/check-sql-ascii.cjs). This file ends in ROLLBACK: it
-- proves itself and changes nothing. Replace the last line with COMMIT to apply.

BEGIN;

CREATE TABLE IF NOT EXISTS public.labor_adjustments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  suite            text NOT NULL DEFAULT 'ld',
  source           text NOT NULL DEFAULT 'quickwrench',
  document_type    text NOT NULL DEFAULT 'quote',
  document_id      uuid,
  job_key          text,
  job_description  text NOT NULL,
  vehicle_year     text,
  vehicle_make     text,
  vehicle_model    text,
  vehicle_engine   text,
  vin              text,
  ai_low           numeric(6,2) NOT NULL,
  ai_high          numeric(6,2) NOT NULL,
  ai_suggested     numeric(6,2) NOT NULL,
  billed_hours     numeric(6,2) NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT labor_adjustments_suite_chk    CHECK (suite IN ('ld', 'hd')),
  CONSTRAINT labor_adjustments_doc_type_chk CHECK (document_type IN ('quote', 'work_order', 'invoice')),
  CONSTRAINT labor_adjustments_hours_chk    CHECK (ai_low >= 0 AND ai_high >= ai_low AND ai_suggested >= 0 AND billed_hours >= 0),
  CONSTRAINT labor_adjustments_not_demo_chk CHECK (user_id <> '4a8c046f-7db3-42bb-8422-fd47efb7678c'::uuid)
);

CREATE INDEX IF NOT EXISTS labor_adjustments_user_created_idx
  ON public.labor_adjustments (user_id, created_at DESC);

ALTER TABLE public.labor_adjustments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS labor_adjustments_select_own ON public.labor_adjustments;
CREATE POLICY labor_adjustments_select_own ON public.labor_adjustments
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS labor_adjustments_insert_own ON public.labor_adjustments;
CREATE POLICY labor_adjustments_insert_own ON public.labor_adjustments
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());

REVOKE ALL ON public.labor_adjustments FROM anon, PUBLIC;
GRANT SELECT, INSERT ON public.labor_adjustments TO authenticated;

-- SELF-CHECK. Any failure raises, and the whole transaction is undone.
DO $$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'labor_adjustments'
     AND column_name IN ('user_id', 'job_description', 'vehicle_year', 'vehicle_make',
                         'vehicle_model', 'vehicle_engine', 'vin', 'ai_low', 'ai_high',
                         'ai_suggested', 'billed_hours', 'document_id');
  IF n <> 12 THEN
    RAISE EXCEPTION '200: labor_adjustments has % of 12 expected columns - nothing applied', n;
  END IF;

  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.labor_adjustments'::regclass) THEN
    RAISE EXCEPTION '200: row level security is not enabled - nothing applied';
  END IF;

  IF has_table_privilege('anon', 'public.labor_adjustments', 'SELECT')
     OR has_table_privilege('anon', 'public.labor_adjustments', 'INSERT') THEN
    RAISE EXCEPTION '200: anon can read or write labor_adjustments - nothing applied';
  END IF;

  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'labor_adjustments'
     AND NOT ('authenticated' = ANY (roles));
  IF n <> 0 THEN
    RAISE EXCEPTION '200: % labor_adjustments policies do not name TO authenticated - nothing applied', n;
  END IF;

  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'labor_adjustments';
  IF n <> 2 THEN
    RAISE EXCEPTION '200: expected 2 policies on labor_adjustments, found % - nothing applied', n;
  END IF;

  SELECT count(*) INTO n FROM pg_constraint
   WHERE conrelid = 'public.labor_adjustments'::regclass
     AND conname = 'labor_adjustments_not_demo_chk';
  IF n <> 1 THEN
    RAISE EXCEPTION '200: the demo-account CHECK is missing - nothing applied';
  END IF;

  RAISE NOTICE '200: labor_adjustments OK - 12 columns, RLS on, 2 policies TO authenticated, anon revoked, demo account refused';
END $$;

ROLLBACK;
