// The job write-ups (migration 197) as a printed invoice shows them: one block per job,
// under the line items. Renders nothing for no blocks. The caller decides whether the
// customer may see them (lib/hd/procedures customerInvoiceProcedures) - this only prints.

import { parseProcedureBlocks } from '@/lib/hd/procedures'

export default function WorkPerformedPrint({ blocks, text = '#1A1A1A', muted = 'var(--paper-muted)', border = '#E5E7EB' }: {
  blocks: unknown
  text?: string
  muted?: string
  border?: string
}) {
  const list = parseProcedureBlocks(blocks)
  if (!list.length) return null
  return (
    <div className="mb-6" data-testid="work-performed-print">
      <h3 className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: muted }}>Work Performed</h3>
      <div style={{ border: `1px solid ${border}`, borderRadius: 8 }}>
        {list.map((b, i) => (
          <div key={`${b.job ?? 'q'}-${i}`} className="px-4 py-3" style={{ borderTop: i ? `1px solid ${border}` : 'none' }}>
            {b.label && <p className="text-sm font-semibold mb-1" style={{ color: text }}>{b.label}</p>}
            <p className="text-sm whitespace-pre-line" style={{ color: text }}>{b.text}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

/** A line's comment / procedure, printed under the line. Nothing for none. */
export function LineProcedurePrint({ detail, color = 'var(--paper-muted)' }: { detail: unknown; color?: string }) {
  if (typeof detail !== 'string' || !detail.trim()) return null
  return <p className="text-xs mt-1 whitespace-pre-line" data-testid="line-procedure-print" style={{ color }}>{detail.trim()}</p>
}
