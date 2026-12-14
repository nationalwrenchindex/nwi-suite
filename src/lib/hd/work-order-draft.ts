// DRAFT HD work orders (Brief F, C2). No migration: a draft is an hd_work_orders row with
// status 'draft' and NO work_order_number. 1,740 imported rows already have no number, so
// every reader already copes with one; the number is allocated only when the draft moves
// forward (POST /api/hd/work-orders with draft_id), through the same allocator and the
// same row builder as any new work order.
//
// WHEN ONE IS SAVED: once a customer is typed on the New Work Order form. Before that
// nothing is written.
//
// WHAT A DRAFT IS NOT: on the schedule, in the work order list's numbered rows, on the
// fleet portal, in rollups or in learning. Every list reader excludes status 'draft'.
// A draft never creates a fleet account or a unit in Intel Hub - only the final save
// does (lib/hd/document-links). Picked ids are checked against the shop's own rows.
//
// CLUTTER RULE (reported to Brock before building): drafts show in their own DRAFTS group
// above the list. A draft holding nothing but a customer (and the form's own defaults)
// that is over DRAFT_STALE_DAYS old is HIDDEN from that group - never deleted. Any draft
// with real content stays until it is saved or discarded. hd_work_orders has no
// updated_at, so "old" is measured from created_at.
//
// Pure: no React, no database.

export const DRAFT_STATUS = 'draft'
export const DRAFT_STALE_DAYS = 14

/** What the New Work Order form holds, as strings - what a draft restores. */
export interface DraftForm {
  customer_name: string
  fleet_account_id: string
  unit_id: string
  service_type: string
  job_description: string
  scheduled_date: string
  scheduled_time: string
  estimated_duration_hours: string
  notes: string
  address_line1: string
  address_line2: string
  city: string
  state: string
  zip: string
}

const s = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v))
const t = (v: unknown): string | null => {
  const x = s(v).trim()
  return x ? x : null
}

/** A draft row's columns from the form body. Only the fields a draft holds. */
export function draftColumns(body: Record<string, unknown>): Record<string, unknown> {
  const date = t(body.scheduled_date)
  const time = t(body.scheduled_time) ?? '09:00'
  const hoursRaw = t(body.estimated_duration_hours)
  const hours = hoursRaw != null && Number.isFinite(Number(hoursRaw)) ? Number(hoursRaw) : null
  return {
    customer_name:            t(body.customer_name),
    fleet_account_id:         t(body.fleet_account_id),
    unit_id:                  t(body.unit_id),
    unit_manufacturer:        t(body.unit_manufacturer),
    unit_model:               t(body.unit_model),
    unit_serial:              t(body.unit_serial),
    service_type:             t(body.service_type),
    service_requests:         t(body.job_description),
    comments:                 t(body.notes),
    scheduled_at:             date ? `${date}T${time}:00` : null,
    estimated_duration_hours: hours,
    address_line1:            t(body.address_line1),
    address_line2:            t(body.address_line2),
    city:                     t(body.city),
    state:                    t(body.state),
    zip:                      t(body.zip),
  }
}

/** The form's fields back from a draft row: what the tech typed, restored. */
export function draftForm(row: Record<string, unknown>): DraftForm {
  const at = s(row.scheduled_at)
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(at)
  return {
    customer_name:            s(row.customer_name),
    fleet_account_id:         s(row.fleet_account_id),
    unit_id:                  s(row.unit_id),
    service_type:             s(row.service_type),
    job_description:          s(row.service_requests),
    scheduled_date:           m ? m[1] : '',
    scheduled_time:           m ? m[2] : '',
    estimated_duration_hours: row.estimated_duration_hours == null ? '' : String(row.estimated_duration_hours),
    notes:                    s(row.comments),
    address_line1:            s(row.address_line1),
    address_line2:            s(row.address_line2),
    city:                     s(row.city),
    state:                    s(row.state),
    zip:                      s(row.zip),
  }
}

/**
 * True when a draft holds nothing but its customer: no unit, no job description, no
 * notes, no address. The job type, date, time and hours are the form's own defaults and
 * do not count as something the tech entered.
 */
export function isEmptyDraft(row: Record<string, unknown>): boolean {
  return ['unit_id', 'service_requests', 'comments', 'address_line1', 'address_line2', 'city', 'state', 'zip']
    .every(k => t(row[k]) == null)
}

/** The drafts the DRAFTS group shows: all of them, except empty ones past the stale age. */
export function visibleDrafts<R extends Record<string, unknown>>(rows: R[], now = Date.now()): R[] {
  const cutoff = now - DRAFT_STALE_DAYS * 24 * 60 * 60 * 1000
  return rows.filter(r => {
    if (!isEmptyDraft(r)) return true
    const at = new Date(s(r.created_at)).getTime()
    return !Number.isFinite(at) || at >= cutoff
  })
}
