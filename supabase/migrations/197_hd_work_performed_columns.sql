-- 197: room for the write-ups - work performed per job, a detail line per work order
-- line, and the invoice's copy of both.
--
-- WHAT IS ADDED. Five nullable or defaulted columns, nothing else:
--   * hd_work_order_line_items.detail     text NULL   - the detail under one line
--   * hd_work_order_jobs.work_performed   text NULL   - what was done on one job
--   * hd_invoices.job_work_performed      jsonb NULL  - the invoice's copy, by job
--   * hd_invoices.print_procedures        boolean NOT NULL DEFAULT false
--   * hd_quotes.work_performed            text NULL
--
-- NOTHING READS OR WRITES THEM YET. This migration only makes room. No code in this
-- commit names any of the five, so applying it early or late changes nothing on screen.
--
-- THE isMissingJobsSchema TRAP (src/lib/hd/work-order-jobs.ts). That function reads
-- "migration 177 is not applied" out of an error code 42P01 / PGRST205 / 42703 /
-- PGRST204 whose message names hd_work_order_jobs or job_id, and every caller then
-- treats the work order as having NO JOBS. Without 197, a write or select naming
-- hd_work_order_jobs.work_performed fails with exactly that shape ("Could not find the
-- 'work_performed' column of 'hd_work_order_jobs'") - which would be misread as 177
-- missing and silently drop every job off the work order. The same commit therefore
-- makes isMissingJobsSchema answer FALSE for any message naming one of 197's columns,
-- and adds isMissing197Column for the caller that must retry without it. A missing 197
-- column is its own condition, never "no jobs".
--
-- hd_invoices.print_procedures: ADD COLUMN ... NOT NULL DEFAULT false is a metadata-only
-- change on Postgres 11+ (no table rewrite); every existing invoice reads false, which
-- is today's behaviour (procedures never print).
--
-- RLS: columns inherit their table's policies. No policy, view or grant is touched, so
-- anon gains nothing. No backfill. No existing column is altered.
--
-- Preview and production share one database. Applying this applies it to both.
-- Plain ASCII. The committed file ends in ROLLBACK: run the COMMIT copy to apply.

BEGIN;

ALTER TABLE public.hd_work_order_line_items ADD COLUMN IF NOT EXISTS detail           text;
ALTER TABLE public.hd_work_order_jobs       ADD COLUMN IF NOT EXISTS work_performed   text;
ALTER TABLE public.hd_invoices              ADD COLUMN IF NOT EXISTS job_work_performed jsonb;
ALTER TABLE public.hd_invoices              ADD COLUMN IF NOT EXISTS print_procedures boolean NOT NULL DEFAULT false;
ALTER TABLE public.hd_quotes                ADD COLUMN IF NOT EXISTS work_performed   text;

-- Self-check: each column exists with the type, nullability and default asked for.
-- Any mismatch raises, and the transaction applies nothing.
DO $$
DECLARE
  want RECORD;
  got  RECORD;
BEGIN
  FOR want IN
    SELECT * FROM (VALUES
      ('hd_work_order_line_items', 'detail',             'text',    'YES', NULL::text),
      ('hd_work_order_jobs',       'work_performed',     'text',    'YES', NULL::text),
      ('hd_invoices',              'job_work_performed', 'jsonb',   'YES', NULL::text),
      ('hd_invoices',              'print_procedures',   'boolean', 'NO',  'false'),
      ('hd_quotes',                'work_performed',     'text',    'YES', NULL::text)
    ) AS w(tbl, col, typ, nullable, dflt)
  LOOP
    SELECT data_type, is_nullable, column_default INTO got
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = want.tbl AND column_name = want.col;
    IF NOT FOUND THEN
      RAISE EXCEPTION '197: %.% was not added - nothing applied', want.tbl, want.col;
    END IF;
    IF got.data_type <> want.typ OR got.is_nullable <> want.nullable
       OR COALESCE(got.column_default, '') <> COALESCE(want.dflt, '') THEN
      RAISE EXCEPTION '197: %.% is % nullable=% default=% (wanted % nullable=% default=%) - nothing applied',
        want.tbl, want.col, got.data_type, got.is_nullable, got.column_default,
        want.typ, want.nullable, want.dflt;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM public.hd_invoices WHERE print_procedures IS DISTINCT FROM false) THEN
    RAISE EXCEPTION '197: an existing invoice reads print_procedures other than false - nothing applied';
  END IF;
END $$;

-- What the editor shows last. Expect five rows, matching the list above.
SELECT table_name, column_name, data_type, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND (table_name, column_name) IN (
     ('hd_work_order_line_items', 'detail'),
     ('hd_work_order_jobs',       'work_performed'),
     ('hd_invoices',              'job_work_performed'),
     ('hd_invoices',              'print_procedures'),
     ('hd_quotes',                'work_performed'))
 ORDER BY table_name, column_name;

ROLLBACK;
