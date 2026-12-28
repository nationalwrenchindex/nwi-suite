// The Payments section under an invoice's total, as the CUSTOMER and the printed copy
// see it (migration 203). Server-renderable - no hooks.
//
//   TOTAL                 $1,270.57      <- the caller prints this, at full price
//   Payments received       -$145.00
//     Dec 22  Cash          -$145.00
//   BALANCE DUE           $1,125.57
//
// Render it ONLY with a non-null summary. paymentsSummary() is null when there are no
// payment rows, and the caller then prints its total exactly as before - no empty
// section, no Balance Due line repeating the total. That is the safety property.

import type { PaymentsSummary } from '@/lib/payments'

const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export default function InvoicePaymentsBlock({ summary, ink = '#1A1A1A', muted = '#6B7280', rule = '#F3F4F6' }: {
  summary: PaymentsSummary
  ink?: string
  muted?: string
  rule?: string
}) {
  const shown = summary.lines.filter(l => !l.reversed && !l.isReversal)
  return (
    <div data-testid="invoice-payments" className="mt-1">
      <div className="flex justify-between py-2 text-sm" style={{ color: ink, borderBottom: `1px solid ${rule}` }}>
        <span>Payments received</span>
        <span data-testid="invoice-payments-received">{summary.received > 0 ? `-${usd(summary.received)}` : usd(0)}</span>
      </div>
      {shown.map(l => (
        <div key={l.id} data-testid="invoice-payment-line" className="flex justify-between py-1 pl-3 text-xs" style={{ color: muted }}>
          <span>{`${l.paid_at}${l.method ? ` · ${l.method}` : ''}${l.reference ? ` · ${l.reference}` : ''}`}</span>
          <span>{`-${usd(Number(l.amount))}`}</span>
        </div>
      ))}
      <div className="flex justify-between items-center py-3" style={{ borderTop: `2px solid ${ink}`, marginTop: 4 }}>
        <span className="font-bold text-base" style={{ color: ink }}>BALANCE DUE</span>
        <span data-testid="invoice-balance-due" className="font-bold text-2xl" style={{ color: ink }}>{usd(summary.balance)}</span>
      </div>
    </div>
  )
}

/** The small green mark beside the diagnostic fee line it paid for. */
export function PaidMark() {
  return <span data-testid="fee-paid-mark" className="ml-2 text-xs font-semibold" style={{ color: '#16a34a' }}>&#10003; Paid</span>
}
