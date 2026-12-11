// SAVE WHAT IS ON SCREEN BEFORE ACTING ON WHAT IS STORED.
//
// Dec 11, 2026, WO-2026-0003: the parts the customer declined were deleted on the LD
// work order screen, the work done was typed in, and then Mark In Progress, Mark
// Complete and Create Invoice were pressed - with no Save in between. Each of those
// acts on the STORED row, and the screen kept showing the edits, so the invoice was
// built from lines that had been deleted on screen but never in the database.
//
// The rule: an action that moves a document forward runs only after the screen has
// been stored, and not at all if storing it failed. Pure, so the smoke suite can hold
// the ordering without a browser (no browser drives that suite).

/**
 * Runs `persist`, then `act` only if `persist` reported success. Returns what `act`
 * returned, or null when it never ran. `act` is never started before `persist`
 * settles, so the action always reads what was just stored.
 */
export async function saveThen<T>(
  persist: () => Promise<boolean>,
  act: () => Promise<T>,
): Promise<T | null> {
  if (!await persist()) return null
  return act()
}
