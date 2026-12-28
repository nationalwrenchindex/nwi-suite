-- 203: schema batch (overnight run, Dec 28, 2026)
--
-- One migration for the whole run. Sections:
--   1. FIXES (workstream 1)        hd_expenses.vendor; hd_units.vin and
--                                  hd_units.next_service_due. hd_units.current_odometer
--                                  already exists (132) and is NOT added here.
--   2. PAYMENTS (workstream 2)     public.payments, append-only by design. A mistake is
--                                  corrected with a reversing row (negative amount,
--                                  reverses_id set), never an edit or a delete - the
--                                  same discipline as stock_movement (151).
--   3. INVENTORY LOOKUP (ws 3)     hd_work_order_line_items.part_id -> parts(id)
--                                  ON DELETE SET NULL (never CASCADE: deleting a catalog
--                                  part must not delete billing history), indexed;
--                                  inventory.markup_percent, nullable per-part markup.
--   4. AGENT GATE (ws 5)           profiles.ai_agent_enabled BOOLEAN DEFAULT false
--                                  NOT NULL. The default is load-bearing: nobody has
--                                  the feature until it is explicitly turned on.
--
-- HOW "APPEND-ONLY" IS HELD WITHOUT A TRIGGER
--   Balance is derived at read time and never stored, so there is no trigger. The
--   append-only rule is held by privileges instead:
--     - authenticated may SELECT and INSERT its own rows (RLS, TO authenticated);
--     - there is NO delete policy and DELETE is revoked;
--     - UPDATE is revoked on the table and granted back on four columns only:
--       work_order_kind, work_order_id, invoice_kind, invoice_id (so a payment taken on
--       an open work order can be RE-POINTED to its invoice at convert - moved, never
--       copied, or the money would count twice) and receipt_sent_at (stamped once the
--       receipt email goes). amount, paid_at, method, reference, note and reverses_id
--       can never be changed by a signed-in user.
--   A reversal must be negative and may reverse a given payment only once.
--
-- Plain ASCII. The repo copy ends ROLLBACK; the applied copy ends COMMIT.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Fixes
-- ---------------------------------------------------------------------------
ALTER TABLE public.hd_expenses ADD COLUMN IF NOT EXISTS vendor TEXT;

ALTER TABLE public.hd_units ADD COLUMN IF NOT EXISTS vin TEXT;
ALTER TABLE public.hd_units ADD COLUMN IF NOT EXISTS next_service_due DATE;

COMMENT ON COLUMN public.hd_units.vin IS
  'Truck VIN. Separate from serial_number; existing serial_number values are never moved here.';

-- ---------------------------------------------------------------------------
-- 2. Payments
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount           DECIMAL(10,2) NOT NULL,
  paid_at          DATE NOT NULL DEFAULT CURRENT_DATE,
  method           TEXT,
  reference        TEXT,
  note             TEXT,
  receipt_sent_at  TIMESTAMPTZ,
  reverses_id      UUID REFERENCES public.payments(id),
  work_order_kind  TEXT,
  work_order_id    UUID,
  invoice_kind     TEXT,
  invoice_id       UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payments_amount_nonzero CHECK (amount <> 0),
  CONSTRAINT payments_reversal_negative CHECK (reverses_id IS NULL OR amount < 0),
  CONSTRAINT payments_wo_pair CHECK ((work_order_kind IS NULL) = (work_order_id IS NULL)),
  CONSTRAINT payments_inv_pair CHECK ((invoice_kind IS NULL) = (invoice_id IS NULL)),
  CONSTRAINT payments_exactly_one_target CHECK ((work_order_id IS NULL) <> (invoice_id IS NULL)),
  CONSTRAINT payments_wo_kind CHECK (work_order_kind IS NULL OR work_order_kind IN ('ld', 'hd')),
  CONSTRAINT payments_inv_kind CHECK (invoice_kind IS NULL OR invoice_kind IN ('ld', 'hd'))
);

CREATE INDEX IF NOT EXISTS payments_work_order_idx ON public.payments (work_order_kind, work_order_id)
  WHERE work_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_invoice_idx ON public.payments (invoice_kind, invoice_id)
  WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_user_idx ON public.payments (user_id, paid_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_reversal_each ON public.payments (reverses_id)
  WHERE reverses_id IS NOT NULL;

COMMENT ON TABLE public.payments IS
  'Money received against a work order or an invoice. Append-only: corrected by a reversing row (negative amount, reverses_id), never edited or deleted. Balance = document total - sum(amount), derived at read time, never stored. Recorded exactly as entered - no tax is computed on it.';

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owner reads payments"   ON public.payments;
DROP POLICY IF EXISTS "Owner writes payments"  ON public.payments;
DROP POLICY IF EXISTS "Owner repoints payments" ON public.payments;

CREATE POLICY "Owner reads payments"
  ON public.payments FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Owner writes payments"
  ON public.payments FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Owner repoints payments"
  ON public.payments FOR UPDATE TO authenticated
  USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

REVOKE ALL ON public.payments FROM anon, PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON public.payments FROM authenticated;
GRANT SELECT, INSERT ON public.payments TO authenticated;
GRANT UPDATE (work_order_kind, work_order_id, invoice_kind, invoice_id, receipt_sent_at)
  ON public.payments TO authenticated;
GRANT ALL ON public.payments TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Inventory lookup and per-part pricing
-- ---------------------------------------------------------------------------
ALTER TABLE public.hd_work_order_line_items
  ADD COLUMN IF NOT EXISTS part_id UUID REFERENCES public.parts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS hd_work_order_line_items_part_idx
  ON public.hd_work_order_line_items (part_id) WHERE part_id IS NOT NULL;

ALTER TABLE public.inventory ADD COLUMN IF NOT EXISTS markup_percent NUMERIC;
COMMENT ON COLUMN public.inventory.markup_percent IS
  'Per-part markup over cost. Used only when sell_price is not set. Null = use the shop default.';

-- ---------------------------------------------------------------------------
-- 4. Agent gate
-- ---------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS ai_agent_enabled BOOLEAN DEFAULT false NOT NULL;
COMMENT ON COLUMN public.profiles.ai_agent_enabled IS
  'Founder-set pilot flag for the AI agent. Default false: nobody has it until turned on. Read live on every request - it is the kill switch.';

-- ---------------------------------------------------------------------------
-- 5. Self-check. Any failure RAISEs, and the whole transaction rolls back.
-- ---------------------------------------------------------------------------
DO $$
DECLARE n int; r text;
BEGIN
  -- 1. Fixes
  SELECT count(*) INTO n FROM information_schema.columns
   WHERE table_schema = 'public'
     AND ((table_name = 'hd_expenses' AND column_name = 'vendor' AND data_type = 'text')
       OR (table_name = 'hd_units' AND column_name = 'vin' AND data_type = 'text')
       OR (table_name = 'hd_units' AND column_name = 'next_service_due' AND data_type = 'date'));
  IF n <> 3 THEN RAISE EXCEPTION '203: fixes columns missing (found % of 3)', n; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'hd_units' AND column_name = 'current_odometer') THEN
    RAISE EXCEPTION '203: hd_units.current_odometer (132) is missing';
  END IF;

  -- 2. Payments
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.payments'::regclass) THEN
    RAISE EXCEPTION '203: row level security is off on payments';
  END IF;
  SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'payments';
  IF n <> 3 THEN RAISE EXCEPTION '203: payments has % policies, expected 3', n; END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'payments'
              AND roles <> '{authenticated}') THEN
    RAISE EXCEPTION '203: a payments policy is not TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'payments'
              AND cmd = 'DELETE') THEN
    RAISE EXCEPTION '203: payments has a DELETE policy';
  END IF;
  IF has_table_privilege('anon', 'public.payments', 'SELECT')
     OR has_table_privilege('anon', 'public.payments', 'INSERT') THEN
    RAISE EXCEPTION '203: anon can read or write payments';
  END IF;
  IF has_table_privilege('authenticated', 'public.payments', 'DELETE') THEN
    RAISE EXCEPTION '203: authenticated can delete payments';
  END IF;
  FOREACH r IN ARRAY ARRAY['amount', 'paid_at', 'method', 'reference', 'note', 'reverses_id', 'user_id'] LOOP
    IF has_column_privilege('authenticated', 'public.payments', r, 'UPDATE') THEN
      RAISE EXCEPTION '203: authenticated can update payments.%', r;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['work_order_kind', 'work_order_id', 'invoice_kind', 'invoice_id', 'receipt_sent_at'] LOOP
    IF NOT has_column_privilege('authenticated', 'public.payments', r, 'UPDATE') THEN
      RAISE EXCEPTION '203: authenticated cannot update payments.% (needed for convert / receipt)', r;
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM pg_constraint WHERE conrelid = 'public.payments'::regclass
     AND conname IN ('payments_exactly_one_target', 'payments_wo_pair', 'payments_inv_pair',
                     'payments_reversal_negative', 'payments_amount_nonzero');
  IF n <> 5 THEN RAISE EXCEPTION '203: payments CHECKs missing (found % of 5)', n; END IF;
  SELECT count(*) INTO n FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'payments'
     AND indexname IN ('payments_work_order_idx', 'payments_invoice_idx');
  IF n <> 2 THEN RAISE EXCEPTION '203: payments pair indexes missing'; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.payments'::regclass AND NOT tgisinternal) THEN
    RAISE EXCEPTION '203: payments has a trigger; balance must be derived, never stored';
  END IF;

  -- 3. Inventory lookup
  SELECT c.confdeltype::text INTO r FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
   WHERE c.contype = 'f' AND c.conrelid = 'public.hd_work_order_line_items'::regclass
     AND a.attname = 'part_id' AND c.confrelid = 'public.parts'::regclass;
  IF r IS DISTINCT FROM 'n' THEN
    RAISE EXCEPTION '203: hd_work_order_line_items.part_id is not ON DELETE SET NULL (rule %)', r;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public'
                  AND indexname = 'hd_work_order_line_items_part_idx') THEN
    RAISE EXCEPTION '203: part_id index missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'inventory' AND column_name = 'markup_percent' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION '203: inventory.markup_percent missing or not nullable';
  END IF;

  -- 4. Agent gate
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'profiles' AND column_name = 'ai_agent_enabled'
                  AND is_nullable = 'NO' AND column_default = 'false') THEN
    RAISE EXCEPTION '203: profiles.ai_agent_enabled is not BOOLEAN DEFAULT false NOT NULL';
  END IF;
  SELECT count(*) INTO n FROM public.profiles WHERE ai_agent_enabled;
  IF n <> 0 THEN RAISE EXCEPTION '203: % profiles have ai_agent_enabled on; expected none', n; END IF;

  RAISE NOTICE '203: OK - fixes columns, payments (append-only), part_id SET NULL, markup_percent, ai_agent_enabled default false';
END $$;

ROLLBACK;
