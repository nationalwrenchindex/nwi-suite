-- 196: QuickWrench diagnostic snapshots saved onto an HD quote or work order.
--
-- WHY. A QuickWrench result lived only in localStorage ('hd_last_quickwrench_result'),
-- one at a time, for 24 hours. Each new diagnostic overwrote the last, so a tech had to
-- re-run QuickWrench per job to read the torque specs again. This table keeps what the
-- tech saw, on the document it was for, with no expiry. The localStorage pull into the
-- quote's diagnosis field is unchanged and separate.
--
-- WHAT A ROW IS. One saved result: the analysis TEXT as captured (not a pointer to
-- hd_cached_diagnostics, which can be rewritten or aged out), the manufacturer, model,
-- symptom, which tool produced it, and when. SEVERAL ROWS PER DOCUMENT: one visit can
-- throw a truck code and a reefer alarm and both survive.
--
-- WHERE IT HANGS. Exactly one parent:
--   * quote_id      - an HD quote. Quotes have no jobs, so a quote snapshot never has a
--                     job_number.
--   * work_order_id - an HD work order, optionally on a job by job_number. job_number,
--                     never the job's id: hd_work_order_jobs rows are deleted and
--                     re-created when the line editor drops a job, while the number is
--                     what the tech sees.
-- When a quote first becomes a work order, its snapshots are COPIED onto the new work
-- order (carried_from = the quote snapshot's id), the same moment tech_name is copied.
-- The quote keeps its own rows. Each row cascades with its own parent only.
--
-- INTERNAL ONLY. Nothing customer-facing reads this table, and it never writes the
-- quote's diagnosis field, the work order's comments or anything on an invoice.
--
-- RLS: the owning account only, TO authenticated, and the parent document must be that
-- account's too (a foreign key does not apply RLS). anon has no privilege.
--
-- Additive only: one new table. No existing table, column, view or policy is touched.
-- No backfill. hd_cached_diagnostics is not altered.
--
-- Preview and production share one database. Applying this applies it to both.
-- Plain ASCII. The committed file ends in ROLLBACK: run the COMMIT copy to apply.

BEGIN;

CREATE TABLE IF NOT EXISTS public.hd_diagnostic_snapshots (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  quote_id       UUID        REFERENCES public.hd_quotes(id) ON DELETE CASCADE,
  work_order_id  UUID        REFERENCES public.hd_work_orders(id) ON DELETE CASCADE,
  job_number     INTEGER,
  tool           TEXT        NOT NULL,
  analysis       TEXT        NOT NULL,
  manufacturer   TEXT,
  model          TEXT,
  symptom        TEXT,
  captured_at    TIMESTAMPTZ NOT NULL,
  -- The quote snapshot this was copied from on conversion. No foreign key: the copy
  -- must survive the quote being deleted.
  carried_from   UUID,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT hd_diagnostic_snapshots_one_parent
    CHECK ((quote_id IS NULL) <> (work_order_id IS NULL)),
  CONSTRAINT hd_diagnostic_snapshots_job_on_work_order
    CHECK (job_number IS NULL OR (work_order_id IS NOT NULL AND job_number > 0)),
  CONSTRAINT hd_diagnostic_snapshots_tool_check
    CHECK (tool IN ('reefer', 'truck', 'electrical')),
  CONSTRAINT hd_diagnostic_snapshots_analysis_not_blank
    CHECK (btrim(analysis) <> '')
);

CREATE INDEX IF NOT EXISTS hd_diagnostic_snapshots_quote_idx
  ON public.hd_diagnostic_snapshots (quote_id) WHERE quote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS hd_diagnostic_snapshots_work_order_idx
  ON public.hd_diagnostic_snapshots (work_order_id) WHERE work_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS hd_diagnostic_snapshots_user_idx
  ON public.hd_diagnostic_snapshots (user_id);

ALTER TABLE public.hd_diagnostic_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "own hd diagnostic snapshots" ON public.hd_diagnostic_snapshots;
CREATE POLICY "own hd diagnostic snapshots" ON public.hd_diagnostic_snapshots
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND (quote_id IS NULL OR EXISTS (
      SELECT 1 FROM public.hd_quotes q
       WHERE q.id = hd_diagnostic_snapshots.quote_id AND q.user_id = auth.uid()))
    AND (work_order_id IS NULL OR EXISTS (
      SELECT 1 FROM public.hd_work_orders wo
       WHERE wo.id = hd_diagnostic_snapshots.work_order_id AND wo.user_id = auth.uid()))
  );

REVOKE ALL ON public.hd_diagnostic_snapshots FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.hd_diagnostic_snapshots TO authenticated;

COMMENT ON TABLE public.hd_diagnostic_snapshots IS
  'QuickWrench results saved onto an HD quote or work order (job by job_number). Internal only - never shown to a customer. No expiry.';

-- -- Self-checks. Any failure raises and rolls the whole migration back. -------------
DO $$
DECLARE
  n        INTEGER;
  seen     INTEGER;
  q_a      UUID;
  user_a   UUID;
  q_b      UUID;
  wo_a     UUID;
  refused  BOOLEAN;
BEGIN
  IF has_table_privilege('anon', 'public.hd_diagnostic_snapshots', 'SELECT')
     OR has_table_privilege('anon', 'public.hd_diagnostic_snapshots', 'INSERT') THEN
    RAISE EXCEPTION '196: anon has a privilege on hd_diagnostic_snapshots - nothing applied';
  END IF;

  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'hd_diagnostic_snapshots'
     AND NOT (roles = ARRAY['authenticated']::name[]);
  IF n > 0 THEN
    RAISE EXCEPTION '196: % policy(ies) on hd_diagnostic_snapshots not limited to authenticated - nothing applied', n;
  END IF;

  SET LOCAL ROLE anon;
  BEGIN
    SELECT count(*) INTO seen FROM public.hd_diagnostic_snapshots;
    RAISE EXCEPTION '196: anon could read hd_diagnostic_snapshots - nothing applied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;

  -- The shape: one parent only, a job only on a work order, a known tool.
  SELECT id, user_id INTO q_a, user_a FROM public.hd_quotes WHERE user_id IS NOT NULL ORDER BY created_at LIMIT 1;
  IF q_a IS NOT NULL THEN
    refused := false;
    BEGIN
      INSERT INTO public.hd_diagnostic_snapshots (user_id, quote_id, job_number, tool, analysis, captured_at)
      VALUES (user_a, q_a, 2, 'truck', '196 probe', now());
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION '196: a job_number on a quote snapshot was accepted - nothing applied'; END IF;

    refused := false;
    BEGIN
      INSERT INTO public.hd_diagnostic_snapshots (user_id, quote_id, tool, analysis, captured_at)
      VALUES (user_a, q_a, 'gemini', '196 probe', now());
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION '196: an unknown tool was accepted - nothing applied'; END IF;

    SELECT id INTO wo_a FROM public.hd_work_orders WHERE user_id = user_a LIMIT 1;
    IF wo_a IS NOT NULL THEN
      refused := false;
      BEGIN
        INSERT INTO public.hd_diagnostic_snapshots (user_id, quote_id, work_order_id, tool, analysis, captured_at)
        VALUES (user_a, q_a, wo_a, 'truck', '196 probe', now());
      EXCEPTION WHEN check_violation THEN refused := true;
      END;
      IF NOT refused THEN RAISE EXCEPTION '196: a snapshot with two parents was accepted - nothing applied'; END IF;
    END IF;

    -- As the quote's owner (authenticated): two snapshots on one quote both save, and
    -- another account's quote is refused.
    SELECT id INTO q_b FROM public.hd_quotes WHERE user_id IS NOT NULL AND user_id <> user_a LIMIT 1;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', user_a, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', user_a::text, true);
    SET LOCAL ROLE authenticated;
    INSERT INTO public.hd_diagnostic_snapshots (user_id, quote_id, tool, analysis, captured_at)
    VALUES (user_a, q_a, 'truck', '196 probe one', now()), (user_a, q_a, 'reefer', '196 probe two', now());
    SELECT count(*) INTO seen FROM public.hd_diagnostic_snapshots WHERE quote_id = q_a AND analysis LIKE '196 probe%';
    refused := true;
    IF q_b IS NOT NULL THEN
      refused := false;
      BEGIN
        INSERT INTO public.hd_diagnostic_snapshots (user_id, quote_id, tool, analysis, captured_at)
        VALUES (user_a, q_b, 'truck', '196 probe foreign', now());
      EXCEPTION WHEN insufficient_privilege THEN refused := true;
      END;
    END IF;
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '', true);
    PERFORM set_config('request.jwt.claim.sub', '', true);

    DELETE FROM public.hd_diagnostic_snapshots WHERE analysis LIKE '196 probe%';

    IF seen <> 2 THEN
      RAISE EXCEPTION '196: the owner saved % of 2 snapshots on one quote - nothing applied', seen;
    END IF;
    IF NOT refused THEN
      RAISE EXCEPTION '196: an account could attach a snapshot to another account''s quote - nothing applied';
    END IF;
  END IF;

  SELECT count(*) INTO n FROM public.hd_diagnostic_snapshots;
  IF n <> 0 THEN
    RAISE EXCEPTION '196: % row(s) left after the probes - nothing applied', n;
  END IF;
END $$;

-- What the editor shows last. Expect: table_exists = true, anon_select = false,
-- policies = 1, rows = 0.
SELECT to_regclass('public.hd_diagnostic_snapshots') IS NOT NULL                        AS table_exists,
       has_table_privilege('anon', 'public.hd_diagnostic_snapshots', 'SELECT')         AS anon_select,
       (SELECT count(*) FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'hd_diagnostic_snapshots')        AS policies,
       (SELECT count(*) FROM public.hd_diagnostic_snapshots)                           AS rows;

ROLLBACK;
