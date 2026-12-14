'use client'

// Counts one customer open of a public document page, from the browser, once per mount
// (lib/document-views). Renders nothing; a failure is ignored - the page is the product.

import { useEffect } from 'react'

export default function ViewBeacon({ url }: { url: string }) {
  useEffect(() => {
    void fetch(url, { method: 'POST', keepalive: true }).catch(() => {})
  }, [url])
  return null
}
