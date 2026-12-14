import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { checkHDStarterAccess } from '@/lib/hd-access'
import ImportWizard from './ImportWizard'
import Link from 'next/link'

export const metadata = { title: 'Import Data — NWI HD Suite' }

export default async function ImportPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasAccess = await checkHDStarterAccess(user.id)
  if (!hasAccess) redirect('/hd/upgrade')

  return (
    <main className="flex-1 min-h-screen" style={{ background: 'var(--hd-bg)' }}>
      {/* Paste to import (lib/hd/paste-import): customers or units, no file needed. */}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 pt-4">
        <Link href="/hd/import/paste" data-testid="paste-import-link"
          className="inline-block px-4 py-2 rounded-lg text-sm font-semibold"
          style={{ background: 'var(--hd-inner)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>
          Paste customers or units from a spreadsheet →
        </Link>
      </div>
      <ImportWizard />
    </main>
  )
}
