// The new-quote screen. The form itself is shared with /hd/quotes/[id]/edit - one
// form for both, so a saved draft or sent quote edits in exactly the screen that made it.
//
// ?draft=<id> RESTORES A DRAFT (lib/hd/quote-draft): the form opens with what was
// entered. A link to a draft that is gone - saved as a quote or discarded - says so and
// opens an empty form.
import { createClient } from '@/lib/supabase/server'
import QuoteForm from '../QuoteForm'

export const dynamic = 'force-dynamic'

export default async function NewQuotePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  const draftId = typeof params.draft === 'string' ? params.draft : ''
  if (!draftId) return <QuoteForm />
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: draft } = user
    ? await supabase.from('hd_quotes').select('*').eq('id', draftId).eq('user_id', user.id).eq('is_autosave', true).maybeSingle()
    : { data: null }
  if (!draft) return <QuoteForm draftMissing />
  return <QuoteForm key={draftId} initial={draft as Record<string, unknown>} draft />
}
