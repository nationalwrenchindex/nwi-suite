'use client'

import { useState, useEffect, useCallback } from 'react'
import Link from 'next/link'
import { matchUnitBySerialAndModel, UNIT_SERIAL_MISMATCH_NOTICE } from '@/lib/hd/unit-match'
import { readHandoffCustomer } from '@/lib/hd/qw-handoff'
import { shopHdLaborRate } from '@/lib/hd/use-fee-settings'
import { textTone, tint, ON_FILL } from '@/lib/hd/text-tone'
import { applyAccountPick, applyTypedName, sortAccounts, unitsForAccount, type PickAccount } from '@/lib/hd/booking-picker'

const HD_ORANGE = '#E85D24'
const HD_BLUE   = '#1A6BAF'

const JOB_TYPES = [
  'Diagnostic', 'Preventive Maintenance', 'Tire Service', 'Refrigeration Service',
  'Electrical Repair', 'Mechanical Repair', 'Road Call', 'Other',
]

type WOStatus = 'open' | 'on_the_way' | 'in_progress' | 'completed' | 'invoiced' | 'cancelled'

interface CalendarWO {
  id:                string
  work_order_number: string | null
  status:            WOStatus
  service_type:      string | null
  total_amount:      number | null
  scheduled_at:      string | null
  customer_name:     string | null
  customer_phone:    string | null
  unit_manufacturer: string | null
  unit_model:        string | null
  unit:              { unit_number: string; manufacturer: string; model: string } | null
  fleet_account:     { fleet_name: string } | null
}

// One of the shop's units, for the booking form's picker.
interface PickUnit {
  id: string
  fleet_account_id: string | null
  unit_number: string | null
  manufacturer: string | null
  model: string | null
  serial_number: string | null
  fleet_account: { fleet_name: string } | null
}

const BLANK_BOOKING = {
  customer_name: '', customer_phone: '',
  // THE UNIT LINK. This form sent only free text, so every job booked from the
  // calendar landed with unit_id NULL and could never appear in a per-unit history.
  // Set by the picker, or by a typed serial whose unit's model agrees (exactly one unit).
  unit_id: '', fleet_account_id: '', unit_number: '',
  unit_manufacturer: '', unit_model: '', unit_serial: '',
  service_type: 'Diagnostic', job_description: '',
  scheduled_time: '09:00', estimated_duration_hours: '1', notes: '',
}

const STATUS_COLOR: Record<WOStatus, string> = {
  open:        HD_BLUE,
  on_the_way:  HD_BLUE,
  in_progress: HD_ORANGE,
  completed:   '#22C55E',
  invoiced:    '#22C55E',
  cancelled:   '#6B7280',
}

const STATUS_LABEL: Record<WOStatus, string> = {
  open:        'Scheduled',
  on_the_way:  'On My Way',
  in_progress: 'In Progress',
  completed:   'Completed',
  invoiced:    'Invoiced',
  cancelled:   'Cancelled',
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function pad2(n: number) { return String(n).padStart(2, '0') }
function todayStr() {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
function monthKey(year: number, month: number) { return `${year}-${pad2(month + 1)}` }
function monthLabel(year: number, month: number) {
  return new Date(year, month, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }).toUpperCase()
}
function buildGrid(year: number, month: number): string[][] {
  const firstDay    = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const grid: string[][] = []
  let week: string[] = []
  for (let i = 0; i < firstDay; i++) week.push('')
  for (let d = 1; d <= daysInMonth; d++) {
    week.push(`${year}-${pad2(month + 1)}-${pad2(d)}`)
    if (week.length === 7) { grid.push(week); week = [] }
  }
  if (week.length > 0) {
    while (week.length < 7) week.push('')
    grid.push(week)
  }
  return grid
}

export default function HDCalendarClient() {
  const [mounted,    setMounted]    = useState(false)
  const [viewYear,   setViewYear]   = useState(0)
  const [viewMonth,  setViewMonth]  = useState(0)
  const [calendar,   setCalendar]   = useState<Record<string, CalendarWO[]>>({})
  const [selected,   setSelected]   = useState('')
  const [todayS,     setTodayS]     = useState('')
  const [loading,    setLoading]    = useState(true)

  // Booking modal
  const [booking,       setBooking]       = useState(false)
  const [bookingForm,   setBookingForm]   = useState(BLANK_BOOKING)
  const [bookingDate,   setBookingDate]   = useState('')
  const [bookingSaving, setBookingSaving] = useState(false)
  const [bookingError,  setBookingError]  = useState('')
  // The serial + model the "serial found a unit, model disagrees" notice was shown for. A
  // second press with the same serial and model books the job with NO unit, deliberately.
  const [unitNoticeKey, setUnitNoticeKey] = useState<string | null>(null)
  // A QuickWrench "Create Work Order" push carries its labor estimate. Those lines go
  // onto the work order once it is booked, so they are not retyped on the job.
  // The QuickWrench hand-off's lines, added to the work order once it is booked: labor, and
  // (Dec 30, 2026) the answer's parts (lib/hd/handoff-parts) - quantity and reason carried,
  // cost and price left for the tech to fill.
  type HandoffPart = { description: string; part_number: string; quantity: number }
  const [handoffLabor, setHandoffLabor] = useState<{ lines: Array<{ description: string; hours: number }>; parts: HandoffPart[]; rate: number | null } | null>(null)
  const [handoffNote,  setHandoffNote]  = useState('')
  // The readings QuickWrench took (hours on a reefer, odometer on a truck), recorded on
  // the work order when it is booked - the same as the quote push carries them.
  const [handoffReadings, setHandoffReadings] = useState<{ unit_hours?: string; vehicle_odometer?: string }>({})

  // The shop's units, loaded when the booking form opens. Paged, because the list API
  // pages; a shop has tens of units, so this is one or two requests.
  const [units, setUnits] = useState<PickUnit[]>([])
  // The shop's customers (fleet accounts), for the customer picker - paged the same way.
  const [accounts, setAccounts] = useState<PickAccount[]>([])
  // Picking a customer narrows the unit list to theirs; this shows every unit again.
  const [showAllUnits, setShowAllUnits] = useState(false)
  async function loadAccounts() {
    try {
      const all: PickAccount[] = []
      for (let offset = 0; offset < 5000; offset += 200) {
        const res = await fetch(`/api/hd/fleet-accounts?limit=200&offset=${offset}`)
        if (!res.ok) break
        const json = await res.json() as { fleet_accounts?: PickAccount[]; count?: number }
        all.push(...(json.fleet_accounts ?? []).map(a => ({ id: a.id, fleet_name: a.fleet_name })))
        if (!json.fleet_accounts?.length || all.length >= (json.count ?? 0)) break
      }
      setAccounts(sortAccounts(all))
    } catch { /* the picker is a convenience; a typed name still books the job */ }
  }
  function pickAccount(id: string) {
    setBookingForm(f => applyAccountPick(f, accounts.find(a => a.id === id) ?? null, units))
    setShowAllUnits(false)
  }
  async function loadUnits() {
    try {
      const all: PickUnit[] = []
      for (let offset = 0; offset < 2000; offset += 200) {
        const res = await fetch(`/api/hd/fleet-units?limit=200&offset=${offset}`)
        if (!res.ok) break
        const json = await res.json() as { units?: PickUnit[]; count?: number }
        all.push(...(json.units ?? []))
        if (!json.units?.length || all.length >= (json.count ?? 0)) break
      }
      setUnits(all)
    } catch { /* the picker is a convenience; typed fields still book the job */ }
  }

  function pickUnit(id: string) {
    const u = units.find(x => x.id === id)
    setBookingForm(f => u ? {
      ...f,
      unit_id:           u.id,
      // Picking a unit selects its customer (lib/hd/booking-picker). A unit on no
      // account keeps the customer already picked.
      fleet_account_id:  u.fleet_account_id ?? f.fleet_account_id,
      unit_number:       u.unit_number ?? '',
      unit_manufacturer: u.manufacturer ?? '',
      unit_model:        u.model ?? '',
      unit_serial:       u.serial_number ?? '',
      customer_name:     f.customer_name || u.fleet_account?.fleet_name || '',
    } : { ...f, unit_id: '' })
  }

  function openBooking(date: string) {
    setUnitNoticeKey(null)
    setBookingForm(BLANK_BOOKING)
    // A new booking starts with no hand-off; the QuickWrench consumer sets it after this.
    setHandoffLabor(null)
    setHandoffReadings({})
    void loadUnits()
    void loadAccounts()
    setShowAllUnits(false)
    setBookingDate(date || todayStr())
    setBookingError('')
    setBooking(true)
  }

  // The hand-off's labor lines, at the rate QuickWrench priced them at, else the shop's
  // HD rate. No rate anywhere: the lines land unpriced for the tech to rate on the job,
  // never at a made-up number. A failure is said, never swallowed - the job is booked
  // either way, and the lines can be added on it.
  async function addHandoffLabor(workOrderId: string, h: { lines: Array<{ description: string; hours: number }>; parts: HandoffPart[]; rate: number | null }) {
    const rate = h.rate ?? await shopHdLaborRate()
    // A work order line's unit_cost is the COST and unit_price the SELL (CLAUDE.md). A
    // hand-off part has neither yet: cost unknown (null, not a claimed $0), price 0, so the
    // line totals $0 until the tech prices it on the work order.
    const n = (k: number, word: string) => `${k} ${word} line${k === 1 ? '' : 's'}`
    const what = [h.lines.length ? n(h.lines.length, 'labor') : null, h.parts.length ? n(h.parts.length, 'part') : null].filter(Boolean).join(' and ')
    try {
      const res = await fetch(`/api/hd/work-orders/${workOrderId}/line-items`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ line_items: [
          ...h.lines.map(l => ({
            type: 'labor', description: l.description, part_number: '', quantity: l.hours,
            unit_cost: null, unit_price: rate, markup_percent: null,
          })),
          ...h.parts.map(p => ({
            type: 'part', description: p.description, part_number: p.part_number, quantity: p.quantity,
            unit_cost: null, unit_price: 0, markup_percent: null,
          })),
        ] }),
      })
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'save failed')
      setHandoffNote(`Job booked with ${what} from QuickWrench${h.parts.length ? ' - price the parts on the work order' : ''}${rate == null && h.lines.length ? ' - no HD labor rate is set, so rate the labor on the work order' : ''}.`)
    } catch (e) {
      setHandoffNote(`Job booked, but the QuickWrench lines could not be added (${(e as Error).message}). Add them on the work order.`)
    }
  }

  const bookingUnitKey = `${bookingForm.unit_serial.trim().toUpperCase()}|${bookingForm.unit_model.trim()}`
  const showUnitNotice = !bookingForm.unit_id && unitNoticeKey === bookingUnitKey

  async function submitBooking() {
    if (!bookingForm.customer_name.trim()) { setBookingError('Customer name is required.'); return }
    if (!bookingDate) { setBookingError('Pick a scheduled date.'); return }
    // No unit picked: a typed serial links a unit ONLY when that unit's model agrees with
    // the model typed, and only one unit passes (lib/hd/unit-match). A serial alone never
    // links. When the serial finds a unit but the model disagrees - or several pass -
    // nothing is selected and the tech is told; pressing Book again books with no unit.
    const typed = !bookingForm.unit_id ? matchUnitBySerialAndModel(units, bookingForm.unit_serial, bookingForm.unit_model) : null
    if (typed?.notice && unitNoticeKey !== bookingUnitKey) { setUnitNoticeKey(bookingUnitKey); setBookingError(''); return }
    setBookingSaving(true); setBookingError('')
    try {
      const body = typed?.unit
        ? { ...bookingForm, unit_id: typed.unit.id, fleet_account_id: typed.unit.fleet_account_id ?? '' }
        : bookingForm
      const res = await fetch('/api/hd/work-orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...handoffReadings, scheduled_date: bookingDate }),
      })
      const data = await res.json()
      if (!res.ok) { setBookingError(data.error ?? 'Could not book the job.'); return }
      // A customer or unit that could not be linked in Intel Hub (lib/hd/document-links), said.
      if (data.unit_link_notice) window.alert(String(data.unit_link_notice))
      const woId = (data.work_order as { id?: string } | undefined)?.id
      if (woId && (handoffLabor?.lines.length || handoffLabor?.parts.length)) await addHandoffLabor(woId, handoffLabor!)
      setHandoffLabor(null)
      setHandoffReadings({})
      setBooking(false)
      setSelected(bookingDate)
      // Re-fetch the month the job landed in so it shows immediately.
      const [y, m] = bookingDate.split('-').map(Number)
      if (y === viewYear && (m - 1) === viewMonth) fetchMonth(viewYear, viewMonth)
      else { setViewYear(y); setViewMonth(m - 1); fetchMonth(y, m - 1) }
    } catch {
      setBookingError('Could not book the job — check your connection.')
    } finally {
      setBookingSaving(false)
    }
  }

  const fetchMonth = useCallback(async (year: number, month: number) => {
    setLoading(true)
    try {
      const res  = await fetch(`/api/hd/work-orders/calendar?month=${monthKey(year, month)}`)
      if (!res.ok) return
      const json = await res.json()
      setCalendar(json.calendar ?? {})
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const d = new Date()
    const year = d.getFullYear(); const month = d.getMonth()
    setViewYear(year); setViewMonth(month)
    setSelected(todayStr()); setTodayS(todayStr())
    setMounted(true)
    fetchMonth(year, month)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!mounted) return
    function onVisible() { if (!document.hidden) fetchMonth(viewYear, viewMonth) }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [mounted, viewYear, viewMonth, fetchMonth])

  // Open the booking modal when arriving from a "+ New Job" link (?new=1),
  // then strip the param so a refresh doesn't reopen it. A QuickWrench "Create Work
  // Order" push arrives the same way but leaves a diagnostic prefill behind, so the
  // unit and complaint carry into the booking instead of being retyped.
  useEffect(() => {
    if (!mounted || typeof window === 'undefined') return
    if (new URLSearchParams(window.location.search).get('new') !== '1') return

    openBooking(todayStr())
    window.history.replaceState(null, '', '/hd/scheduler')

    try {
      const raw = localStorage.getItem('hd_guided_diagnostic_prefill')
      if (!raw) return
      localStorage.removeItem('hd_guided_diagnostic_prefill')
      const p = JSON.parse(raw) as {
        complaint?: string; notes?: string; service_type?: string
        unit_manufacturer?: string; unit_model?: string; unit_serial?: string
        lineItems?: Array<{ mobile_hours: number; description?: string; diagnostic_fee_line?: boolean; type?: unknown; part_number?: unknown; quantity?: unknown }>
        labor_rate?: number
        unit_hours?: number | string | null; vehicle_odometer?: number | string | null
      }
      const reading = (v: unknown) => (v != null && String(v).trim() !== '' ? String(v).trim() : null)
      const hoursIn = reading(p.unit_hours), odoIn = reading(p.vehicle_odometer)
      setHandoffReadings({ ...(hoursIn ? { unit_hours: hoursIn } : {}), ...(odoIn ? { vehicle_odometer: odoIn } : {}) })
      // Seed the duration from the diagnostic's own labor estimate. The Diagnostic Fee
      // line is billed (it is in `lines` below) but is not time the job takes, so it
      // never counts toward the duration - it made 1.5 + a 5.0 card read as 7.5.
      // Summed in tenths so 2.3 + 5.0 reads 7.3, not 7.299999.
      const hours = Math.round((p.lineItems ?? [])
        .filter(li => !li.diagnostic_fee_line)
        .reduce((s, li) => s + (Number(li.mobile_hours) || 0), 0) * 10) / 10
      const lines = (p.lineItems ?? [])
        .filter(li => li.type !== 'part')
        .map(li => ({ description: String(li.description ?? '').trim(), hours: Number(li.mobile_hours) || 0 }))
        .filter(l => l.description)
      // A new work order has no lines, so nothing here can collide with a tech's own; the
      // hand-off's parts are already one per part (lib/hd/handoff-parts handoffParts).
      const handoffPartsIn: HandoffPart[] = (p.lineItems ?? [])
        .filter(li => li.type === 'part')
        .map(li => {
          const qty = Number(li.quantity)
          return {
            description: String(li.description ?? '').trim(),
            part_number: typeof li.part_number === 'string' ? li.part_number.trim() : '',
            quantity:    Number.isFinite(qty) && qty > 0 ? qty : 1,
          }
        })
        .filter(l => l.description)
      const sentRate = Number(p.labor_rate)
      setHandoffLabor(lines.length || handoffPartsIn.length
        ? { lines, parts: handoffPartsIn, rate: Number.isFinite(sentRate) && sentRate > 0 ? sentRate : null }
        : null)
      // The customer and unit from QuickWrench (lib/hd/qw-handoff), only what it sent.
      // A picked unit's id and its fleet account link the booking exactly as choosing
      // the unit in the picker below does.
      const hc = readHandoffCustomer(p as Record<string, unknown>)
      setBookingForm(f => ({
        ...f,
        ...(hc.customer_name    ? { customer_name:    hc.customer_name }    : {}),
        ...(hc.customer_phone   ? { customer_phone:   hc.customer_phone }   : {}),
        ...(hc.fleet_account_id ? { fleet_account_id: hc.fleet_account_id } : {}),
        ...(hc.unit_id          ? { unit_id:          hc.unit_id }          : {}),
        ...(hc.unit_number      ? { unit_number:      hc.unit_number }      : {}),
        unit_manufacturer: p.unit_manufacturer ?? f.unit_manufacturer,
        unit_model:        p.unit_model        ?? f.unit_model,
        unit_serial:       p.unit_serial       ?? f.unit_serial,
        service_type:      p.service_type      ?? f.service_type,
        job_description:   p.complaint         ?? f.job_description,
        notes:             p.notes             ?? f.notes,
        estimated_duration_hours: hours > 0 ? String(hours) : f.estimated_duration_hours,
      }))
    } catch { /* ignore */ }
  }, [mounted])

  function prevMonth() {
    const y = viewMonth === 0 ? viewYear - 1 : viewYear
    const m = viewMonth === 0 ? 11 : viewMonth - 1
    setViewYear(y); setViewMonth(m); fetchMonth(y, m)
  }
  function nextMonth() {
    const y = viewMonth === 11 ? viewYear + 1 : viewYear
    const m = viewMonth === 11 ? 0 : viewMonth + 1
    setViewYear(y); setViewMonth(m); fetchMonth(y, m)
  }
  function goToday() {
    const d = new Date()
    const year = d.getFullYear(); const month = d.getMonth()
    setViewYear(year); setViewMonth(month)
    setSelected(todayStr())
    fetchMonth(year, month)
  }

  if (!mounted) {
    return <div className="h-64 animate-pulse rounded-xl" style={{ background: 'var(--hd-card)' }} />
  }

  const grid   = buildGrid(viewYear, viewMonth)
  const dayWOs = calendar[selected] ?? []

  return (
    <div>
      {handoffNote && (
        <p className="text-xs mb-3" style={{ color: 'var(--hd-text-faint)' }}>{handoffNote}</p>
      )}
      {/* Legend */}
      <div className="flex items-center justify-end gap-5 mb-5 text-xs flex-wrap">
        {[
          { label: 'Scheduled',  color: HD_BLUE   },
          { label: 'In Progress', color: 'var(--hd-accent-text)' },
          { label: 'Completed',  color: 'var(--hd-positive)'  },
          { label: 'Cancelled',  color: 'var(--hd-text-faint)'  },
        ].map(l => (
          <span key={l.label} className="flex items-center gap-1.5" style={{ color: 'var(--hd-text-faint)' }}>
            <span className="w-2 h-2 rounded-full inline-block" style={{ background: l.color }} />
            {l.label}
          </span>
        ))}
      </div>

      <div className="flex flex-col lg:flex-row gap-6">

        {/* ── Calendar grid ── */}
        <div className="flex-1 min-w-0">

          {/* Month nav */}
          <div className="flex items-center justify-between mb-4">
            <button
              onClick={prevMonth}
              className="w-9 h-9 flex items-center justify-center rounded-xl transition-colors"
              style={{ border: '1px solid var(--hd-border)', color: 'var(--hd-text-muted)' }}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>

            <div className="flex items-center gap-3">
              <button
                onClick={goToday}
                className="text-xs px-2.5 py-1 rounded-lg"
                style={{ color: 'var(--hd-accent-text)', border: `1px solid ${tint(HD_ORANGE, 31)}` }}
              >
                Today
              </button>
              <p className="font-condensed font-bold text-xl text-white tracking-wide">
                {monthLabel(viewYear, viewMonth)}
              </p>
            </div>

            <button
              onClick={nextMonth}
              className="w-9 h-9 flex items-center justify-center rounded-xl transition-colors"
              style={{ border: '1px solid var(--hd-border)', color: 'var(--hd-text-muted)' }}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>

          {/* Day labels */}
          <div className="grid grid-cols-7 mb-1">
            {DAY_LABELS.map(d => (
              <p key={d} className="text-center text-xs py-1.5 font-medium" style={{ color: 'var(--hd-text-faint)' }}>
                {d}
              </p>
            ))}
          </div>

          {/* Grid */}
          <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)', background: 'var(--hd-bg)' }}>
            {loading ? (
              <div className="h-64 flex items-center justify-center">
                <div className="w-5 h-5 border-2 rounded-full animate-spin" style={{ borderColor: HD_ORANGE, borderTopColor: 'transparent' }} />
              </div>
            ) : (
              grid.map((week, wi) => (
                <div
                  key={wi}
                  className="grid grid-cols-7"
                  style={{ borderBottom: wi < grid.length - 1 ? '1px solid var(--hd-border)' : undefined }}
                >
                  {week.map((dateStr, di) => {
                    const wos        = dateStr ? (calendar[dateStr] ?? []) : []
                    const isToday    = dateStr === todayS
                    const isSelected = dateStr === selected

                    return (
                      <button
                        key={di}
                        onClick={() => dateStr && setSelected(dateStr)}
                        disabled={!dateStr}
                        className="p-1.5 text-left min-h-[72px] sm:min-h-[88px] transition-colors"
                        style={{
                          borderRight: di < 6 ? '1px solid var(--hd-border)' : undefined,
                          background:  isSelected
                            ? `${HD_ORANGE}18`
                            : isToday
                            ? `${HD_BLUE}12`
                            : 'transparent',
                        }}
                      >
                        {dateStr && (
                          <>
                            <span
                              className="text-xs font-medium inline-flex items-center justify-center w-6 h-6 rounded-full mb-1"
                              style={{
                                background: isToday ? HD_ORANGE : 'transparent',
                                color: isToday ? ON_FILL : textTone(isSelected ? HD_ORANGE : 'rgba(var(--hd-ink-rgb), 0.6)'),
                                fontWeight: isToday || isSelected ? 700 : 400,
                              }}
                            >
                              {parseInt(dateStr.slice(8))}
                            </span>
                            <div className="space-y-0.5">
                              {wos.slice(0, 3).map(wo => (
                                <div
                                  key={wo.id}
                                  className="rounded text-[9px] font-semibold px-1 py-0.5 truncate leading-tight"
                                  style={{
                                    background: `${tint(STATUS_COLOR[wo.status], 13)}`,
                                    color: textTone(STATUS_COLOR[wo.status]),
                                  }}
                                >
                                  {wo.unit?.unit_number ?? wo.customer_name ?? wo.work_order_number ?? 'WO'}
                                </div>
                              ))}
                              {wos.length > 3 && (
                                <p className="text-[9px] pl-0.5" style={{ color: 'var(--hd-text-faint)' }}>
                                  +{wos.length - 3}
                                </p>
                              )}
                            </div>
                          </>
                        )}
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        </div>

        {/* ── Day panel ── */}
        <div className="lg:w-80 xl:w-96 flex-shrink-0">
          <div className="rounded-xl overflow-hidden" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>

            {/* Panel header */}
            <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: '1px solid var(--hd-border)' }}>
              <p className="font-condensed font-bold text-white text-sm tracking-wide">
                {selected
                  ? new Date(selected + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
                  : 'Select a day'}
              </p>
              <button
                onClick={() => openBooking(selected)}
                className="text-xs px-3 py-1.5 rounded-lg font-semibold text-on-accent"
                style={{ background: HD_ORANGE }}
              >
                + New Job
              </button>
            </div>

            <div className="p-3">
              {dayWOs.length === 0 ? (
                <div className="py-10 text-center">
                  <p className="text-sm mb-3" style={{ color: 'var(--hd-text-faint)' }}>No jobs scheduled</p>
                  <button onClick={() => openBooking(selected)} className="text-xs" style={{ color: 'var(--hd-accent-text)' }}>
                    + Schedule a job
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  {dayWOs.map(wo => (
                    <Link
                      key={wo.id}
                      href="/hd/work-orders"
                      className="block rounded-xl p-3 transition-opacity hover:opacity-80"
                      style={{ background: 'var(--hd-inner)', border: `1px solid ${tint(STATUS_COLOR[wo.status], 21)}` }}
                    >
                      <div className="flex items-start justify-between gap-2 mb-1.5">
                        <p className="text-sm text-white font-medium leading-tight">
                          {wo.work_order_number ?? `WO-${wo.id.slice(0, 6).toUpperCase()}`}
                        </p>
                        <span
                          className="text-[10px] font-bold px-2 py-0.5 rounded-full flex-shrink-0"
                          style={{ background: `${tint(STATUS_COLOR[wo.status], 15)}`, color: textTone(STATUS_COLOR[wo.status]) }}
                        >
                          {STATUS_LABEL[wo.status]}
                        </span>
                      </div>
                      {wo.unit ? (
                        <p className="text-xs" style={{ color: 'var(--hd-text-muted)' }}>
                          {wo.unit.unit_number} — {wo.unit.manufacturer} {wo.unit.model}
                        </p>
                      ) : (wo.customer_name || wo.unit_manufacturer) && (
                        <p className="text-xs" style={{ color: 'var(--hd-text-muted)' }}>
                          {[wo.customer_name, [wo.unit_manufacturer, wo.unit_model].filter(Boolean).join(' ')].filter(Boolean).join(' — ')}
                        </p>
                      )}
                      {wo.fleet_account && (
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{wo.fleet_account.fleet_name}</p>
                      )}
                      {wo.service_type && (
                        <p className="text-xs mt-1" style={{ color: 'var(--hd-text-faint)' }}>{wo.service_type}</p>
                      )}
                      {wo.total_amount && (
                        <p className="text-sm font-semibold mt-1" style={{ color: 'var(--hd-accent-text)' }}>
                          ${Number(wo.total_amount).toFixed(0)}
                        </p>
                      )}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── New Job booking modal ── */}
      {booking && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4" style={{ background: 'rgba(0,0,0,0.6)' }}>
          <div
            className="sm:rounded-xl"
            style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)', borderRadius: '12px 12px 0 0', width: '100%', maxWidth: 540, maxHeight: '92dvh', display: 'flex', flexDirection: 'column' }}
          >
            <div className="flex items-center justify-between px-5 pt-5 pb-3 shrink-0" style={{ borderBottom: '1px solid var(--hd-border)' }}>
              <h3 className="font-condensed font-bold text-xl text-white">BOOK A JOB</h3>
              <button onClick={() => setBooking(false)} style={{ color: 'var(--hd-text-muted)' }}>
                <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>

            <div className="px-5 py-4 flex flex-col gap-3" style={{ overflowY: 'auto' }}>
              {(handoffReadings.unit_hours || handoffReadings.vehicle_odometer) && (
                <p className="text-xs" data-testid="booking-handoff-readings" style={{ color: 'var(--hd-text-muted)' }}>
                  {'From QuickWrench, recorded on this job: '}
                  {[handoffReadings.unit_hours && `unit hours ${handoffReadings.unit_hours}`, handoffReadings.vehicle_odometer && `odometer ${handoffReadings.vehicle_odometer} mi`].filter(Boolean).join(', ')}
                </p>
              )}
              {showUnitNotice && (
                <p role="alert" data-testid="booking-unit-notice" className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(245,158,11,0.12)', color: 'var(--hd-warning, #F59E0B)', border: '1px solid rgba(245,158,11,0.35)' }}>{UNIT_SERIAL_MISMATCH_NOTICE}</p>
              )}
              {bookingError && (
                <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>{bookingError}</p>
              )}

              {/* One of the shop's customers (lib/hd/booking-picker): sets fleet_account_id
                  and narrows the unit list. Typing a name by hand still works. */}
              <label className="flex flex-col gap-1">
                <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Customer</span>
                <select value={bookingForm.fleet_account_id} onChange={e => pickAccount(e.target.value)} data-testid="booking-customer-picker" className="px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}>
                  <option value="">Not one of my customers / type it below</option>
                  {accounts.map(a => <option key={a.id} value={a.id}>{a.fleet_name || '(no name)'}</option>)}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Customer Name *</span>
                  <input value={bookingForm.customer_name} onChange={e => setBookingForm(f => applyTypedName(f, e.target.value))} placeholder="Fleet or customer" className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Phone</span>
                  <input value={bookingForm.customer_phone} onChange={e => setBookingForm(f => ({ ...f, customer_phone: e.target.value }))} placeholder="(555) 000-0000" className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
              </div>

              {/* Pick one of the shop's units to link the job to it. Typing the
                  fields by hand still works; a typed serial that matches exactly one
                  unit links on save. */}
              <label className="flex flex-col gap-1">
                <span className="text-xs uppercase tracking-widest flex items-center gap-2" style={{ color: 'var(--hd-text-faint)' }}>
                  Unit
                  {bookingForm.fleet_account_id && (
                    <button type="button" data-testid="booking-units-all" onClick={() => setShowAllUnits(v => !v)} className="normal-case tracking-normal underline" style={{ color: 'var(--hd-info)' }}>
                      {showAllUnits ? "Only this customer's units" : 'Show all units'}
                    </button>
                  )}
                </span>
                <select value={bookingForm.unit_id} onChange={e => pickUnit(e.target.value)} data-testid="booking-unit-picker" className="px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}>
                  <option value="">Not one of my units / type it below</option>
                  {unitsForAccount(units, bookingForm.fleet_account_id, showAllUnits).map(u => (
                    <option key={u.id} value={u.id}>
                      {[u.unit_number, [u.manufacturer, u.model].filter(Boolean).join(' '), u.serial_number, u.fleet_account?.fleet_name].filter(Boolean).join(' - ')}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-3 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Manufacturer</span>
                  <input value={bookingForm.unit_manufacturer} onChange={e => setBookingForm(f => ({ ...f, unit_manufacturer: e.target.value }))} placeholder="Thermo King" className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Model</span>
                  <input value={bookingForm.unit_model} onChange={e => setBookingForm(f => ({ ...f, unit_model: e.target.value }))} placeholder="S-600" className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Serial</span>
                  <input value={bookingForm.unit_serial} onChange={e => setBookingForm(f => ({ ...f, unit_serial: e.target.value, unit_id: '' }))} placeholder="Serial #" className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Job Type</span>
                <select value={bookingForm.service_type} onChange={e => setBookingForm(f => ({ ...f, service_type: e.target.value }))} className="px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}>
                  {JOB_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Job Description</span>
                <textarea rows={2} value={bookingForm.job_description} onChange={e => setBookingForm(f => ({ ...f, job_description: e.target.value }))} placeholder="What needs to be done?" className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20 resize-none" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
              </label>

              <div className="grid grid-cols-3 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Date *</span>
                  <input type="date" value={bookingDate} onChange={e => setBookingDate(e.target.value)} className="px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Time</span>
                  <input type="time" value={bookingForm.scheduled_time} onChange={e => setBookingForm(f => ({ ...f, scheduled_time: e.target.value }))} className="px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Est. Hours</span>
                  <input type="number" min={0} step={0.1} inputMode="decimal" value={bookingForm.estimated_duration_hours} onChange={e => setBookingForm(f => ({ ...f, estimated_duration_hours: e.target.value }))} className="px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </label>
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Notes</span>
                <textarea rows={2} value={bookingForm.notes} onChange={e => setBookingForm(f => ({ ...f, notes: e.target.value }))} placeholder="Location, gate code, contact on site..." className="px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20 resize-none" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
              </label>
            </div>

            <div className="flex gap-3 px-5 pb-5 pt-3 shrink-0" style={{ borderTop: '1px solid var(--hd-border)' }}>
              <button onClick={() => setBooking(false)} className="flex-1 py-2.5 rounded-lg font-semibold text-sm" style={{ background: 'var(--hd-inner)', color: '#c9d5e0', border: '1px solid var(--hd-border)' }}>Cancel</button>
              <button onClick={submitBooking} disabled={bookingSaving} className="flex-1 py-2.5 rounded-lg font-semibold text-sm text-on-accent disabled:opacity-50" style={{ background: HD_ORANGE }}>
                {bookingSaving ? 'Booking…' : showUnitNotice ? 'Book without a unit' : 'Book Job'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
