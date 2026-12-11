'use client'

// THE SAFETY BANNER on an HD work order: the hazard blocks of every QuickWrench result
// saved on it (migration 196) - LIVE ELECTRICAL HAZARD, UNIT MUST BE OFF, the generic
// warning - at the top of the screen a tech reads in the field.
//
// The blocks are read by safetyBannerBlocks -> safetyBlocksFor (lib/hd/qw-analysis), the call the QuickWrench
// page makes for the same answer, so the field sees exactly the warning the tech saw
// when the diagnosis was run.
//
// SHOP ONLY, AND NOTHING ELSE (Brock, Dec 2026, option b):
//   * print:hidden - never on a printed work order;
//   * read straight from the saved snapshot at render - never copied into a line
//     comment, the job write-up, the work order's comments or any other field;
//   * never on an invoice: nothing here writes, and the invoice's own snapshot view
//     (DiagnosticReference) lists results without rendering this banner.

import type { DiagnosticSnapshot } from '@/lib/hd/diagnostic-snapshots'
import { safetyBannerBlocks } from '@/lib/hd/qw-analysis'

export default function WorkOrderSafetyBanner({
  snapshots, jobLabels = {},
}: {
  snapshots: DiagnosticSnapshot[]
  jobLabels?: Record<number, string>
}) {
  const blocks = safetyBannerBlocks(snapshots, jobLabels)
  if (blocks.length === 0) return null
  return (
    <section className="print:hidden space-y-3 mb-5" data-testid="wo-safety-banner" aria-label="Safety warnings from QuickWrench">
      {blocks.map((b, i) => (
        <div key={i} className="rounded-xl px-4 py-3" data-testid="wo-safety-block"
          style={{ background: `${b.color}1F`, border: `2px solid ${b.color}`, borderLeftWidth: 6 }}>
          <p className="font-condensed font-bold tracking-wide text-sm" style={{ color: b.color }}>{b.label}</p>
          <p className="text-sm mt-1 whitespace-pre-wrap" style={{ color: 'var(--hd-text)' }}>{b.text}</p>
          <p className="text-[11px] mt-2" style={{ color: 'var(--hd-text-faint)' }}>
            From the saved QuickWrench result{b.sources.length > 1 ? 's' : ''}: {b.sources.join(', ')}. Shop only - not printed, never on the invoice.
          </p>
        </div>
      ))}
    </section>
  )
}
