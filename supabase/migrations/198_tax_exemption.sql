-- 198: tax exemption on the customer and on each document, with the certificate.
--
-- WHY. Tax was document-level only: the shop's settings (profiles.tax_parts,
-- tax_labor and their rates, migration 140) priced every new document, and each
-- document recorded what it taxed in tax_breakdown. Nothing hung off the customer, so
-- a tax-exempt fleet had its tax zeroed by hand on every quote, work order and invoice,
-- with no record anywhere of WHY it was not taxed. In an audit the certificate is what
-- matters, not a yes/no.
--
-- WHAT THIS ADDS.
--   * The CUSTOMER default, on both products' customer tables (LD customers, HD
--     hd_fleet_accounts):
--       tax_exempt_parts        boolean, default false
--       tax_exempt_labor        boolean, default false
--       tax_exempt_certificate  text - the exemption certificate number
--     PARTS AND LABOR ARE SEPARATE on purpose: which of them is taxable varies by state
--     and by job type, so an exemption says which bucket it covers. A customer exempt
--     on anything MUST carry a certificate number (CHECK below).
--   * The DOCUMENT override, on quotes, work_orders, invoices, hd_quotes,
--     hd_work_orders and hd_invoices:
--       tax_exemption  jsonb, null = not exempt. When set:
--         {"parts": bool, "labor": bool, "certificate": "text", "from": "customer"|"document"}
--     A document starts from its customer's default and can be changed on that one
--     document without touching the account. The certificate is copied onto the
--     document, so the record of why one invoice was not taxed survives the customer's
--     certificate later changing or lapsing. The tax itself is still recorded per
--     bucket in tax_breakdown, exactly as before - this records the reason.
--
-- Additive only: nullable / defaulted columns and CHECK constraints. Every existing row
-- reads as "not exempt", which is what every existing row is. No backfill. No view,
-- policy or grant is touched; the columns sit under each table's existing RLS.
--
-- Code deploys independently: every write path tolerates these columns being absent.
-- Preview and production share one database. Applying this applies it to both.
-- Plain ASCII. The committed file ends in ROLLBACK: run the COMMIT copy to apply.

BEGIN;

-- ---- the customer default -------------------------------------------------------

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS tax_exempt_parts       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_exempt_labor       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_exempt_certificate TEXT;

ALTER TABLE public.hd_fleet_accounts
  ADD COLUMN IF NOT EXISTS tax_exempt_parts       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_exempt_labor       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_exempt_certificate TEXT;

ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_tax_exempt_needs_certificate;
ALTER TABLE public.customers ADD CONSTRAINT customers_tax_exempt_needs_certificate
  CHECK (NOT (tax_exempt_parts OR tax_exempt_labor)
         OR length(btrim(coalesce(tax_exempt_certificate, ''))) > 0);

ALTER TABLE public.hd_fleet_accounts DROP CONSTRAINT IF EXISTS hd_fleet_accounts_tax_exempt_needs_certificate;
ALTER TABLE public.hd_fleet_accounts ADD CONSTRAINT hd_fleet_accounts_tax_exempt_needs_certificate
  CHECK (NOT (tax_exempt_parts OR tax_exempt_labor)
         OR length(btrim(coalesce(tax_exempt_certificate, ''))) > 0);

-- ---- the document override ------------------------------------------------------

ALTER TABLE public.quotes         ADD COLUMN IF NOT EXISTS tax_exemption JSONB;
ALTER TABLE public.work_orders    ADD COLUMN IF NOT EXISTS tax_exemption JSONB;
ALTER TABLE public.invoices       ADD COLUMN IF NOT EXISTS tax_exemption JSONB;
ALTER TABLE public.hd_quotes      ADD COLUMN IF NOT EXISTS tax_exemption JSONB;
ALTER TABLE public.hd_work_orders ADD COLUMN IF NOT EXISTS tax_exemption JSONB;
ALTER TABLE public.hd_invoices    ADD COLUMN IF NOT EXISTS tax_exemption JSONB;

-- When present: an object, exempt on at least one bucket, with a certificate.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['quotes','work_orders','invoices','hd_quotes','hd_work_orders','hd_invoices'] LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', t, t || '_tax_exemption_shape');
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (tax_exemption IS NULL OR ('
      || 'jsonb_typeof(tax_exemption) = ''object'''
      || ' AND (coalesce((tax_exemption->>''parts'')::boolean, false) OR coalesce((tax_exemption->>''labor'')::boolean, false))'
      || ' AND length(btrim(coalesce(tax_exemption->>''certificate'', ''''))) > 0))',
      t, t || '_tax_exemption_shape');
  END LOOP;
END $$;

-- ---- self-check: refuse to apply unless every piece is there and holds -----------

DO $$
DECLARE
  t        TEXT;
  missing  INT;
  refused  BOOLEAN;
  c_id     UUID;
  f_id     UUID;
  d_id     UUID;
BEGIN
  SELECT count(*) INTO missing FROM (
    VALUES ('customers','tax_exempt_parts'), ('customers','tax_exempt_labor'), ('customers','tax_exempt_certificate'),
           ('hd_fleet_accounts','tax_exempt_parts'), ('hd_fleet_accounts','tax_exempt_labor'), ('hd_fleet_accounts','tax_exempt_certificate'),
           ('quotes','tax_exemption'), ('work_orders','tax_exemption'), ('invoices','tax_exemption'),
           ('hd_quotes','tax_exemption'), ('hd_work_orders','tax_exemption'), ('hd_invoices','tax_exemption')
  ) AS want(tbl, col)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = want.tbl AND column_name = want.col);
  IF missing <> 0 THEN
    RAISE EXCEPTION '198: % column(s) missing - nothing applied', missing;
  END IF;

  -- No existing row may read as exempt: the defaults must have landed as "not exempt".
  IF EXISTS (SELECT 1 FROM public.customers WHERE tax_exempt_parts OR tax_exempt_labor) THEN
    RAISE EXCEPTION '198: an existing customer reads as exempt - nothing applied';
  END IF;
  IF EXISTS (SELECT 1 FROM public.hd_fleet_accounts WHERE tax_exempt_parts OR tax_exempt_labor) THEN
    RAISE EXCEPTION '198: an existing fleet account reads as exempt - nothing applied';
  END IF;

  -- An exempt customer with no certificate is refused (the update raises, so it changes
  -- nothing; run only where a row exists to try it on).
  SELECT id INTO c_id FROM public.customers LIMIT 1;
  IF c_id IS NOT NULL THEN
    refused := false;
    BEGIN
      UPDATE public.customers SET tax_exempt_parts = true, tax_exempt_certificate = '  ' WHERE id = c_id;
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION '198: a customer was made exempt with no certificate - nothing applied'; END IF;
  END IF;
  SELECT id INTO f_id FROM public.hd_fleet_accounts LIMIT 1;
  IF f_id IS NOT NULL THEN
    refused := false;
    BEGIN
      UPDATE public.hd_fleet_accounts SET tax_exempt_labor = true, tax_exempt_certificate = NULL WHERE id = f_id;
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION '198: a fleet account was made exempt with no certificate - nothing applied'; END IF;
  END IF;

  -- Each document table refuses an exemption with no certificate, and one exempt on
  -- nothing. Tried on one existing row per table; each UPDATE must raise.
  FOREACH t IN ARRAY ARRAY['quotes','work_orders','invoices','hd_quotes','hd_work_orders','hd_invoices'] LOOP
    d_id := NULL;
    EXECUTE format('SELECT id FROM public.%I LIMIT 1', t) INTO d_id;
    IF d_id IS NOT NULL THEN
      refused := false;
      BEGIN
        EXECUTE format('UPDATE public.%I SET tax_exemption = %L::jsonb WHERE id = %L',
                       t, '{"parts": true, "labor": false, "certificate": ""}', d_id);
      EXCEPTION WHEN check_violation THEN refused := true;
      END;
      IF NOT refused THEN RAISE EXCEPTION '198: %.tax_exemption took an exemption with no certificate - nothing applied', t; END IF;

      refused := false;
      BEGIN
        EXECUTE format('UPDATE public.%I SET tax_exemption = %L::jsonb WHERE id = %L',
                       t, '{"parts": false, "labor": false, "certificate": "X-1"}', d_id);
      EXCEPTION WHEN check_violation THEN refused := true;
      END;
      IF NOT refused THEN RAISE EXCEPTION '198: %.tax_exemption took an exemption covering nothing - nothing applied', t; END IF;
    END IF;

    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE tax_exemption IS NOT NULL)', t) INTO refused;
    IF refused THEN RAISE EXCEPTION '198: %.tax_exemption is set on an existing row - nothing applied', t; END IF;
  END LOOP;

  -- Still no grant to anon on the two customer tables beyond what they had: this
  -- migration grants nothing, so this only reports.
  RAISE NOTICE '198: anon SELECT on customers = %, hd_fleet_accounts = % (unchanged by 198)',
    has_table_privilege('anon', 'public.customers', 'SELECT'),
    has_table_privilege('anon', 'public.hd_fleet_accounts', 'SELECT');
END $$;

-- What the editor shows last. Expect: columns = 12, exempt_customers = 0,
-- exempt_fleets = 0, exempt_documents = 0.
SELECT
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public'
      AND ((table_name IN ('customers','hd_fleet_accounts')
            AND column_name IN ('tax_exempt_parts','tax_exempt_labor','tax_exempt_certificate'))
        OR (table_name IN ('quotes','work_orders','invoices','hd_quotes','hd_work_orders','hd_invoices')
            AND column_name = 'tax_exemption')))                                         AS columns,
  (SELECT count(*) FROM public.customers WHERE tax_exempt_parts OR tax_exempt_labor)        AS exempt_customers,
  (SELECT count(*) FROM public.hd_fleet_accounts WHERE tax_exempt_parts OR tax_exempt_labor) AS exempt_fleets,
  (SELECT (SELECT count(*) FROM public.quotes WHERE tax_exemption IS NOT NULL)
        + (SELECT count(*) FROM public.work_orders WHERE tax_exemption IS NOT NULL)
        + (SELECT count(*) FROM public.invoices WHERE tax_exemption IS NOT NULL)
        + (SELECT count(*) FROM public.hd_quotes WHERE tax_exemption IS NOT NULL)
        + (SELECT count(*) FROM public.hd_work_orders WHERE tax_exemption IS NOT NULL)
        + (SELECT count(*) FROM public.hd_invoices WHERE tax_exemption IS NOT NULL)) AS exempt_documents;

ROLLBACK;
