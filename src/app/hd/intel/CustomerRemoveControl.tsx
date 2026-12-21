'use client'

import { useRouter } from 'next/navigation'
import { RemoveCustomerButton } from '@/components/units/RemoveCustomerDialog'

/** Remove (delete or retire) a fleet account from the HD Intel Hub - lib/customer-removal. */
export default function CustomerRemoveControl({ accountId, label }: { accountId: string; label: string }) {
  const router = useRouter()
  return (
    <RemoveCustomerButton
      product="hd"
      customerId={accountId}
      customerLabel={label}
      className="text-xs"
      style={{ color: 'var(--hd-negative)' }}
      onDone={action => {
        router.push(`/hd/intel?view=${action === 'retire' ? 'retired_customers' : 'accounts'}&customer_removed=${action}`)
        router.refresh()
      }}
    />
  )
}
