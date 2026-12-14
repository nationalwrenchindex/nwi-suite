-- 199: open/received tracking on quotes and work orders, and work_orders.job_id.
--
-- WHY (tracking). An LD invoice records when the customer opened its link
-- (invoices.customer_viewed_at) and how many times (invoices.customer_view_count), and
-- the shop's screen shows it. Quotes and work orders did not, on HD at all:
--   * hd_quotes       had neither column.
--   * hd_work_orders  had customer_viewed_at but no count.
--   * work_orders     had customer_viewed_at but no count.
--   * quotes (LD)     already has viewed_at and view_count - NOT touched here; the code
--                     reads those.
-- This adds the missing ones with the invoice pattern: a timestamp of the latest open,
-- a count that starts at 0. "Opened" means the customer's link was loaded. It is NOT
-- delivery status (Twilio/Resend) - that is a separate, unbuilt piece.
--
-- WHY (job_id). A work order started from an appointment (the scheduler's "Start from
-- this appointment") has no column to remember which appointment it came from;
-- invoices already carry job_id. Nullable, and set null if the appointment is deleted,
-- so deleting an appointment never deletes or blocks a work order.
--
-- SAFE TO RUN AGAIN: every statement is IF NOT EXISTS. Nothing is rewritten or dropped.
-- Existing rows read count 0 and no timestamp - true: nobody was counted before.
-- No view, no policy: new columns fall under each table's existing row level security.
--
-- Plain 7-bit ASCII (scripts/check-sql-ascii.cjs). This file ends in ROLLBACK: it
-- proves itself and changes nothing. Replace the last line with COMMIT to apply.

BEGIN;

ALTER TABLE public.hd_quotes      ADD COLUMN IF NOT EXISTS customer_viewed_at  timestamptz;
ALTER TABLE public.hd_quotes      ADD COLUMN IF NOT EXISTS customer_view_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.hd_work_orders ADD COLUMN IF NOT EXISTS customer_view_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.work_orders    ADD COLUMN IF NOT EXISTS customer_view_count integer NOT NULL DEFAULT 0;

ALTER TABLE public.work_orders    ADD COLUMN IF NOT EXISTS job_id uuid
  REFERENCES public.jobs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS work_orders_job_id_idx
  ON public.work_orders (job_id) WHERE job_id IS NOT NULL;

-- SELF-CHECK. Any failure raises, and the whole transaction is undone.
DO $$
DECLARE
  want RECORD;
  got  RECORD;
BEGIN
  FOR want IN
    SELECT * FROM (VALUES
      ('hd_quotes',      'customer_viewed_at',  'timestamp with time zone', 'YES', NULL::text),
      ('hd_quotes',      'customer_view_count', 'integer',                  'NO',  '0'),
      ('hd_work_orders', 'customer_viewed_at',  'timestamp with time zone', 'YES', NULL::text),
      ('hd_work_orders', 'customer_view_count', 'integer',                  'NO',  '0'),
      ('work_orders',    'customer_viewed_at',  'timestamp with time zone', 'YES', NULL::text),
      ('work_orders',    'customer_view_count', 'integer',                  'NO',  '0'),
      ('work_orders',    'job_id',              'uuid',                     'YES', NULL::text)
    ) AS w(tbl, col, typ, nullable, dflt)
  LOOP
    SELECT data_type, is_nullable, column_default INTO got
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = want.tbl AND column_name = want.col;
    IF NOT FOUND THEN
      RAISE EXCEPTION '199: %.% is missing - nothing applied', want.tbl, want.col;
    END IF;
    IF got.data_type <> want.typ OR got.is_nullable <> want.nullable
       OR COALESCE(got.column_default, '') <> COALESCE(want.dflt, '') THEN
      RAISE EXCEPTION '199: %.% is % nullable=% default=% (wanted % nullable=% default=%) - nothing applied',
        want.tbl, want.col, got.data_type, got.is_nullable, got.column_default,
        want.typ, want.nullable, want.dflt;
    END IF;
  END LOOP;

  -- job_id points at jobs and lets go of a deleted appointment.
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
     WHERE c.conrelid = 'public.work_orders'::regclass
       AND c.contype = 'f'
       AND c.confrelid = 'public.jobs'::regclass
       AND c.confdeltype = 'n'
       AND (SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = c.conkey[1]) = 'job_id'
  ) THEN
    RAISE EXCEPTION '199: work_orders.job_id has no ON DELETE SET NULL key to jobs - nothing applied';
  END IF;

  -- Nothing existing was counted.
  IF EXISTS (SELECT 1 FROM public.hd_quotes      WHERE customer_view_count <> 0)
  OR EXISTS (SELECT 1 FROM public.hd_work_orders WHERE customer_view_count <> 0)
  OR EXISTS (SELECT 1 FROM public.work_orders    WHERE customer_view_count <> 0 OR job_id IS NOT NULL) THEN
    RAISE EXCEPTION '199: an existing row reads a count or a job it never had - nothing applied';
  END IF;
END $$;

SELECT table_name, column_name, data_type, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND (table_name, column_name) IN (
     ('hd_quotes',      'customer_viewed_at'),
     ('hd_quotes',      'customer_view_count'),
     ('hd_work_orders', 'customer_view_count'),
     ('work_orders',    'customer_view_count'),
     ('work_orders',    'job_id'))
 ORDER BY table_name, column_name;

ROLLBACK;
