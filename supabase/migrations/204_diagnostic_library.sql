-- 204: diagnostic library - vehicle columns and a review path on hd_cached_diagnostics
--
-- The cache (064, 065, 066) becomes a reviewed library. All new columns are nullable
-- except review_status, and nothing is backfilled. No row is deleted or rewritten.
--
--   vehicle_year, vehicle_make, vehicle_model, vehicle_engine
--       The road vehicle a coded lookup was for, so the library can be browsed and
--       grouped, not only looked up by key. Null on reefer rows and on old rows.
--   review_status  TEXT NOT NULL DEFAULT 'unreviewed'
--       'unreviewed' | 'verified' | 'corrected' | 'rejected'. Every existing row
--       reads 'unreviewed' through the column default - nothing has been reviewed yet,
--       so nothing may say it has.
--   corrected_html
--       A human's replacement answer. Served in place of result_html when present.
--   review_note
--       Why an entry was verified, corrected or rejected.
--   reviewed_by, reviewed_at
--       ALREADY ADDED by 065 (reviewed_by references auth.users). Re-stated with
--       IF NOT EXISTS so this file is complete on its own; a no-op where 065 ran.
--   base_key
--       The cache key WITHOUT the prompt version ("truck-...-123-4", not "...@p2").
--       Written by the app on every new row. A verified or corrected entry is found by
--       base_key when the versioned key misses, so a prompt-version bump does not orphan
--       a human-reviewed answer. Null on rows written before this migration (all of
--       them unreviewed).
--
-- RLS is NOT changed. Reads stay open to authenticated users ("read cache", 064); every
-- write keeps going through the service-role client. Review writes are founder-only and
-- go through a server route, never a user policy.
--
-- Preview and production share one database. Applying this applies it to both.
-- Plain ASCII. The committed file ends in ROLLBACK: run the COMMIT copy to apply.

BEGIN;

ALTER TABLE public.hd_cached_diagnostics
  ADD COLUMN IF NOT EXISTS vehicle_year   TEXT,
  ADD COLUMN IF NOT EXISTS vehicle_make   TEXT,
  ADD COLUMN IF NOT EXISTS vehicle_model  TEXT,
  ADD COLUMN IF NOT EXISTS vehicle_engine TEXT,
  ADD COLUMN IF NOT EXISTS review_status  TEXT NOT NULL DEFAULT 'unreviewed',
  ADD COLUMN IF NOT EXISTS corrected_html TEXT,
  ADD COLUMN IF NOT EXISTS review_note    TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_by    UUID REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS reviewed_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS base_key       TEXT;

ALTER TABLE public.hd_cached_diagnostics
  DROP CONSTRAINT IF EXISTS hd_cached_diagnostics_review_status_check;
ALTER TABLE public.hd_cached_diagnostics
  ADD CONSTRAINT hd_cached_diagnostics_review_status_check
  CHECK (review_status IN ('unreviewed', 'verified', 'corrected', 'rejected'));

CREATE INDEX IF NOT EXISTS idx_hd_cached_diagnostics_review_status
  ON public.hd_cached_diagnostics (review_status);

CREATE INDEX IF NOT EXISTS idx_hd_cached_diagnostics_search_count
  ON public.hd_cached_diagnostics (search_count DESC);

-- The version-bump fallback: only reviewed rows are ever looked up by base_key.
CREATE INDEX IF NOT EXISTS idx_hd_cached_diagnostics_base_key_reviewed
  ON public.hd_cached_diagnostics (base_key)
  WHERE review_status IN ('verified', 'corrected');

-- Self-check. Any failure RAISEs, so a bad apply rolls back.
DO $$
DECLARE
  n INTEGER;
  missing TEXT;
BEGIN
  SELECT string_agg(c, ', ') INTO missing
    FROM unnest(ARRAY['vehicle_year', 'vehicle_make', 'vehicle_model', 'vehicle_engine',
                      'review_status', 'corrected_html', 'review_note', 'reviewed_by',
                      'reviewed_at', 'base_key']) AS c
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = 'public' AND table_name = 'hd_cached_diagnostics'
                        AND column_name = c);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '204: hd_cached_diagnostics columns missing: %', missing;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'hd_cached_diagnostics'
                    AND column_name = 'review_status' AND is_nullable = 'NO'
                    AND column_default LIKE '''unreviewed''%') THEN
    RAISE EXCEPTION '204: review_status is not TEXT NOT NULL DEFAULT unreviewed';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.hd_cached_diagnostics'::regclass
                    AND conname = 'hd_cached_diagnostics_review_status_check') THEN
    RAISE EXCEPTION '204: review_status CHECK missing';
  END IF;

  SELECT count(*) INTO n FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = 'hd_cached_diagnostics'
     AND indexname IN ('idx_hd_cached_diagnostics_review_status',
                       'idx_hd_cached_diagnostics_search_count',
                       'idx_hd_cached_diagnostics_base_key_reviewed');
  IF n <> 3 THEN RAISE EXCEPTION '204: indexes missing (found % of 3)', n; END IF;

  -- Nothing may claim a review that did not happen.
  SELECT count(*) INTO n FROM public.hd_cached_diagnostics WHERE review_status <> 'unreviewed';
  IF n <> 0 THEN RAISE EXCEPTION '204: % rows are not unreviewed; expected none', n; END IF;

  -- RLS unchanged: still on, and no write policy for any user role.
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.hd_cached_diagnostics'::regclass) THEN
    RAISE EXCEPTION '204: RLS is off on hd_cached_diagnostics';
  END IF;
  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'hd_cached_diagnostics' AND cmd <> 'SELECT';
  IF n <> 0 THEN RAISE EXCEPTION '204: % write policies on hd_cached_diagnostics; expected none', n; END IF;
  IF has_table_privilege('anon', 'public.hd_cached_diagnostics', 'SELECT')
     AND EXISTS (SELECT 1 FROM pg_policies
                  WHERE schemaname = 'public' AND tablename = 'hd_cached_diagnostics'
                    AND ('public' = ANY (roles) OR 'anon' = ANY (roles))) THEN
    RAISE EXCEPTION '204: a policy on hd_cached_diagnostics reaches anon';
  END IF;

  RAISE NOTICE '204: OK - vehicle columns, review_status (all unreviewed), corrected_html, review_note, base_key, 3 indexes, RLS unchanged';
END $$;

ROLLBACK;
