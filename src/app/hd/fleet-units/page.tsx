import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import PartsComingSoon from '@/components/hd/PartsComingSoon'
import { FLEET_UNIT_LIST_SELECT, FLEET_UNIT_PAGE_SIZE, retiredScope, wantsRetired, type FleetUnitListRow } from '@/app/api/hd/fleet-units/list'
import {
  describeUnit, findSerialHolder, ilikeLiteral, isSerialUniqueViolation, type SerialHolder,
} from '@/app/api/hd/fleet-units/serials'
import { getEquipmentCategories } from '@/lib/hd/equipment-categories'
import FleetUnitList from './FleetUnitList'
import MoveUnitControl from './MoveUnitControl'
import TruckFields from './TruckFields'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { tint } from '@/lib/hd/text-tone'
import { onReeferSurface } from '@/lib/reefer-surface'
import { isReeferCategoryName } from '@/lib/reefer-standalone'
import {
  EMPTY_REEFER_UNIT_DETAILS, REEFER_UNIT_DETAILS_COLUMNS, isEmptyReeferUnitDetails, isMissingReeferUnitDetailsTable,
  reeferUnitDetailsFromForm, type ReeferUnitDetails,
} from '@/lib/reefer-unit-details'

export const metadata = { title: 'Fleet Units — NWI HD Suite' }

const HD_ORANGE = '#E85D24'
const HD_BLUE   = '#1A6BAF'

const PM_TYPES = [
  'Visual Inspection',
  'Dry Inspection Only',
  'Full Wet Service — No Belts',
  'Full Wet Service + Belts',
  'Full Wet Service — Aftermarket',
  'Coolant Flush',
]

// Hours added to the last PM hours to get the next-due reading, by manufacturer + PM type.
// TK: visual 1500 / full 3000 · Carrier: visual 750 / full 1500 · Other/Truck: generic 1000/2000.
function pmInterval(manufacturer: string, pmType: string | null): number {
  const m = (manufacturer || '').toLowerCase()
  const isVisual = pmType === 'Visual Inspection' || pmType === 'Dry Inspection Only'
  if (m.includes('thermo'))  return isVisual ? 1500 : 3000
  if (m.includes('carrier')) return isVisual ? 750  : 1500
  return isVisual ? 1000 : 2000
}

export default async function FleetUnitsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  // On /reefer (Reefer Standalone) this is the Reefer Units screen: reefer categories
  // only, no category manager, and the setpoint + tractor fields (migration 170).
  const reeferSurface = await onReeferSurface()

  const params    = await searchParams
  const saveError  = params.error === '1'
  const categoryError = params.error === 'category'
  const categoryRequiredError = params.error === 'category_required'
  const savedMsg   = params.saved === 'updated' ? 'Unit updated' : params.saved === 'created' ? 'Unit added' : null
  const editId     = typeof params.edit === 'string' ? params.edit : null
  const fleetAccountId = typeof params.fleet_account_id === 'string' ? params.fleet_account_id : null

  // Unit being edited (must belong to this user).
  let editUnit: Record<string, unknown> | null = null
  if (editId) {
    const { data } = await supabase.from('hd_units').select('*').eq('id', editId).eq('user_id', user.id).maybeSingle()
    editUnit = data ?? null
  }
  const isEdit   = !!editUnit
  // The shop's customers, for MOVE TO ANOTHER CUSTOMER on the edit form only. Paged:
  // PostgREST returns at most 1,000 rows.
  const moveAccounts = isEdit
    ? (await fetchAllRows<{ id: string; fleet_name: string | null }>((from, to) =>
        supabase.from('hd_fleet_accounts').select('id, fleet_name').eq('user_id', user.id).is('retired_at', null).order('fleet_name').order('id').range(from, to)))
    : []
  const showForm = params.new === '1' || isEdit

  // Duplicate serial: saveUnit redirects with the serial that clashed and the id of the
  // unit that already has it. The holder is re-read under this user's id, so the banner
  // can name it ("unit 103 (International S1800)") and link to it, and a foreign id in
  // the URL names nothing.
  const dupSerial = params.error === 'serial' && typeof params.serial === 'string' ? params.serial : null
  let dupHolder: SerialHolder | null = null
  if (dupSerial && typeof params.dup === 'string') {
    const { data } = await supabase
      .from('hd_units')
      .select('id, unit_number, manufacturer, model, serial_number')
      .eq('id', params.dup)
      .eq('user_id', user.id)
      .maybeSingle()
    dupHolder = (data as SerialHolder | null) ?? null
  }

  // Seeds the nine defaults (and each unit's category from its unit_type) the first time
  // this shop opens the list - so it has to run BEFORE the units are read below.
  // Inactive ones are included so a unit still in a deactivated category shows its name.
  const allCategories    = await getEquipmentCategories(supabase, user.id, { includeInactive: true })
  const categories       = reeferSurface ? allCategories.filter(c => isReeferCategoryName(c.name)) : allCategories
  const activeCategories = categories.filter(c => c.is_active)
  const editCategoryId   = (editUnit?.category_id as string | null | undefined) ?? null
  const editCategory     = editCategoryId ? categories.find(c => c.id === editCategoryId) : undefined
  // The edit form offers active categories, plus the unit's own if it was deactivated -
  // otherwise saving an unrelated field would silently move the unit to Uncategorized.
  const formCategories   = editCategory && !editCategory.is_active ? [...activeCategories, editCategory] : activeCategories

  // Resolve + validate the fleet account (must belong to this user) so we can lock the
  // form to it and scope the list. Invalid/foreign ids are ignored.
  let fleetAccountName: string | null = null
  if (fleetAccountId) {
    const { data: fa } = await supabase
      .from('hd_fleet_accounts')
      .select('fleet_name')
      .eq('id', fleetAccountId)
      .eq('user_id', user.id)
      .maybeSingle()
    fleetAccountName = (fa?.fleet_name as string | undefined) ?? null
  }
  const scopedAccountId = fleetAccountName ? fleetAccountId : null

  // The unit's reefer details (Reefer only). A missing table (170 not applied) reads as none.
  let editDetails: ReeferUnitDetails = EMPTY_REEFER_UNIT_DETAILS
  let detailsTableMissing = false
  if (reeferSurface && editUnit) {
    const { data, error } = await supabase
      .from('reefer_unit_details').select(REEFER_UNIT_DETAILS_COLUMNS).eq('unit_id', editId!).maybeSingle()
    if (error) detailsTableMissing = isMissingReeferUnitDetailsTable(error)
    if (data) editDetails = data as unknown as ReeferUnitDetails
  }
  const detailsPending = params.details === 'pending'

  // Always scoped to this user; additionally narrowed to one fleet account whenever the
  // param is present (filter on the raw id so it holds even if the name lookup fails —
  // combined with user_id scoping, a foreign id simply returns nothing).
  // Paged: PostgREST silently caps any response at 1,000 rows, so loading every
  // unit at once would quietly drop the rest off the bottom of the table. The
  // header total comes from its own exact/head count carrying the same fleet
  // filter, so it reports the real number however few rows this page carries.
  // Retired units are hidden unless the Retired filter is on, and then only they show.
  const showRetired = wantsRetired(params.retired)
  let unitsQuery = retiredScope(supabase
    .from('hd_units')
    .select(FLEET_UNIT_LIST_SELECT)
    .eq('user_id', user.id), showRetired)
  let unitsCountQuery = retiredScope(supabase
    .from('hd_units')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id), showRetired)
  if (fleetAccountId) {
    unitsQuery      = unitsQuery.eq('fleet_account_id', fleetAccountId)
    unitsCountQuery = unitsCountQuery.eq('fleet_account_id', fleetAccountId)
  }

  const [{ data: units }, { count: unitCount }] = await Promise.all([
    // Must match the API's ordering exactly, or the offsets the client sends
    // would page through a different sequence than this first page came from.
    unitsQuery.order('unit_number').order('id').range(0, FLEET_UNIT_PAGE_SIZE - 1),
    unitsCountQuery,
  ])

  const unitRows  = (units ?? []) as unknown as FleetUnitListRow[]
  const unitTotal = unitCount ?? unitRows.length

  // ── Save (insert OR update) ────────────────────────────────────────────────
  async function saveUnit(formData: FormData) {
    'use server'
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    const accountId = (formData.get('fleet_account_id') as string ?? '').trim() || null
    const accountQS = accountId ? `&fleet_account_id=${accountId}` : ''
    const unitId    = (formData.get('unit_id') as string ?? '').trim() || null
    const formQS    = unitId ? `&edit=${unitId}` : '&new=1'

    const unitNumber = (formData.get('unit_number') as string ?? '').trim()
    if (!unitNumber) { redirect(`/hd/fleet-units?error=1${formQS}${accountQS}`); return }

    const manufacturer = (formData.get('manufacturer') as string) || 'Thermo King'
    const lastPmType   = (formData.get('last_pm_type') as string ?? '').trim() || null
    const lastPmDate   = (formData.get('last_pm_date') as string ?? '').trim() || null
    const lastPmHours  = formData.get('last_pm_hours') ? Number(formData.get('last_pm_hours')) : null
    // Auto-calc next PM due hours from the last PM reading + manufacturer/type interval.
    const nextPmDue    = lastPmHours != null ? lastPmHours + pmInterval(manufacturer, lastPmType) : null

    // Category, not unit_type. Migration 161's trigger copies the category name into
    // unit_type, so unit_type is never written here: with a category it follows it, and
    // with none (an edit only - a new unit must have one) it keeps what it had. A foreign key
    // does not apply RLS, so the id is checked as this shop's before it is written.
    const categoryId = (formData.get('category_id') as string ?? '').trim() || null
    // A NEW unit must say what it is - no silent default. The select is `required` in
    // the form; this is the same rule for a request that skips the form. Editing an
    // existing uncategorized unit is still allowed without one.
    if (!unitId && !categoryId) { redirect(`/hd/fleet-units?error=category_required${formQS}${accountQS}`); return }
    if (categoryId) {
      const { data: cat } = await supabase
        .from('hd_equipment_categories')
        .select('id')
        .eq('id', categoryId)
        .eq('user_id', user.id)
        .maybeSingle()
      if (!cat) { redirect(`/hd/fleet-units?error=category${formQS}${accountQS}`); return }
    }

    const serialNumber = (formData.get('serial_number') as string ?? '').trim() || null

    const record = {
      unit_number:       unitNumber,
      manufacturer,
      model:             (formData.get('model') as string ?? '').trim() || 'Unknown',
      category_id:       categoryId,
      year:              formData.get('year') ? Number(formData.get('year')) : null,
      refrigerant_type:  (formData.get('refrigerant_type') as string) || 'R-404A',
      total_hours:       formData.get('total_hours') ? Number(formData.get('total_hours')) : 0,
      serial_number:     serialNumber,
      bm_number:         (formData.get('bm_number') as string ?? '').trim() || null,
      last_pm_type:      lastPmType,
      last_pm_date:      lastPmDate,
      last_pm_hours:     lastPmHours,
      next_pm_due_hours: nextPmDue,
    } as Record<string, unknown>

    // Truck fields (TruckFields.tsx) are in the form only for a Truck category. Absent,
    // these columns are not written at all - a reefer save never touches them.
    if (formData.get('truck_fields') === '1') {
      const odoRaw = (formData.get('current_odometer') as string ?? '').trim()
      const odo = odoRaw === '' ? null : Number(odoRaw)
      const odometer = odo != null && Number.isFinite(odo) && odo >= 0 ? odo : null
      record.vin = (formData.get('unit_vin') as string ?? '').replace(/\s+/g, '').toUpperCase() || null
      record.next_service_due = (formData.get('next_service_due') as string ?? '').trim() || null
      record.current_odometer = odometer
      // The reading's date moves only when the reading does (132 keeps the pair).
      let prevOdo: number | null = null
      if (unitId) {
        const { data: prev } = await supabase.from('hd_units').select('current_odometer').eq('id', unitId).eq('user_id', user.id).maybeSingle()
        prevOdo = prev?.current_odometer == null ? null : Number(prev.current_odometer)
      }
      if (odometer != null && odometer !== prevOdo) record.current_odometer_at = new Date().toISOString().slice(0, 10)
    }

    let error
    let savedId: string | null = unitId
    if (unitId) {
      const res = await supabase.from('hd_units').update(record).eq('id', unitId).eq('user_id', user.id)
      error = res.error
    } else if (reeferSurface) {
      // Reefer needs the new id to attach the details row.
      const res = await supabase.from('hd_units').insert({ ...record, user_id: user.id, fleet_account_id: accountId, status: 'active' }).select('id').single()
      error = res.error
      savedId = (res.data as { id: string } | null)?.id ?? null
    } else {
      const res = await supabase.from('hd_units').insert({ ...record, user_id: user.id, fleet_account_id: accountId, status: 'active' })
      error = res.error
    }

    // One active unit per serial per shop (hd_units_user_serial_unique). The database
    // decides; this only finds who already has the serial, so the banner can name them.
    // ilike on the escaped serial narrows the read; findSerialHolder then applies the
    // index's own rule (trim + uppercase, active units only, not this unit).
    if (error && serialNumber && isSerialUniqueViolation(error)) {
      const { data: candidates } = await supabase
        .from('hd_units')
        .select('id, unit_number, manufacturer, model, serial_number, active')
        .eq('user_id', user.id)
        .ilike('serial_number', `%${ilikeLiteral(serialNumber)}%`)
        .limit(50)
      const holder = findSerialHolder((candidates ?? []) as SerialHolder[], serialNumber, unitId)
      const dupQS  = holder ? `&dup=${holder.id}` : ''
      redirect(`/hd/fleet-units?error=serial&serial=${encodeURIComponent(serialNumber)}${dupQS}${formQS}${accountQS}`)
      return
    }

    if (error) {
      console.error('[fleet-units saveUnit] failed:', error.message)
      redirect(`/hd/fleet-units?error=1${formQS}${accountQS}`)
      return
    }

    // Reefer: setpoint and tractor fields, one row per unit (migration 170). The unit is
    // already saved; if the table is not there yet the page says so instead of failing.
    let detailsQS = ''
    if (reeferSurface && savedId) {
      const details = reeferUnitDetailsFromForm(formData)
      const { data: existing, error: readErr } = await supabase
        .from('reefer_unit_details').select('unit_id').eq('unit_id', savedId).maybeSingle()
      if (readErr) {
        if (isMissingReeferUnitDetailsTable(readErr)) { if (!isEmptyReeferUnitDetails(details)) detailsQS = '&details=pending' }
        else console.error('[fleet-units saveUnit] reefer details read failed:', readErr.message)
      } else if (existing || !isEmptyReeferUnitDetails(details)) {
        const { error: dErr } = await supabase
          .from('reefer_unit_details')
          .upsert({ unit_id: savedId, user_id: user.id, ...details, updated_at: new Date().toISOString() }, { onConflict: 'unit_id' })
        if (dErr) {
          if (isMissingReeferUnitDetailsTable(dErr)) detailsQS = '&details=pending'
          else console.error('[fleet-units saveUnit] reefer details save failed:', dErr.message)
        }
      }
    }

    revalidatePath('/hd/fleet-units')
    redirect(`/hd/fleet-units?saved=${unitId ? 'updated' : 'created'}${accountId ? `&fleet_account_id=${accountId}` : ''}${detailsQS}`)
  }

  const inputStyle = { background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }
  const ev = (k: string) => (editUnit?.[k] != null ? String(editUnit[k]) : '')

  return (
    <main className="flex-1 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>{reeferSurface ? 'Reefer' : 'HD Suite'}</p>
          <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">{reeferSurface ? 'REEFER UNITS' : 'FLEET UNITS'}</h1>
          <p className="text-sm mt-1" style={{ color: 'var(--hd-text-faint)' }}>
            {unitTotal.toLocaleString()} {showRetired ? 'retired ' : ''}unit{unitTotal !== 1 ? 's' : ''}
            {' · '}
            <Link
              data-testid="fleet-units-retired-filter"
              href={`?${new URLSearchParams({ ...(fleetAccountId ? { fleet_account_id: fleetAccountId } : {}), ...(showRetired ? {} : { retired: '1' }) })}`}
              className="underline"
            >
              {showRetired ? 'show units in service' : 'show retired units'}
            </Link>
          </p>
          {fleetAccountName && (
            <p className="text-sm mt-1" style={{ color: 'var(--hd-text-faint)' }}>
              Showing units for <span style={{ color: 'var(--hd-info)' }}>{fleetAccountName}</span>
              {' · '}<Link href="/hd/fleet-units" className="underline">show all units</Link>
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {!reeferSurface && <Link
            href="/hd/fleet-units/categories"
            className="px-4 py-2.5 rounded-lg text-sm font-semibold"
            style={{ color: 'rgba(var(--hd-ink-rgb), 0.7)', border: '1px solid var(--hd-border)' }}
          >
            Manage categories
          </Link>}
          <Link
            href={scopedAccountId ? `?new=1&fleet_account_id=${scopedAccountId}` : '?new=1'}
            className="px-4 py-2.5 rounded-lg text-sm font-semibold text-on-accent"
            style={{ background: HD_ORANGE }}
          >
            + Add Unit
          </Link>
        </div>
      </div>

      {detailsPending && (
        <p className="text-sm px-4 py-3 mb-4 rounded-lg" style={{ background: 'rgba(245,158,11,0.12)', color: 'var(--hd-warn)', border: '1px solid rgba(245,158,11,0.3)' }}>
          The unit was saved, but its setpoint and tractor details were not: that part of the database is not set up yet (migration 170).
        </p>
      )}

      {savedMsg && (
        <p className="text-sm px-4 py-3 mb-4 rounded-lg" style={{ background: 'rgba(34,197,94,0.12)', color: 'var(--hd-positive)', border: '1px solid rgba(34,197,94,0.3)' }}>
          ✓ {savedMsg}
        </p>
      )}

      {/* Inline create / edit form */}
      {showForm && (
        <form action={saveUnit} className="rounded-xl p-6 mb-6 space-y-4" style={{ background: 'var(--hd-card)', border: `1px solid ${tint(HD_ORANGE, 31)}` }}>
          <p className="font-condensed font-bold text-white text-lg tracking-wide">{reeferSurface ? (isEdit ? 'EDIT REEFER UNIT' : 'ADD REEFER UNIT') : (isEdit ? 'EDIT FLEET UNIT' : 'ADD FLEET UNIT')}</p>
          {isEdit && <input type="hidden" name="unit_id" value={editId!} />}
          {fleetAccountName && scopedAccountId && !isEdit && (
            <div className="flex items-center gap-2 text-sm">
              <span style={{ color: 'var(--hd-text-muted)' }}>Adding unit to</span>
              <span className="px-2 py-0.5 rounded font-semibold" style={{ background: `${tint(HD_BLUE, 19)}`, color: 'var(--hd-info)' }}>{fleetAccountName}</span>
              <input type="hidden" name="fleet_account_id" value={scopedAccountId} />
            </div>
          )}
          {saveError && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
              Unit could not be saved. Check the required fields and try again — if this persists, the fleet-units table may not be migrated yet.
            </p>
          )}
          {dupSerial && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
              Unit not saved: serial {dupSerial} is already on{' '}
              {dupHolder ? (
                <Link href={`/hd/fleet-units?edit=${dupHolder.id}`} className="underline font-semibold">{describeUnit(dupHolder)}</Link>
              ) : 'another of your units'}
              . Each active unit needs its own serial number — correct the serial here, or edit that unit if it is the same piece of equipment.
            </p>
          )}
          {categoryError && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
              Unit not saved: that category was not found on your account. Pick another, or check <Link href="/hd/fleet-units/categories" className="underline">Manage categories</Link>.
            </p>
          )}
          {categoryRequiredError && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
              Unit not saved: choose what kind of equipment this is. If none of your categories fit, add one in <Link href="/hd/fleet-units/categories" className="underline">Manage categories</Link>.
            </p>
          )}
          {!isEdit && formCategories.length === 0 && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(245,158,11,0.12)', color: 'var(--hd-warn)', border: '1px solid rgba(245,158,11,0.3)' }}>
              You have no active equipment categories, and a new unit needs one. Add or reactivate one in <Link href="/hd/fleet-units/categories" className="underline">Manage categories</Link>.
            </p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Unit # *</label>
              <input name="unit_number" required defaultValue={ev('unit_number')} placeholder="e.g. TRL-001" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
            </div>
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Manufacturer *</label>
              <input name="manufacturer" list="manufacturer-options" required defaultValue={ev('manufacturer')} placeholder="Thermo King, Carrier, Freightliner…" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
              <datalist id="manufacturer-options">
                <option value="Thermo King" />
                <option value="Carrier Transicold" />
              </datalist>
            </div>
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Model *</label>
              <input name="model" required defaultValue={ev('model')} placeholder="e.g. Precedent S-600" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
            </div>
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Serial Number</label>
              <input name="serial_number" defaultValue={ev('serial_number')} placeholder="10-digit serial" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
            </div>
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>BM Number</label>
              <input name="bm_number" defaultValue={ev('bm_number')} placeholder="e.g. 363xxx" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
            </div>
            {/* Reefer with one reefer category: it is the answer, so it is set, not asked. */}
            {reeferSurface && formCategories.length === 1 ? (
              <input type="hidden" name="category_id" value={formCategories[0].id} />
            ) : (
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Category{isEdit ? '' : ' *'}</label>
              {/* Required on a new unit, with no preselected answer: the shop says what it is. */}
              <select name="category_id" required={!isEdit} defaultValue={editCategoryId ?? ''} className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white" style={inputStyle}>
                {isEdit
                  ? <option value="">Uncategorized</option>
                  : <option value="" disabled>Choose a category</option>}
                {formCategories.map(c => (
                  <option key={c.id} value={c.id}>{c.name}{c.is_active ? '' : ' (inactive)'}</option>
                ))}
              </select>
            </div>
            )}
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Year</label>
              <input name="year" type="number" defaultValue={ev('year')} placeholder="e.g. 2020" min="1990" max="2030" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
            </div>
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Refrigerant</label>
              <select name="refrigerant_type" defaultValue={ev('refrigerant_type') || 'R-404A'} className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white" style={inputStyle}>
                <option value="R-404A">R-404A</option>
                <option value="R-452A">R-452A</option>
                <option value="R-22">R-22</option>
                <option value="R-407C">R-407C</option>
              </select>
            </div>
            <div>
              <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Current Hours</label>
              <input name="total_hours" type="number" defaultValue={ev('total_hours')} placeholder="e.g. 4500" min="0" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
            </div>
          </div>

          <TruckFields
            categories={formCategories.map(c => ({ id: c.id, name: c.name }))}
            initialCategoryId={editCategoryId}
            odometer={ev('current_odometer')}
            vin={ev('vin')}
            nextServiceDue={ev('next_service_due').slice(0, 10)}
            inputStyle={inputStyle}
          />

          {/* Reefer: the setpoint, and the tractor the unit rides on (migration 170). */}
          {reeferSurface && (
            <div className="pt-2">
              <p className="text-xs uppercase tracking-widest mb-2 font-semibold" style={{ color: 'var(--hd-text-muted)' }}>Setpoint and Tractor</p>
              {detailsTableMissing && (
                <p className="text-xs mb-2" style={{ color: 'var(--hd-warn)' }}>These fields save once migration 170 is applied.</p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Setpoint (°F)</label>
                  <input name="setpoint_f" type="number" step="0.1" min="-40" max="90" defaultValue={editDetails.setpoint_f ?? ''} placeholder="e.g. 34" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Truck Make</label>
                  <input name="truck_make" defaultValue={editDetails.truck_make ?? ''} placeholder="e.g. Freightliner" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Truck Model</label>
                  <input name="truck_model" defaultValue={editDetails.truck_model ?? ''} placeholder="e.g. Cascadia" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Truck Year</label>
                  <input name="truck_year" type="number" min="1950" max="2100" defaultValue={editDetails.truck_year ?? ''} placeholder="e.g. 2021" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>VIN</label>
                  <input name="vin" maxLength={17} defaultValue={editDetails.vin ?? ''} placeholder="17 characters" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
                </div>
              </div>
            </div>
          )}

          {/* PM History */}
          <div className="pt-2">
            <p className="text-xs uppercase tracking-widest mb-2 font-semibold" style={{ color: 'var(--hd-text-muted)' }}>Last PM Service</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Last PM Type</label>
                <select name="last_pm_type" defaultValue={ev('last_pm_type')} className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white" style={inputStyle}>
                  <option value="">— Select —</option>
                  {PM_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Last PM Date</label>
                <input name="last_pm_date" type="date" defaultValue={ev('last_pm_date').slice(0, 10)} className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white" style={inputStyle} />
              </div>
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Last PM Hours</label>
                <input name="last_pm_hours" type="number" min="0" defaultValue={ev('last_pm_hours')} placeholder="e.g. 3000" className="w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20" style={inputStyle} />
              </div>
            </div>
            <p className="text-xs mt-1.5" style={{ color: 'var(--hd-text-faint)' }}>Next PM due is auto-calculated from Last PM Hours + the manufacturer interval.</p>
          </div>

          <div className="flex gap-3 pt-2">
            <button type="submit" className="px-6 py-2.5 rounded-lg text-sm font-semibold text-on-accent" style={{ background: HD_ORANGE }}>
              {isEdit ? 'Update Unit' : 'Save Unit'}
            </button>
            <Link href="/hd/fleet-units" className="px-4 py-2.5 rounded-lg text-sm border" style={{ color: 'var(--hd-text-muted)', borderColor: 'var(--hd-border)' }}>
              Cancel
            </Link>
          </div>
        </form>
      )}
      {isEdit && editId && (
        <MoveUnitControl unitId={editId} currentAccountId={(editUnit?.fleet_account_id as string | null | undefined) ?? null} accounts={moveAccounts} />
      )}

      {/* key: a fleet-account change is a URL navigation, not a remount, so without
          it the client would keep the previous fleet's accumulated rows and append
          the new fleet's pages onto them. unitTotal is in the key so adding a unit
          re-seeds the list too. */}
      <FleetUnitList
        key={`${fleetAccountId ?? 'all'}:${showRetired ? 'retired' : 'active'}:${unitTotal}`}
        retired={showRetired}
        initialRows={unitRows}
        total={unitTotal}
        fleetAccountId={fleetAccountId}
        fleetAccountName={fleetAccountName}
        scopedAccountId={scopedAccountId}
        categories={categories}
      />

      <PartsComingSoon />
    </main>
  )
}
