import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { checkHDStarterAccess } from '@/lib/hd-access'
import PasteImport from './PasteImport'

export const metadata = { title: 'Paste to Import — NWI HD Suite' }

export default async function PasteImportPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')
  if (!(await checkHDStarterAccess(user.id))) redirect('/hd/upgrade')
  return (
    <main className="flex-1 min-h-screen p-4 sm:p-6" style={{ background: 'var(--hd-bg)' }}>
      <PasteImport />
    </main>
  )
}
