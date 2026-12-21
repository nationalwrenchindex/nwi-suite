'use client'

import { useRouter } from 'next/navigation'
import { RemoveUnitButton } from '@/components/units/RemoveUnitDialog'

/** Remove (retire or delete) the unit open in the HD Intel Hub panel - lib/unit-removal. */
export default function UnitRemoveControl({ unitId, unitLabel, retired }: { unitId: string; unitLabel: string; retired: boolean }) {
  const router = useRouter()
  return (
    <RemoveUnitButton
      product="hd"
      unitId={unitId}
      unitLabel={unitLabel}
      retired={retired}
      onDone={action => {
        router.push(`/hd/intel?view=${action === 'retire' ? 'retired' : 'units'}&removed=${action}`)
        router.refresh()
      }}
    />
  )
}
