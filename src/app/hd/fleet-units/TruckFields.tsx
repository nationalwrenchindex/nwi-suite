'use client'

// Truck fields on the unit form: mileage (hd_units.current_odometer, migration 132),
// VIN and Next Service Due (migration 203). Shown only while the form's category is a
// Truck category. The form is a server form, so this watches its category select.
//
// NOTHING IS REMOVED. Reefer fields stay on reefer units; these are extra inputs, and
// they are only rendered - and so only submitted - for a truck. saveUnit writes these
// three columns only when the inputs were in the form, so saving a reefer unit never
// touches them. Serial Number is untouched: a VIN already typed into it stays there.

import { useEffect, useRef, useState } from 'react'

export const isTruckCategoryName = (name: string | null | undefined) => /\btruck\b/i.test(name ?? '')

export default function TruckFields({
  categories, initialCategoryId, odometer, vin, nextServiceDue, inputStyle,
}: {
  categories: Array<{ id: string; name: string }>
  initialCategoryId: string | null
  odometer: string
  vin: string
  nextServiceDue: string
  inputStyle: React.CSSProperties
}) {
  const anchor = useRef<HTMLDivElement>(null)
  const [categoryId, setCategoryId] = useState<string | null>(initialCategoryId)

  useEffect(() => {
    const form = anchor.current?.closest('form')
    const el = form?.querySelector<HTMLSelectElement | HTMLInputElement>('[name="category_id"]')
    if (!el) return
    setCategoryId(el.value || null)
    const on = () => setCategoryId(el.value || null)
    el.addEventListener('change', on)
    return () => el.removeEventListener('change', on)
  }, [])

  const name = categories.find(c => c.id === categoryId)?.name
  const show = isTruckCategoryName(name)
  const label = 'block text-xs uppercase tracking-widest mb-1.5'
  const input = 'w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20'

  return (
    <div ref={anchor} data-testid="unit-truck-fields" data-shown={show ? 'true' : 'false'}>
      {show && (
        <div className="pt-2">
          <p className="text-xs uppercase tracking-widest mb-2 font-semibold" style={{ color: 'var(--hd-text-muted)' }}>Truck</p>
          <input type="hidden" name="truck_fields" value="1" />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={label} style={{ color: 'var(--hd-text-faint)' }}>Mileage</label>
              <input name="current_odometer" type="number" min="0" step="1" inputMode="numeric" defaultValue={odometer} placeholder="e.g. 412000" className={input} style={inputStyle} />
            </div>
            <div>
              <label className={label} style={{ color: 'var(--hd-text-faint)' }}>VIN</label>
              <input name="unit_vin" maxLength={17} defaultValue={vin} placeholder="17 characters" autoCapitalize="characters" className={`${input} font-mono`} style={inputStyle} />
            </div>
            <div>
              <label className={label} style={{ color: 'var(--hd-text-faint)' }}>Next Service Due</label>
              <input name="next_service_due" type="date" defaultValue={nextServiceDue} className={input} style={inputStyle} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
