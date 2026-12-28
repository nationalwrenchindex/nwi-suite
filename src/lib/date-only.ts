// A bare DATE column (expense_date, due dates) is a calendar day, not an instant.
// new Date('2026-12-05') is UTC midnight, which prints as Dec 4 anywhere in the US.
// Built from its parts in local time, it prints the day that was stored. Anything that
// is not YYYY-MM-DD is treated as a timestamp, exactly as before.
export function formatDateOnly(s: string, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' }): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(s)
  return d.toLocaleDateString('en-US', opts)
}

/** Today as the local calendar date. toISOString() is UTC - after ~7pm in the US, tomorrow. */
export function localTodayISO(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}
