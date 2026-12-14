'use client'

// "Start from this appointment: Quote / Work order / Invoice" (lib/booking-carry).
// Each opens the ordinary new-document form filled from the appointment: customer,
// contact details, vehicle, the service and the customer's own description.
//
// Shown on BOTH scheduler job cards - the Calendar tab's (the tab the scheduler opens
// on) and My Jobs' - and on the card itself, not behind its expand: it was first put
// only inside My Jobs' expanded detail, where nobody testing it found it.
//
// Needs a linked customer (a document is always for a customer); a cancelled job
// offers nothing. Detailers' quotes keep the catalog-priced Generate Quote instead.

const LINK = 'text-xs rounded-lg px-3 py-1.5 font-medium border border-orange/40 text-orange bg-orange/10 hover:bg-orange/20'

export default function BookingToDocument({ job, businessType, workOrdersEnabled }: {
  job: { id: string; status: string; customer_id?: string | null; customer?: { id?: string } | null }
  businessType?: string
  workOrdersEnabled?: boolean
}) {
  const customerId = job.customer_id ?? job.customer?.id ?? null
  if (!customerId || job.status === 'cancelled') return null
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-dark-border pt-3" data-testid="booking-to-document">
      <span className="text-white/40 text-xs">Start from this appointment:</span>
      {businessType !== 'detailer' && (
        <a href={`/financials?tab=quotes&fromJob=${job.id}`} data-testid="booking-to-quote" className={LINK}>Quote</a>
      )}
      {workOrdersEnabled && (
        <a href={`/work-orders/new?fromJob=${job.id}`} data-testid="booking-to-work-order" className={LINK}>Work order</a>
      )}
      <a href={`/financials?tab=invoices&fromJob=${job.id}`} data-testid="booking-to-invoice" className={LINK}>Invoice</a>
    </div>
  )
}
