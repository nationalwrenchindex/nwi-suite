'use client'

// Mounted once in the root layout: every number box, in HD and LD, selects its
// contents when it takes focus, so typing replaces a 0 instead of appending to it.
// Selection only - it never reads or writes a value (lib/select-on-focus).

import { useEffect } from 'react'
import { attachSelectOnFocus } from '@/lib/select-on-focus'

export default function SelectNumberOnFocus() {
  useEffect(() => attachSelectOnFocus(document), [])
  return null
}
