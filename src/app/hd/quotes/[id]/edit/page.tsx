import Link from 'next/link'
import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { isQuoteEditable, quoteLockReason } from '@/lib/hd/quote-edit'
import QuoteForm from '../../QuoteForm'
import { loadSnapshots } from '@/lib/hd/diagnostic-snapshots'
import { savedQwFix } from '@/lib/hd/procedures'

export const metadata = { title: 'Edit Quote — NWI HD Suite' }

// Same split as /hd/invoices/[id]/edit: a server page that loads the row and hands it
// to the form. The form is the NEW-quote form, seeded - not a second one.
export default async function EditQuotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) redirect('/hd/signup')

  const { data: q } = await supabase
    .from('hd_quotes')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (!q) notFound()
  // A draft (lib/hd/quote-draft) is not a quote yet: it opens in its own form.
  if (q.is_autosave === true) redirect(`/hd/quotes/new?draft=${id}`)

  // Locked quotes say WHY, on the page a tech lands on from an old link.
  if (!isQuoteEditable(q.status)) {
    return (
      <div style={{ background: '#F4F5F7', minHeight: '100dvh', padding: '24px 20px' }}>
        <div style={{ maxWidth: 640, margin: '0 auto', background: '#FFFFFF', border: '1px solid #E5E7EB', borderRadius: 12, padding: 24 }}>
          <p className="font-condensed font-bold text-xl" style={{ color: '#1A1A1A' }}>
            {String(q.quote_number ?? 'Quote')} is locked
          </p>
          <p className="text-sm mt-2" style={{ color: 'var(--paper-muted)' }}>{quoteLockReason(q.status)}</p>
          <Link href={`/hd/quotes/${id}`} className="inline-block mt-4 text-sm font-semibold" style={{ color: '#2969B0' }}>
            ← Back to the quote
          </Link>
        </div>
      </div>
    )
  }

  // The quote's own saved QuickWrench results feed each line's "common fix" box.
  const snapshots = await loadSnapshots(supabase, { quoteId: id })
  return <QuoteForm initial={q as Record<string, unknown>} savedQwFix={savedQwFix(snapshots)} />
}
