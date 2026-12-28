// /hd/inventory had no route and 404'd. Inventory lives under Parts, on its own tab.
import { redirect } from 'next/navigation'

export default function HDInventoryRedirect() {
  redirect('/hd/parts?tab=inventory')
}
