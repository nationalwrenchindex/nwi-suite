'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useDocumentDefaults } from '@/lib/use-document-defaults'
import { newDocumentServiceCall } from '@/lib/document-defaults'
import { quickwrenchMoney, type QwJob } from '@/lib/quickwrench-money'
import DocumentTotals from '@/components/shared/DocumentTotals'
import ServiceCallField from '@/components/shared/ServiceCallField'
import { ExtrasInputs } from '@/components/shared/ExtrasFields'
import DiagnosticTools, { type DTCJobPayload } from './DiagnosticTools'
import type {
  QWVehicle,
  SelectedJob,
  TechGuide,
  PartWithSuppliers,
  Supplier,
  MultiJobEntry,
} from '@/types/quickwrench'
import { money } from '@/lib/format'
import { splitCustomerName } from '@/lib/customer-name'
import { enrichParts } from '@/lib/quickwrench-parts'
import { estimateLabel, readLaborEstimate, tenthsMidpoint } from '@/lib/labor-estimate'
import { customerExemption, exemptSettings, parseExemption, type TaxExemption } from '@/lib/tax-exemption'
import TaxExemptionField, {
  draftFromExemption, exemptionDraftError, exemptionFromDraft, type ExemptionDraft,
} from '@/components/shared/TaxExemptionField'

// ─── Job catalog ──────────────────────────────────────────────────────────────

const JOB_CATEGORIES = [
  {
    id: 'oil_fluids', label: 'Oil & Fluids', color: 'orange',
    jobs: [
      { name: 'Oil & Filter Change',            hours: 0.5  },
      { name: 'Transmission Fluid Service',     hours: 1.0  },
      { name: 'Coolant Flush & Fill',           hours: 1.5  },
      { name: 'Brake Fluid Flush',              hours: 1.0  },
      { name: 'Power Steering Fluid Flush',     hours: 0.75 },
      { name: 'Differential Fluid Service',     hours: 1.0  },
    ],
  },
  {
    id: 'brakes', label: 'Brakes', color: 'red',
    jobs: [
      { name: 'Front Brake Pad Replacement',         hours: 1.5 },
      { name: 'Rear Brake Pad Replacement',          hours: 1.5 },
      { name: 'Brake Rotor Replacement — Front',     hours: 2.0 },
      { name: 'Brake Rotor Replacement — Rear',      hours: 2.0 },
      { name: 'Brake Caliper Replacement',           hours: 2.5 },
      { name: 'Full Brake Service (Pads & Rotors)',  hours: 3.5 },
    ],
  },
  {
    id: 'tires_wheels', label: 'Tires & Wheels', color: 'blue',
    jobs: [
      { name: 'Tire Rotation',              hours: 0.5  },
      { name: 'Tire Replacement (1 tire)',  hours: 0.75 },
      { name: 'Tire Replacement (4 tires)', hours: 2.0  },
      { name: 'Wheel Balancing (4 wheels)', hours: 1.0  },
      { name: 'TPMS Sensor Replacement',   hours: 1.0  },
      { name: 'Spare Tire Installation',   hours: 0.5  },
    ],
  },
  {
    id: 'electrical', label: 'Electrical', color: 'yellow',
    jobs: [
      { name: 'Battery Replacement',            hours: 0.75 },
      { name: 'Alternator Replacement',         hours: 2.5  },
      { name: 'Starter Motor Replacement',      hours: 2.0  },
      { name: 'Spark Plug Replacement',         hours: 1.5  },
      { name: 'Ignition Coil Replacement',      hours: 1.0  },
      { name: 'Headlight Bulb Replacement',     hours: 0.5  },
    ],
  },
  {
    id: 'engine', label: 'Engine', color: 'orange',
    jobs: [
      { name: 'Air Filter Replacement',         hours: 0.5  },
      { name: 'Cabin Air Filter Replacement',   hours: 0.5  },
      { name: 'Serpentine Belt Replacement',    hours: 1.5  },
      { name: 'Timing Belt Replacement',        hours: 5.0  },
      { name: 'Valve Cover Gasket Replacement', hours: 2.5  },
      { name: 'Oxygen Sensor Replacement',      hours: 1.5  },
    ],
  },
  {
    id: 'suspension', label: 'Suspension', color: 'blue',
    jobs: [
      { name: 'Shock / Strut Replacement (each)',    hours: 1.5 },
      { name: 'Front Strut Assembly Replacement',    hours: 3.0 },
      { name: 'Control Arm Replacement',             hours: 2.5 },
      { name: 'Tie Rod End Replacement',             hours: 2.0 },
      { name: 'Ball Joint Replacement',              hours: 3.0 },
      { name: 'Sway Bar Link Replacement',           hours: 1.0 },
    ],
  },
  {
    id: 'cooling', label: 'Cooling System', color: 'blue',
    jobs: [
      { name: 'Thermostat Replacement',         hours: 1.5 },
      { name: 'Water Pump Replacement',         hours: 3.5 },
      { name: 'Radiator Replacement',           hours: 3.0 },
      { name: 'Radiator Hose Replacement',      hours: 1.5 },
      { name: 'Cooling Fan Replacement',        hours: 2.0 },
      { name: 'Heater Core Replacement',        hours: 6.0 },
    ],
  },
  {
    id: 'transmission', label: 'Transmission', color: 'orange',
    jobs: [
      { name: 'Transmission Fluid & Filter Service', hours: 1.5 },
      { name: 'Transmission Mount Replacement',      hours: 2.0 },
      { name: 'Shift Cable Replacement',             hours: 2.5 },
      { name: 'CV Axle Shaft Replacement',           hours: 2.5 },
      { name: 'CV Boot Replacement',                 hours: 2.0 },
      { name: 'Clutch Replacement (Manual)',         hours: 6.0 },
    ],
  },
  {
    id: 'diagnostics', label: 'Diagnostics', color: 'green',
    jobs: [
      { name: 'OBD-II Diagnostic Scan',         hours: 0.5  },
      { name: 'Check Engine Light Diagnosis',   hours: 1.5  },
      { name: 'No-Start Diagnosis',             hours: 2.0  },
      { name: 'Noise / Vibration Diagnosis',    hours: 1.5  },
      { name: 'Electrical System Diagnosis',    hours: 2.0  },
      { name: 'Pre-Purchase Inspection',        hours: 1.5  },
    ],
  },
  {
    id: 'ac_heating', label: 'A/C & Heating', color: 'blue',
    jobs: [
      { name: 'A/C Recharge',              hours: 1.5 },
      { name: 'A/C Diagnostics',           hours: 1.5 },
      { name: 'Blend Door Repair',         hours: 3.0 },
      { name: 'Compressor Replacement',    hours: 4.0 },
      { name: 'Evaporator Replacement',    hours: 4.0 },
      { name: 'Heater Core Replacement',   hours: 4.0 },
    ],
  },
  {
    id: 'no_start_electrical', label: 'No Start / Electrical', color: 'yellow',
    jobs: [
      { name: 'No Start Diagnosis',        hours: 2.0 },
      { name: 'Battery Replacement',       hours: 0.5 },
      { name: 'Starter Replacement',       hours: 2.0 },
      { name: 'Alternator Replacement',    hours: 2.5 },
      { name: 'Parasitic Draw Testing',    hours: 1.5 },
      { name: 'Wiring Repair',             hours: 3.0 },
    ],
  },
  {
    id: 'emissions_evap', label: 'Emissions / EVAP', color: 'green',
    jobs: [
      { name: 'Emissions Diagnostics',            hours: 1.5 },
      { name: 'O2 Sensor Replacement',            hours: 1.0 },
      { name: 'EVAP System Repair',               hours: 2.0 },
      { name: 'EGR System Repair',                hours: 2.5 },
      { name: 'Catalytic Converter Replacement',  hours: 4.0 },
    ],
  },
  {
    id: 'fuel_system', label: 'Fuel System', color: 'orange',
    jobs: [
      { name: 'Fuel System Diagnostics',   hours: 1.5 },
      { name: 'Fuel Filter Replacement',   hours: 1.0 },
      { name: 'Fuel Line Repair',          hours: 2.0 },
      { name: 'Fuel Injector Service',     hours: 2.5 },
      { name: 'Fuel Pump Replacement',     hours: 4.0 },
    ],
  },
  {
    id: 'steering_suspension', label: 'Steering & Suspension', color: 'blue',
    jobs: [
      { name: 'Alignment Check',           hours: 1.0 },
      { name: 'Sway Bar Link Replacement', hours: 1.0 },
      { name: 'Tie Rod Replacement',       hours: 2.0 },
      { name: 'Control Arm Replacement',   hours: 2.5 },
      { name: 'Ball Joint Replacement',    hours: 3.0 },
      { name: 'Power Steering Repair',     hours: 4.0 },
    ],
  },
]

// ─── Helpers ──────────────────────────────────────────────────────────────────

const fmt = (n: number) =>
  money(n)

/** "1.5h - estimated 1.0-2.0 hours", or "no hours given" - never an invented figure. */
function guideHoursLabel(guide: TechGuide): string {
  if (guide.labor_estimate) return `${guide.hours}h - ${estimateLabel(guide.labor_estimate)}`
  return guide.hours > 0 ? `${guide.hours}h` : 'no hours given - enter them on the quote'
}

/** A job typed in the tech's own words (C5): not a catalog category. */
const TYPED_JOB = { id: 'typed', label: 'Typed job' } as const

function jobKey(j: SelectedJob): string {
  return `${j.category}:${j.name}`
}

// Compact a verbose Gemini part string for the Quote line-item display: keep the
// name before the first " — "/" - " separator, append an OEM part # if present,
// cap at 80 chars. Full text stays available via the title tooltip.
function shortPartLabel(full: string): string {
  const sep  = full.match(/\s+[—-]\s+/)
  let base   = (sep ? full.slice(0, sep.index) : full).trim()
  const oem  = full.match(/(?:OEM\s*Part\s*#|Part\s*#|OEM:)\s*([A-Za-z0-9][A-Za-z0-9-]{2,})/i)
  if (oem) base = `${base} — Part# ${oem[1]}`
  if (base.length > 80) base = base.slice(0, 77).trimEnd() + '...'
  return base
}

// ─── Category icons ───────────────────────────────────────────────────────────

function CategoryIcon({ id, className }: { id: string; className?: string }) {
  const cls = className ?? 'w-6 h-6'
  switch (id) {
    case 'oil_fluids':    return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><path d="M7 20a4 4 0 0 0 4-4V8l-4-4H5a2 2 0 0 0-2 2v10a4 4 0 0 0 4 4z"/><path d="M19 12V7l-5-5"/><path d="M14 2v6h6"/></svg>
    case 'brakes':        return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="4.93" y1="4.93" x2="9.17" y2="9.17"/><line x1="14.83" y1="14.83" x2="19.07" y2="19.07"/><line x1="14.83" y1="9.17" x2="19.07" y2="4.93"/><line x1="4.93" y1="19.07" x2="9.17" y2="14.83"/></svg>
    case 'tires_wheels':  return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/></svg>
    case 'electrical':    return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
    case 'engine':        return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>
    case 'suspension':    return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><path d="M2 12h20M12 2v20M2 7h20M2 17h20"/></svg>
    case 'cooling':       return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/><circle cx="12" cy="12" r="4"/></svg>
    case 'transmission':  return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><circle cx="5" cy="12" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="19" cy="19" r="2"/><path d="M7 12h10M19 7v10"/></svg>
    case 'diagnostics':   return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
    default:              return <svg className={cls} fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>
  }
}

// ─── VIN Camera Scanner ──────────────────────────────────────────────────────

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/

// Minimal shape of the Barcode Detection API, which TypeScript's DOM lib does
// not declare. Only the members the scanner below touches are modeled; the
// `'BarcodeDetector' in window` guard is what keeps this honest at runtime.
interface DetectedBarcode {
  rawValue: string
}

interface BarcodeDetectorInstance {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>
}

type BarcodeDetectorConstructor = new (options?: { formats?: string[] }) => BarcodeDetectorInstance

function VINScanner({
  onScan,
  onCancel,
}: {
  onScan:   (vin: string) => void
  onCancel: () => void
}) {
  const videoRef  = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef    = useRef<number>(0)
  const [phase, setPhase] = useState<'loading' | 'scanning' | 'found' | 'error'>('loading')
  const [msg,   setMsg]   = useState('Starting camera…')

  useEffect(() => {
    let alive = true

    async function init() {
      if (!('BarcodeDetector' in window)) {
        setPhase('error')
        setMsg('unsupported')
        return
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      })
      streamRef.current = stream
      if (!alive) { stream.getTracks().forEach(t => t.stop()); return }

      const video = videoRef.current!
      video.srcObject = stream
      video.setAttribute('playsinline', 'true')
      video.muted = true
      await video.play()
      if (!alive) return

      setPhase('scanning')
      setMsg('Point the camera at the VIN barcode on the door jamb sticker')

      const detector = new (window as unknown as { BarcodeDetector: BarcodeDetectorConstructor }).BarcodeDetector({
        formats: ['code_39', 'code_128'],
      })

      async function scanFrame() {
        if (!alive) return
        if (video.readyState >= video.HAVE_ENOUGH_DATA && video.videoWidth > 0) {
          try {
            const barcodes = await detector.detect(video)
            for (const bc of barcodes) {
              const raw  = bc.rawValue.trim().toUpperCase()
              const text = raw.replace(/[^A-HJ-NPR-Z0-9]/g, '')
              if (VIN_RE.test(text)) {
                alive = false
                setPhase('found')
                setMsg(`VIN detected: ${text}`)
                onScan(text)
                return
              }
            }
          } catch { /* detection errors are non-fatal */ }
        }
        rafRef.current = requestAnimationFrame(scanFrame)
      }
      rafRef.current = requestAnimationFrame(scanFrame)
    }

    init().catch(err => {
      if (!alive) return
      const name = (err as { name?: string } | null)?.name ?? ''
      if (name === 'NotAllowedError') {
        setPhase('error')
        setMsg('denied')
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        setPhase('error')
        setMsg('No camera found on this device.')
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        setPhase('error')
        setMsg('Camera is in use by another app. Close it and try again.')
      } else {
        setPhase('error')
        setMsg((err as { message?: string } | null)?.message ?? 'Scanner failed to start.')
      }
    })

    return () => {
      alive = false
      cancelAnimationFrame(rafRef.current)
      try { streamRef.current?.getTracks().forEach(t => t.stop()) } catch { /* ignore */ }
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function dismiss() {
    cancelAnimationFrame(rafRef.current)
    try { streamRef.current?.getTracks().forEach(t => t.stop()) } catch { /* ignore */ }
    onCancel()
  }

  return (
    <>
      <style>{`
        @keyframes qw-scanline {
          0%, 100% { top: 2px; }
          50%       { top: calc(100% - 4px); }
        }
      `}</style>

      <div className="fixed inset-0 z-50 bg-black overflow-hidden">
        <video
          ref={videoRef}
          muted
          autoPlay
          playsInline
          className="absolute inset-0 w-full h-full object-cover"
          style={{ objectFit: 'cover', width: '100%', height: '100%' }}
        />

        <div className="absolute inset-0 bg-black/50 flex flex-col items-center justify-center gap-6 px-6">
          <p className="text-white/50 text-xs uppercase tracking-widest font-medium">
            {phase === 'loading' ? 'Initializing camera…' : 'Align barcode within frame'}
          </p>

          <div className="relative" style={{ width: 300, height: 108 }}>
            <span style={{ position:'absolute', top:0,    left:0,  width:24, height:24, borderTop:'3px solid #16a34a',    borderLeft:'3px solid #16a34a'  }} />
            <span style={{ position:'absolute', top:0,    right:0, width:24, height:24, borderTop:'3px solid #16a34a',    borderRight:'3px solid #16a34a' }} />
            <span style={{ position:'absolute', bottom:0, left:0,  width:24, height:24, borderBottom:'3px solid #16a34a', borderLeft:'3px solid #16a34a'  }} />
            <span style={{ position:'absolute', bottom:0, right:0, width:24, height:24, borderBottom:'3px solid #16a34a', borderRight:'3px solid #16a34a' }} />

            {phase === 'scanning' && (
              <div style={{
                position:   'absolute',
                left:        6,
                right:       6,
                height:      2,
                background: 'linear-gradient(90deg, transparent, #16a34a 30%, #16a34a 70%, transparent)',
                boxShadow:  '0 0 8px 2px rgba(255,102,0,0.55)',
                animation:  'qw-scanline 1.6s ease-in-out infinite',
              }} />
            )}
          </div>

          <div className="flex flex-col items-center gap-3 w-full max-w-xs text-center">
            {phase === 'loading' && (
              <div className="w-6 h-6 border-2 border-orange border-t-transparent rounded-full animate-spin" />
            )}
            {phase === 'found' && (
              <div className="w-8 h-8 rounded-full bg-success/20 border border-success/40 flex items-center justify-center">
                <svg className="w-4 h-4 text-success" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </div>
            )}
            {phase === 'error' && msg === 'denied' && (
              <div className="bg-danger/10 border border-danger/30 rounded-xl p-4 text-left w-full">
                <p className="text-danger font-semibold text-sm mb-2">Camera Permission Denied</p>
                <p className="text-white/70 text-xs leading-relaxed mb-3">
                  Allow camera access in your browser settings to use the VIN scanner:
                </p>
                <ol className="text-white/60 text-xs space-y-1 list-decimal list-inside leading-relaxed">
                  <li>Tap the lock / info icon in your address bar</li>
                  <li>Find &ldquo;Camera&rdquo; and set it to &ldquo;Allow&rdquo;</li>
                  <li>Reload the page and tap Scan again</li>
                </ol>
              </div>
            )}
            {phase === 'error' && msg === 'unsupported' && (
              <div className="bg-white/5 border border-white/15 rounded-xl p-4 text-left w-full">
                <p className="text-white font-semibold text-sm mb-1">Barcode Scanner Not Supported</p>
                <p className="text-white/60 text-xs leading-relaxed">
                  Your browser does not support barcode scanning. Please type or paste the VIN manually — it&apos;s printed on the door jamb sticker and windshield.
                </p>
              </div>
            )}
            {phase === 'error' && msg !== 'denied' && msg !== 'unsupported' && (
              <p className="text-danger text-sm leading-relaxed">{msg}</p>
            )}
            {(phase === 'loading' || phase === 'scanning') && (
              <p className="text-white/70 text-sm leading-relaxed">{msg}</p>
            )}
            {phase === 'found' && (
              <p className="text-success font-medium text-sm">{msg}</p>
            )}
          </div>

          <p className="text-white/25 text-xs text-center leading-relaxed" style={{ maxWidth: 240 }}>
            Uses built-in browser barcode detection — no external libraries
          </p>

          <button
            onClick={dismiss}
            className="px-8 py-3 border border-white/25 hover:border-white/50 text-white/70 hover:text-white rounded-xl text-sm font-medium transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </>
  )
}

// ─── Tab 1: Vehicle ───────────────────────────────────────────────────────────

// ─── Customer entry (Vehicle tab) with Intel Hub autocomplete + auto-save ──────

interface CustSuggestion { id: string; first_name: string; last_name: string; phone: string | null; email: string | null }
interface RecentQuote { id: string; quote_number: string | null; grand_total: number | null; created_at: string | null; job_subtype: string | null }

function CustomerEntry({ onCustomerSet }: {
  onCustomerSet: (c: { customerName: string; customerPhone: string; customerId: string | null }) => void
}) {
  const [name,     setName]     = useState('')
  const [phone,    setPhone]    = useState('')
  const [email,    setEmail]    = useState('')
  const [address,  setAddress]  = useState('')
  const [city,     setCity]     = useState('')
  const [stateVal, setStateVal] = useState('')
  const [zip,      setZip]      = useState('')
  const [customerId,  setCustomerId]  = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<CustSuggestion[]>([])
  const [showSuggest, setShowSuggest] = useState(false)
  const [recentJobs,  setRecentJobs]  = useState<RecentQuote[]>([])
  const [savedNote,   setSavedNote]   = useState('')
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  function runSearch(term: string) {
    if (searchTimer.current) clearTimeout(searchTimer.current)
    if (term.trim().length < 2) { setSuggestions([]); return }
    searchTimer.current = setTimeout(async () => {
      try {
        const r = await fetch(`/api/customers?search=${encodeURIComponent(term.trim())}&limit=5`)
        const d = await r.json()
        setSuggestions(Array.isArray(d.customers) ? (d.customers as CustSuggestion[]).slice(0, 5) : [])
        setShowSuggest(true)
      } catch { setSuggestions([]) }
    }, 250)
  }

  async function fetchRecentJobs(id: string) {
    try {
      const r = await fetch(`/api/quotes?customer_id=${id}&limit=3`)
      const d = await r.json()
      setRecentJobs(Array.isArray(d.quotes) ? (d.quotes as RecentQuote[]).slice(0, 3) : [])
    } catch { setRecentJobs([]) }
  }

  async function pickCustomer(c: CustSuggestion) {
    const full = `${c.first_name} ${c.last_name}`.trim()
    setName(full); setPhone(c.phone ?? ''); setEmail(c.email ?? '')
    setCustomerId(c.id); setSuggestions([]); setShowSuggest(false)
    onCustomerSet({ customerName: full, customerPhone: c.phone ?? '', customerId: c.id })
    try {
      const r = await fetch(`/api/customers/${c.id}`)
      const d = await r.json()
      const cust = d.customer
      if (cust) { setAddress(cust.address_line1 ?? ''); setCity(cust.city ?? ''); setStateVal(cust.state ?? ''); setZip(cust.zip ?? '') }
    } catch {}
    fetchRecentJobs(c.id)
  }

  // Auto-save to Intel Hub (customers table). Dedup by phone when creating.
  async function saveCustomer() {
    const n = name.trim()
    if (!n) return
    // Never an invented surname (lib/customer-name): "Jesus" is saved as Jesus. This
    // stored "Jesus Unknown", and every document he received was addressed to it.
    const split = splitCustomerName(n)!
    const payload = {
      first_name:    split.first_name,
      last_name:     split.last_name,
      phone:         phone.trim()   || null,
      email:         email.trim()   || null,
      address_line1: address.trim() || null,
      city:          city.trim()    || null,
      state:         stateVal.trim() || null,
      zip:           zip.trim()     || null,
    }
    try {
      let id = customerId
      if (!id && phone.trim()) {
        const r = await fetch(`/api/customers?search=${encodeURIComponent(phone.trim())}`)
        const d = await r.json()
        const digits = phone.trim().replace(/\D/g, '')
        const match = ((d.customers as CustSuggestion[]) ?? []).find(c => (c.phone ?? '').replace(/\D/g, '') === digits)
        if (match) id = match.id
      }
      if (id) {
        await fetch(`/api/customers/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      } else {
        const r = await fetch('/api/customers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
        const d = await r.json()
        id = d.customer?.id ?? null
      }
      if (id) { setCustomerId(id); if (recentJobs.length === 0) fetchRecentJobs(id) }
      setSavedNote('✓ Saved to Intel Hub')
      setTimeout(() => setSavedNote(''), 2500)
      onCustomerSet({ customerName: n, customerPhone: phone.trim(), customerId: id })
    } catch {}
  }

  return (
    <div className="nwi-card space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-white/40 text-xs uppercase tracking-widest">Customer</p>
        {savedNote && <span className="text-success text-xs font-semibold">{savedNote}</span>}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="relative">
          <label className="nwi-label">Name</label>
          <input
            className="nwi-input"
            placeholder="John Smith"
            value={name}
            onChange={e => { setName(e.target.value); setCustomerId(null); onCustomerSet({ customerName: e.target.value, customerPhone: phone, customerId: null }); runSearch(e.target.value) }}
            onFocus={() => { if (suggestions.length) setShowSuggest(true) }}
            onBlur={() => { setTimeout(() => setShowSuggest(false), 150); saveCustomer() }}
          />
          {showSuggest && suggestions.length > 0 && (
            <div className="absolute z-20 left-0 right-0 mt-1 rounded-lg overflow-hidden shadow-xl" style={{ background: '#12121f', border: '1px solid rgba(255,255,255,0.15)' }}>
              {suggestions.map(c => (
                <button
                  key={c.id}
                  type="button"
                  onMouseDown={e => { e.preventDefault(); pickCustomer(c) }}
                  className="w-full text-left px-3 py-2 text-sm text-white/80 hover:bg-orange/20 hover:text-orange flex items-center justify-between gap-2"
                >
                  <span className="truncate">{c.first_name} {c.last_name}</span>
                  <span className="text-white/30 text-xs shrink-0">{c.phone ?? ''}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div>
          <label className="nwi-label">Phone</label>
          <input className="nwi-input" type="tel" placeholder="+1 (555) 000-0000"
            value={phone}
            onChange={e => { setPhone(e.target.value); onCustomerSet({ customerName: name, customerPhone: e.target.value, customerId }); runSearch(e.target.value) }}
            onBlur={saveCustomer} />
        </div>
        <div>
          <label className="nwi-label">Email <span className="normal-case text-white/20">(opt)</span></label>
          <input className="nwi-input" type="email" placeholder="john@email.com" value={email} onChange={e => setEmail(e.target.value)} onBlur={saveCustomer} />
        </div>
        <div>
          <label className="nwi-label">Address <span className="normal-case text-white/20">(opt)</span></label>
          <input className="nwi-input" placeholder="4521 Main St" value={address} onChange={e => setAddress(e.target.value)} onBlur={saveCustomer} />
        </div>
        <div>
          <label className="nwi-label">City <span className="normal-case text-white/20">(opt)</span></label>
          <input className="nwi-input" value={city} onChange={e => setCity(e.target.value)} onBlur={saveCustomer} />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="nwi-label">State</label>
            <input className="nwi-input" value={stateVal} onChange={e => setStateVal(e.target.value)} onBlur={saveCustomer} />
          </div>
          <div>
            <label className="nwi-label">Zip</label>
            <input className="nwi-input" value={zip} onChange={e => setZip(e.target.value)} onBlur={saveCustomer} />
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={saveCustomer}
          className="px-4 py-2 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-xs tracking-wide rounded-lg transition-colors"
        >
          Save to Intel Hub
        </button>
        <span className="text-white/25 text-[11px]">Auto-saves as you enter details.</span>
      </div>

      {recentJobs.length > 0 && (
        <div className="pt-2 border-t border-dark-border">
          <p className="text-white/30 text-[10px] uppercase tracking-widest mb-1.5">Recent Jobs</p>
          <div className="space-y-1">
            {recentJobs.map(q => (
              <div key={q.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="text-white/60 truncate">{q.job_subtype ?? q.quote_number ?? 'Quote'}</span>
                <span className="text-white/30 whitespace-nowrap">
                  {q.created_at ? new Date(q.created_at).toLocaleDateString() : ''}
                  {q.grand_total != null ? ` · ${money(Number(q.grand_total))}` : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function VehicleTab({
  vehicle,
  onVehicleSet,
  onNext,
  onCustomerSet,
}: {
  vehicle:       QWVehicle | null
  onVehicleSet:  (v: QWVehicle) => void
  onNext:        () => void
  onCustomerSet: (c: { customerName: string; customerPhone: string; customerId: string | null }) => void
}) {
  const [vin,          setVin]          = useState(vehicle?.vin ?? '')
  const [loading,      setLoading]      = useState(false)
  const [error,        setError]        = useState<string | null>(null)
  const [manual,       setManual]       = useState(false)
  const [showScanner,  setShowScanner]  = useState(false)
  const [manYear,      setManYear]      = useState(vehicle?.year  ?? '')
  const [manMake,      setManMake]      = useState(vehicle?.make  ?? '')
  const [manModel,     setManModel]     = useState(vehicle?.model ?? '')
  const [manEngine,    setManEngine]    = useState(vehicle?.engine ?? '')
  const [recentVehicles, setRecentVehicles] = useState<{ id: string; year: number | null; make: string; model: string; vin: string | null }[]>([])

  useEffect(() => {
    fetch('/api/vehicles?limit=6')
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (d?.vehicles) setRecentVehicles(d.vehicles) })
      .catch(() => {})
  }, [])

  async function decodeVin(vinOverride?: string) {
    const v = (vinOverride ?? vin).trim().toUpperCase()
    if (v.length !== 17) { setError('VIN must be exactly 17 characters.'); return }
    setLoading(true); setError(null)
    try {
      const res  = await fetch(`/api/quickwrench/vin/${v}`)
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Decode failed')
      onVehicleSet(json.vehicle)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unknown error')
    } finally {
      setLoading(false)
    }
  }

  function handleScanResult(scannedVin: string) {
    setShowScanner(false)
    setVin(scannedVin)
    setManual(false)
    decodeVin(scannedVin)
  }

  function applyManual() {
    if (!manYear || !manMake || !manModel) { setError('Year, make and model are required.'); return }
    setError(null)
    onVehicleSet({ vin: '', year: manYear, make: manMake, model: manModel, engine: manEngine || 'N/A' })
  }

  return (
    <div className="space-y-6">
      {showScanner && (
        <VINScanner
          onScan={handleScanResult}
          onCancel={() => setShowScanner(false)}
        />
      )}

      {!manual && (
        <div className="nwi-card">
          <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Enter VIN</p>
          <div className="flex gap-2 flex-wrap sm:flex-nowrap">
            <input
              className="nwi-input flex-1 font-mono tracking-widest uppercase min-w-0"
              placeholder="17-character VIN"
              maxLength={17}
              value={vin}
              onChange={e => setVin(e.target.value.toUpperCase())}
              onKeyDown={e => e.key === 'Enter' && decodeVin()}
            />
            <button
              onClick={() => { setError(null); setShowScanner(true) }}
              className="flex items-center gap-1.5 px-3 py-2 border border-orange/40 hover:border-orange/70 bg-orange/10 hover:bg-orange/20 text-orange text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
              title="Scan VIN barcode with camera"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <circle cx="12" cy="13" r="4"/>
              </svg>
              <span className="hidden xs:inline">Scan</span>
            </button>
            <button
              onClick={() => decodeVin()}
              disabled={loading || vin.length !== 17}
              className="px-4 py-2 bg-orange hover:bg-orange-hover disabled:opacity-40 text-white font-condensed font-bold text-sm rounded-lg transition-colors whitespace-nowrap"
            >
              {loading ? 'Decoding…' : 'Decode'}
            </button>
          </div>
          {error && <p className="text-danger text-xs mt-2">{error}</p>}
          <button
            onClick={() => { setManual(true); setError(null) }}
            className="mt-3 text-white/30 text-xs hover:text-orange transition-colors"
          >
            Enter manually instead →
          </button>
        </div>
      )}

      {manual && (
        <div className="nwi-card border-orange/20">
          <div className="flex items-center justify-between mb-3">
            <p className="text-white/40 text-xs uppercase tracking-widest">Manual Entry</p>
            <button onClick={() => setManual(false)} className="text-white/30 text-xs hover:text-orange transition-colors">
              ← Use VIN
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className="nwi-label">Year</label>
              <input className="nwi-input" placeholder="2019" value={manYear} onChange={e => setManYear(e.target.value)} />
            </div>
            <div>
              <label className="nwi-label">Make</label>
              <input className="nwi-input" placeholder="Ford" value={manMake} onChange={e => setManMake(e.target.value)} />
            </div>
            <div>
              <label className="nwi-label">Model</label>
              <input className="nwi-input" placeholder="F-150" value={manModel} onChange={e => setManModel(e.target.value)} />
            </div>
            <div>
              <label className="nwi-label">Engine <span className="normal-case text-white/20">(opt)</span></label>
              <input className="nwi-input" placeholder="5.0L V8" value={manEngine} onChange={e => setManEngine(e.target.value)} />
            </div>
          </div>
          {error && <p className="text-danger text-xs mt-2">{error}</p>}
          <button
            onClick={applyManual}
            className="mt-4 px-5 py-2 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-sm rounded-lg transition-colors"
          >
            Set Vehicle
          </button>
        </div>
      )}

      {vehicle && (
        <div className="nwi-card border-orange/40 bg-orange/5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-condensed font-bold text-2xl text-white tracking-wide">
                {vehicle.year} {vehicle.make} {vehicle.model}
              </p>
              <p className="text-orange text-sm font-medium mt-0.5">{vehicle.engine}</p>
              {vehicle.trim        && <p className="text-white/40 text-xs mt-1">Trim: {vehicle.trim}</p>}
              {vehicle.driveType   && <p className="text-white/30 text-xs">Drive: {vehicle.driveType}</p>}
              {vehicle.transmissionStyle && <p className="text-white/30 text-xs">Trans: {vehicle.transmissionStyle}</p>}
              {vehicle.vin         && <p className="text-white/20 text-xs mt-1 font-mono">VIN: {vehicle.vin}</p>}
            </div>
            <button
              onClick={onNext}
              className="px-5 py-2.5 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-sm tracking-wide rounded-lg transition-colors whitespace-nowrap flex-shrink-0"
            >
              Select Job →
            </button>
          </div>
        </div>
      )}

      <CustomerEntry onCustomerSet={onCustomerSet} />

      {recentVehicles.length > 0 && (
        <div>
          <p className="text-white/30 text-xs uppercase tracking-widest mb-2">Recent Vehicles from Intel Hub</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {recentVehicles.map(v => (
              <button
                key={v.id}
                onClick={() => onVehicleSet({
                  vin:    v.vin ?? '',
                  year:   String(v.year ?? ''),
                  make:   v.make,
                  model:  v.model,
                  engine: 'N/A',
                })}
                className="nwi-card text-left hover:border-orange/40 hover:bg-orange/5 transition-colors p-3"
              >
                <p className="text-white text-sm font-medium truncate">
                  {[v.year, v.make, v.model].filter(Boolean).join(' ')}
                </p>
                {v.vin && <p className="text-white/25 text-[10px] font-mono truncate">{v.vin}</p>}
              </button>
            ))}
          </div>
        </div>
      )}

      {vehicle && (
        <button
          onClick={onNext}
          className="w-full py-4 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-base tracking-wide rounded-xl transition-colors"
        >
          Continue to Job Type →
        </button>
      )}
    </div>
  )
}

// ─── Tab 2: Job Type (multi-select) ──────────────────────────────────────────

function JobTypeTab({
  selectedJobs,
  onJobToggle,
  onNext,
}: {
  selectedJobs: SelectedJob[]
  onJobToggle:  (j: SelectedJob) => void
  onNext:       () => void
}) {
  const [activeCat, setActiveCat] = useState<string | null>(
    selectedJobs.length > 0 ? selectedJobs[selectedJobs.length - 1].category : null
  )

  const cat = JOB_CATEGORIES.find(c => c.id === activeCat) ?? null
  const totalHours = selectedJobs.reduce((s, j) => s + j.hours, 0)
  const typedCount = selectedJobs.filter(j => j.typed).length

  // C5 (Dec 14, 2026): the job in the tech's own words, no job card - what HD has in
  // its Symptom/Question box. Any number of them per quote. Its steps (or diagnostic
  // procedure) and its hours come from the tech guide; the hours start at the AI
  // range's midpoint, marked ESTIMATED, and the shop's own figure is what bills.
  const [typedText, setTypedText] = useState('')
  const [typedError, setTypedError] = useState<string | null>(null)
  function addTyped() {
    const name = typedText.trim().replace(/\s+/g, ' ')
    if (!name) { setTypedError('Type the job being performed first.'); return }
    const sj: SelectedJob = { category: TYPED_JOB.id, categoryLabel: TYPED_JOB.label, name, hours: 0, typed: true }
    if (selectedJobs.some(s => jobKey(s) === jobKey(sj))) { setTypedError('That job is already on this quote.'); return }
    onJobToggle(sj)
    setTypedText('')
    setTypedError(null)
  }

  return (
    <div className="space-y-4">
      {/* Typed job - plain words, no job card */}
      <div className="nwi-card" data-testid="qw-typed-job">
        <label htmlFor="qw-typed-job-input" className="nwi-label">Type the job being performed</label>
        <div className="flex gap-2">
          <input
            id="qw-typed-job-input"
            value={typedText}
            onChange={e => { setTypedText(e.target.value); setTypedError(null) }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTyped() } }}
            placeholder="e.g. Replace driver side window regulator, or: grinding from front left when braking"
            className="nwi-input flex-1"
            maxLength={300}
          />
          <button type="button" onClick={addTyped}
            className="px-4 rounded-lg bg-orange hover:bg-orange-hover text-white text-sm font-semibold whitespace-nowrap">
            Add job
          </button>
        </div>
        {typedError && <p className="text-danger text-xs mt-1.5">{typedError}</p>}
        <p className="text-white/35 text-[11px] mt-1.5">
          A repair or a symptom, in your own words. The tech guide gives the steps or the diagnostic procedure,
          and the hours as an AI estimate you can change. Add as many as the quote needs.
        </p>
      </div>

      {/* Category grid */}
      <div className="grid grid-cols-3 sm:grid-cols-3 lg:grid-cols-9 gap-2">
        {JOB_CATEGORIES.map(c => {
          const hasSel = selectedJobs.some(j => j.category === c.id)
          return (
            <button
              key={c.id}
              onClick={() => setActiveCat(c.id)}
              className={`
                flex flex-col items-center gap-1.5 p-3 rounded-xl border transition-colors text-center relative
                ${activeCat === c.id
                  ? 'border-orange/60 bg-orange/10 text-orange'
                  : hasSel
                  ? 'border-success/40 bg-success/5 text-success'
                  : 'border-dark-border bg-dark-card text-white/50 hover:border-white/20 hover:text-white'}
              `}
            >
              <CategoryIcon id={c.id} className="w-5 h-5" />
              <span className="text-[10px] font-medium leading-tight">{c.label}</span>
              {hasSel && activeCat !== c.id && (
                <span className="absolute top-1 right-1 w-2.5 h-2.5 bg-success rounded-full" />
              )}
            </button>
          )
        })}
      </div>

      {/* Job list for selected category */}
      {cat && (
        <div className="nwi-card">
          <div className="flex items-center gap-2 mb-3">
            <CategoryIcon id={cat.id} className="w-4 h-4 text-orange" />
            <p className="font-condensed font-bold text-white text-base tracking-wide">
              {cat.label.toUpperCase()}
            </p>
            <span className="text-white/30 text-xs ml-auto">Tap to add / remove</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {cat.jobs.map(j => {
              const sj: SelectedJob = { category: cat.id, categoryLabel: cat.label, name: j.name, hours: j.hours }
              const isSelected = selectedJobs.some(s => jobKey(s) === jobKey(sj))
              return (
                <button
                  key={j.name}
                  onClick={() => onJobToggle(sj)}
                  className={`
                    flex items-center justify-between gap-3 px-4 py-3 rounded-lg border text-left transition-colors
                    ${isSelected
                      ? 'border-orange/60 bg-orange/10'
                      : 'border-dark-border hover:border-white/20 hover:bg-white/3'}
                  `}
                >
                  <span className={`text-sm font-medium ${isSelected ? 'text-orange' : 'text-white'}`}>
                    {j.name}
                  </span>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className="text-white/30 text-xs whitespace-nowrap">{j.hours}h</span>
                    <span className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 transition-colors ${
                      isSelected ? 'bg-orange border-orange' : 'border-white/25 bg-transparent'
                    }`}>
                      {isSelected && (
                        <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" strokeWidth={3} viewBox="0 0 24 24">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Running total + CTA */}
      {selectedJobs.length > 0 && (
        <div className="space-y-3">
          <div className="bg-orange/10 border border-orange/30 rounded-xl px-4 py-3 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-white font-semibold text-sm">
                {selectedJobs.length} job{selectedJobs.length !== 1 ? 's' : ''} selected
              </p>
              <span className="text-orange text-sm font-medium">
                {totalHours.toFixed(1)}h labor{typedCount > 0 ? ` + ${typedCount} typed (hours from the guide)` : ''}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {selectedJobs.map(j => (
                <span
                  key={jobKey(j)}
                  className="flex items-center gap-1 px-2 py-0.5 bg-orange/15 border border-orange/25 rounded-full text-xs text-orange"
                >
                  {j.name}
                  <button
                    onClick={e => { e.stopPropagation(); onJobToggle(j) }}
                    className="text-orange/50 hover:text-orange ml-0.5 leading-none text-sm"
                    aria-label={`Remove ${j.name}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
          <button
            onClick={onNext}
            className="w-full py-4 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-base tracking-wide rounded-xl transition-colors"
          >
            Get Tech Guide + Parts →
          </button>
        </div>
      )}
    </div>
  )
}

// ─── Tech guide content (shared by single and accordion) ─────────────────────

export function TechGuideContent({ guide, job, parts }: { guide: TechGuide; job: SelectedJob; parts: PartWithSuppliers[] }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="nwi-card">
        <p className="text-white/40 text-xs uppercase tracking-widest mb-3" data-testid="qw-guide-steps-heading">
          {guide.kind === 'diagnostic' ? 'Diagnostic Procedure' : 'Repair Steps'}
        </p>
        <ol className="space-y-2">
          {guide.steps.map((step, i) => (
            <li key={i} className="flex gap-3">
              <span className="flex-shrink-0 w-5 h-5 rounded-full bg-orange/15 border border-orange/30 flex items-center justify-center text-orange text-[10px] font-bold mt-0.5">
                {i + 1}
              </span>
              <p className="text-white/70 text-sm leading-relaxed">{step.replace(/^\d+\.\s*/, '')}</p>
            </li>
          ))}
        </ol>
      </div>

      <div className="space-y-4">
        {guide.torque.length > 0 && (
          <div className="nwi-card">
            <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Torque Specs</p>
            <div className="space-y-2">
              {guide.torque.map((ts, i) => (
                <div key={i} className="flex items-start justify-between gap-3 py-1.5 border-b border-dark-border last:border-0">
                  <p className="text-white text-sm">{ts.part}</p>
                  <span className="font-condensed font-bold text-orange text-sm whitespace-nowrap flex-shrink-0">
                    {ts.spec}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {guide.tools.length > 0 && (
          <div className="nwi-card">
            <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Special Tools</p>
            <div className="flex flex-wrap gap-2">
              {guide.tools.map((t, i) => (
                <div key={i} className="bg-dark-input border border-dark-border rounded-lg px-3 py-1.5">
                  <p className="text-white text-xs font-medium">{t}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* PARTS NEEDED (Nov 7) - what used to be its own Parts screen. Names and
            quantities only: no price and no part number, because neither has a source
            (enrichParts drops both). These are the lines the Quote screen opens with,
            cost blank. Inside the page's AI-generated disclaimer, like the rest of it. */}
        {parts.length > 0 && (
          <div className="nwi-card" data-testid="qw-parts-needed">
            <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Parts Needed</p>
            <div className="space-y-1.5">
              {parts.map(p => (
                <div key={p.id} className="flex items-start justify-between gap-3 py-1 border-b border-dark-border last:border-0">
                  <p className="text-white text-sm" data-testid="qw-parts-needed-name">{p.name}</p>
                  <span className="text-white/50 text-xs whitespace-nowrap flex-shrink-0" data-testid="qw-parts-needed-qty">Qty {p.qty}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {guide.warning && (
          <div className="nwi-card border-danger/20 bg-danger/5">
            <p className="text-danger/70 text-xs uppercase tracking-widest mb-2">⚠ Warning</p>
            <p className="text-white/60 text-xs leading-relaxed">• {guide.warning}</p>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Tab 3: Tech Guide ────────────────────────────────────────────────────────

export function TechGuideTab({
  vehicle,
  jobs,
  techGuides,
  partsByJob,
  loading,
  error,
  onRetry,
  onNext,
}: {
  vehicle:    QWVehicle | null
  jobs:       SelectedJob[]
  techGuides: Record<string, TechGuide>
  /** The parts the Quote screen opens with - shown here as Parts Needed. */
  partsByJob: Record<string, PartWithSuppliers[]>
  loading:    boolean
  error:      string | null
  onRetry:    () => void
  onNext:     () => void
}) {
  const [expandedKey, setExpandedKey] = useState<string | null>(
    jobs.length > 0 ? jobKey(jobs[0]) : null
  )

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center justify-center py-16 gap-4">
          <div className="w-12 h-12 border-2 border-orange border-t-transparent rounded-full animate-spin" />
          <p className="text-white/50 text-sm">
            Loading tech guide{jobs.length > 1 ? 's' : ''} for {vehicle?.year} {vehicle?.make} {vehicle?.model}…
          </p>
        </div>
        {/* Safety net — advance to the Quote without waiting for the guide to finish */}
        <button
          onClick={onNext}
          className="w-full py-3 border border-white/15 text-white/70 hover:text-white hover:border-white/30 font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors"
        >
          Skip to Quote →
        </button>
      </div>
    )
  }

  if (error) {
    return (
      <div className="text-center py-16">
        <p className="text-danger text-sm mb-4">{error}</p>
        <div className="flex flex-col items-center gap-3">
          <button
            onClick={onRetry}
            className="px-5 py-2 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-sm rounded-lg transition-colors"
          >
            Try Again
          </button>
          <button
            onClick={onNext}
            className="text-white/50 hover:text-white text-sm underline transition-colors"
          >
            Skip to Quote →
          </button>
        </div>
      </div>
    )
  }

  const loadedJobs = jobs.filter(j => !!techGuides[jobKey(j)])
  if (loadedJobs.length === 0) return null

  // Single-job: flat display (same UX as before)
  if (jobs.length === 1) {
    const j    = jobs[0]
    const guide = techGuides[jobKey(j)]
    if (!guide) return null

    return (
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <p className="text-white/40 text-xs uppercase tracking-widest mb-0.5">
              {vehicle?.year} {vehicle?.make} {vehicle?.model} · {vehicle?.engine}
            </p>
            <h2 className="font-condensed font-bold text-xl text-white tracking-wide">{j.name}</h2>
          </div>
          <span className="bg-white/5 border border-white/10 rounded-full px-3 py-1 text-xs text-white/60">
            {guideHoursLabel(guide)}
          </span>
        </div>

        <TechGuideContent guide={guide} job={j} parts={partsByJob[jobKey(j)] ?? []} />

        <p className="text-white/25 text-[10px] leading-relaxed">
          AI-generated specifications for reference only. Results may omit vehicle-specific steps or torque values. Always verify against OEM service documentation before beginning work. National Wrench Index&#8482; assumes no liability for inaccuracies.
        </p>

        <button
          onClick={onNext}
          className="w-full py-4 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-base tracking-wide rounded-xl transition-colors"
        >
          Build Quote →
        </button>
      </div>
    )
  }

  // Multi-job: accordion
  return (
    <div className="space-y-4">
      <div>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-0.5">
          {vehicle?.year} {vehicle?.make} {vehicle?.model} · {vehicle?.engine}
        </p>
        <h2 className="font-condensed font-bold text-xl text-white tracking-wide">
          {loadedJobs.length} Tech Guide{loadedJobs.length !== 1 ? 's' : ''}
        </h2>
      </div>

      <div className="space-y-2">
        {loadedJobs.map((j, ji) => {
          const key   = jobKey(j)
          const guide = techGuides[key]
          const isExp = expandedKey === key
          return (
            <div key={key} className="nwi-card overflow-hidden">
              <button
                onClick={() => setExpandedKey(isExp ? null : key)}
                className="flex items-center justify-between w-full text-left py-0.5"
              >
                <div className="flex items-center gap-2.5">
                  <span className="w-6 h-6 rounded-full bg-orange/15 border border-orange/30 flex items-center justify-center text-orange text-[10px] font-bold flex-shrink-0">
                    {ji + 1}
                  </span>
                  <p className="font-semibold text-white text-sm">{j.name}</p>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <span className="text-white/30 text-xs">{guideHoursLabel(guide)}</span>
                  <svg
                    className={`w-4 h-4 text-white/40 transition-transform ${isExp ? 'rotate-180' : ''}`}
                    fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </div>
              </button>

              {isExp && (
                <div className="mt-4 pt-4 border-t border-dark-border">
                  <TechGuideContent guide={guide} job={j} parts={partsByJob[jobKey(j)] ?? []} />
                </div>
              )}
            </div>
          )
        })}
      </div>

      <p className="text-white/25 text-[10px] leading-relaxed">
        AI-generated specifications for reference only. Results may omit vehicle-specific steps or torque values. Always verify against OEM service documentation before beginning work. National Wrench Index&#8482; assumes no liability for inaccuracies.
      </p>

      <button
        onClick={onNext}
        className="w-full py-4 bg-orange hover:bg-orange-hover text-white font-condensed font-bold text-base tracking-wide rounded-xl transition-colors"
      >
        Build Quote →
      </button>
    </div>
  )
}

// ─── Tab 4: Quote ─────────────────────────────────────────────────────────────

// A row from the shared repair-items labor library (hd_repair_items).
interface LibItem {
  id: string
  labor_code: string | null
  description: string
  mobile_hours: number | string | null
  /** The top of a ranged card (166). NULL = a single value. */
  mobile_hours_high?: number | string | null
  shop_hours: number | string | null
  is_master: boolean
}

/** The top of a card's field-time range, or null when it is a single value. */
function libHoursHigh(i: LibItem): number | null {
  const lo = libHours(i)
  const n = Number(i.mobile_hours_high)
  return lo != null && i.mobile_hours_high != null && Number.isFinite(n) && n > lo ? n : null
}

/** The hours a pick BILLS: a ranged card's midpoint in tenths, else its field time. */
function libBilledHours(i: LibItem): number | null {
  const lo = libHours(i), hi = libHoursHigh(i)
  return lo != null && hi != null ? tenthsMidpoint(lo, hi) : lo
}

const SUGGESTION_LIMIT = 5

// The hours a pick fills: FIELD (mobile) time only, else null. This used to fall back
// to shop time and then to 1 hour, so a shop-only card or one with no hours at all
// quietly billed a figure nobody chose. Blank is honest: the line says the card has no
// field time and the tech enters the hours.
function libHours(i: LibItem): number | null {
  const n = Number(i.mobile_hours)
  return i.mobile_hours != null && Number.isFinite(n) && n > 0 ? n : null
}

function libShopHours(i: LibItem): number | null {
  const n = Number(i.shop_hours)
  return i.shop_hours != null && Number.isFinite(n) && n > 0 ? n : null
}

const sameName = (a: string, b: string) =>
  a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase()

// What the quote tab remembers about one labor line's link to the library.
interface LineLibraryState {
  picked?: LibItem                                // picked from the library
  saved?:  { code: string | null; description: string } // saved as a new card (once)
  error?:  string
}

// Under each labor line: "From your library, RF-0021" for an unchanged pick, "Saved as
// GN-0005" once saved, or the unticked "Save to my labor library" box. Ticking it saves
// the line once; nothing saves on blur any more, which added a row every time the tech
// clicked away. A shop-only pick also says why its hours are blank.
function LineLibraryControl({
  description, state, onSave,
}: {
  description: string
  state:       LineLibraryState | undefined
  onSave:      () => void
}) {
  const picked = state?.picked
  const pickedUnchanged = picked != null && sameName(description, picked.description)
  const shopOnly = picked != null && libHours(picked) == null
  const shop = picked ? libShopHours(picked) : null
  return (
    <div className="mt-1 space-y-1">
      {shopOnly && (
        <p className="text-[11px]" style={{ color: '#FCD34D' }}>
          {shop != null
            ? `This card has no field time (Shop: ${shop} hr). Enter the hours.`
            : 'This card has no field time. Enter the hours.'}
        </p>
      )}
      {pickedUnchanged ? (
        <p className="text-[11px] text-white/45">
          {picked!.is_master
            ? `From the NWI labor catalog, ${picked!.labor_code ?? 'no code'}`
            : `From your library, ${picked!.labor_code ?? 'no code'}`}
        </p>
      ) : state?.saved ? (
        <p className="text-[11px] text-white/45">{`Saved to your library as ${state.saved.code ?? 'a new card'}`}</p>
      ) : (
        <label className="flex items-center gap-1.5 text-[11px] text-white/45 cursor-pointer">
          <input type="checkbox" checked={false} onChange={e => { if (e.target.checked) onSave() }}
            className="w-3 h-3" style={{ accentColor: '#E85D24' }} />
          Save to my labor library
        </label>
      )}
      {state?.error && <p className="text-[11px]" style={{ color: '#EF4444' }}>{state.error}</p>}
    </div>
  )
}

// Free-text labor description input with library autocomplete. Suggestions come
// from hd_repair_items (description or labor code); picking one fills the description
// and, when the card has field time, the hours. When more match than are shown, the
// list says so.
function LaborDescInput({
  value, placeholder, libItems, onText, onPick,
}: {
  value:       string
  placeholder?: string
  libItems:    LibItem[]
  onText:      (v: string) => void
  onPick:      (item: LibItem) => void
}) {
  const [open, setOpen] = useState(false)
  const term = value.trim().toLowerCase()
  const matching = term
    ? libItems.filter(i => (i.description.toLowerCase().includes(term) || (i.labor_code ?? '').toLowerCase().includes(term))
        && i.description.toLowerCase() !== term)
    : []
  const suggestions = matching.slice(0, SUGGESTION_LIMIT)
  return (
    <div className="relative">
      <input
        value={value}
        placeholder={placeholder}
        onChange={e => { onText(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onBlur={() => { setTimeout(() => setOpen(false), 150) }}
        className="w-full px-2 py-1.5 rounded text-sm text-white outline-none"
        style={{ background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.15)' }}
      />
      {open && suggestions.length > 0 && (
        <div className="absolute z-20 left-0 right-0 mt-1 rounded-lg overflow-hidden shadow-xl" style={{ background: '#12121f', border: '1px solid rgba(255,255,255,0.15)' }}>
          {suggestions.map(s => (
            <button
              key={s.id}
              type="button"
              onMouseDown={e => { e.preventDefault(); onPick(s); setOpen(false) }}
              className="w-full text-left px-3 py-2 text-sm text-white/80 hover:bg-orange/20 hover:text-orange flex items-center justify-between gap-2"
            >
              <span className="truncate">
                {s.labor_code && <span className="font-mono text-[11px] text-white/35 mr-2">{s.labor_code}</span>}
                {s.description}
              </span>
              <span className="text-white/30 text-xs shrink-0">
                {libHours(s) != null ? (libHoursHigh(s) != null ? `${libHours(s)}-${libHoursHigh(s)}h` : `${libHours(s)}h`) : libShopHours(s) != null ? `shop ${libShopHours(s)}h` : 'no hours'}
              </span>
            </button>
          ))}
          {matching.length > suggestions.length && (
            <p className="px-3 py-1.5 text-[11px]" style={{ color: '#F59E0B' }}>
              {`Showing ${suggestions.length} of ${matching.length}. Keep typing to narrow it down.`}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

interface ExtraLaborLine { id: string; description: string; hours: number }

/**
 * A part's markup %, kept in step with its Customer Price. While the box has focus it
 * shows what the tech is typing; every parsable keystroke sets the price. Once focus
 * leaves, it shows the markup the price actually carries. Without the draft, a price
 * rounded to the cent would rewrite "42.5" to "42.51" mid-keystroke.
 */
function PartMarkupInput({ value, disabled, onCommit }: {
  value:    number | null
  disabled: boolean
  onCommit: (pct: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = disabled ? '' : draft ?? (value == null ? '' : String(value))
  return (
    <input
      type="number" step={0.1} min={-100}
      disabled={disabled}
      placeholder={disabled ? '—' : '0'}
      value={shown}
      onFocus={() => setDraft(value == null ? '' : String(value))}
      onBlur={() => setDraft(null)}
      onChange={e => {
        setDraft(e.target.value)
        const n = Number(e.target.value)
        if (e.target.value.trim() !== '' && Number.isFinite(n)) onCommit(n)
      }}
      className="text-right text-xs text-white rounded px-1.5 py-1 outline-none disabled:opacity-40 disabled:cursor-not-allowed"
      style={{ width: 90, background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.15)' }}
    />
  )
}

export function QuoteTab({
  vehicle,
  selectedJobs,
  techGuides,
  partsByJob,
  laborHourOverrides,
  laborDescOverrides,
  partCosts,
  partPriceOverrides,
  onLaborHoursChange,
  onLaborDescChange,
  onPartCostChange,
  onPartPriceChange,
  onPartQtyChange,
  onRemoveJob,
  initialLaborRate,
  initialMarkupPct,
  initialTaxPct,
  initialCustomerName  = '',
  initialCustomerPhone = '',
  customerId           = null,
  initialExemption,
  workOrdersEnabled    = false,
}: {
  vehicle:               QWVehicle | null
  selectedJobs:          SelectedJob[]
  techGuides:            Record<string, TechGuide>
  partsByJob:            Record<string, PartWithSuppliers[]>
  laborHourOverrides:    Record<string, number>
  laborDescOverrides:    Record<string, string>
  partCosts:             Record<string, number>
  partPriceOverrides:    Record<string, number>
  onLaborHoursChange:    (key: string, hours: number) => void
  onLaborDescChange:     (key: string, desc: string) => void
  onPartCostChange:      (id: string, cost: number) => void
  onPartPriceChange:     (id: string, price: number) => void
  /** The line's quantity - seeded from what the parts list says, the tech's to change. */
  onPartQtyChange?:      (id: string, qty: number) => void
  onRemoveJob:           (job: SelectedJob) => void
  /** The shop's defaults (lib/document-defaults), or a loaded quote's own rates. */
  initialLaborRate:      number
  initialMarkupPct:      number
  initialTaxPct:         number
  initialCustomerName?:  string
  initialCustomerPhone?: string
  /** The customer QuickWrench saved to Intel Hub - the quote is attached to them. */
  customerId?:           string | null
  /** A reopened quote's own recorded exemption. Undefined: start from the customer's. */
  initialExemption?:     TaxExemption | null
  workOrdersEnabled?:    boolean
}) {
  // THE TAX EXEMPTION (migration 198). It is set ONCE, on the customer in Intel Hub;
  // this quote starts from it and the tech does nothing. QuickWrench ignored it until
  // Dec 14, 2026 - every QuickWrench quote for an exempt customer was taxed unless the
  // tech zeroed the rate by hand. The box below is the per-document override: a change
  // there is this quote only, never the customer's account.
  const [exDraft, setExDraft] = useState<ExemptionDraft>(() => draftFromExemption(initialExemption ?? null))
  useEffect(() => {
    if (initialExemption !== undefined) return          // a reopened quote keeps its own
    if (!customerId) { setExDraft(draftFromExemption(null)); return }
    let live = true
    fetch(`/api/customers/${customerId}`)
      .then(r => r.json())
      .then(j => { if (live) setExDraft(draftFromExemption(customerExemption(j?.customer))) })
      .catch(() => {})
    return () => { live = false }
  }, [customerId, initialExemption])
  const exemption = exemptionFromDraft(exDraft)

  const [laborRate,     setLaborRate]     = useState(initialLaborRate)
  const [markupPct,     setMarkupPct]     = useState(initialMarkupPct)
  const [taxPct,        setTaxPct]        = useState(initialTaxPct)
  const [customerName,  setCustomerName]  = useState(initialCustomerName)
  const [customerPhone, setCustomerPhone] = useState(initialCustomerPhone)
  const [saving,        setSaving]        = useState(false)
  const [quoteNumber,   setQuoteNumber]   = useState<string | null>(null)
  const [quoteId,       setQuoteId]       = useState<string | null>(null)
  const [woBusy,        setWoBusy]        = useState(false)
  const [woErr,         setWoErr]         = useState<string | null>(null)
  const [savedHash,     setSavedHash]     = useState('')
  const [sendingSms,    setSendingSms]    = useState(false)
  const [smsSent,       setSmsSent]       = useState(false)
  const [error,         setError]         = useState<string | null>(null)
  const [extraLaborLines, setExtraLaborLines] = useState<ExtraLaborLine[]>([])
  const [libItems,      setLibItems]      = useState<LibItem[]>([])

  // Shared labor library (hd_repair_items) for autocomplete. Tolerates 403 for
  // techs without HD access — autocomplete just stays empty.
  const fetchLibItems = useCallback(async () => {
    try {
      const r = await fetch('/api/hd/repair-items')
      const d = await r.json()
      setLibItems(Array.isArray(d.items) ? d.items as LibItem[] : [])
    } catch { /* library optional */ }
  }, [])
  useEffect(() => { fetchLibItems() }, [fetchLibItems])

  // Each labor line's link to the library, by line key (job key or extra line id).
  const [lineLibrary, setLineLibrary] = useState<Record<string, LineLibraryState>>({})
  const patchLine = useCallback((key: string, patch: Partial<LineLibraryState>) =>
    setLineLibrary(m => ({ ...m, [key]: { ...m[key], ...patch } })), [])

  // A pick puts that card on the quote: remember it, and count the use by id (own
  // cards only - the route refuses a catalog row). Never the hours.
  const pickLibraryItem = useCallback((key: string, item: LibItem) => {
    setLineLibrary(m => ({ ...m, [key]: { ...m[key], picked: item, error: undefined } }))
    if (!item.is_master) fetch(`/api/hd/repair-items/${item.id}/used`, { method: 'POST' }).catch(() => { /* library optional */ })
  }, [])

  // Save one line to the library as a NEW card - when its box is ticked, once. The
  // route always inserts; this used to post on every blur and relied on the route to
  // merge by name.
  const saveLaborToLibrary = useCallback(async (key: string, description: string, hours: number) => {
    const d = description.trim()
    if (!d) { patchLine(key, { error: 'Type the labor description first.' }); return }
    if (!(hours > 0)) { patchLine(key, { error: 'Enter the hours first - a card with 0 hours cannot be saved.' }); return }
    try {
      const r = await fetch('/api/hd/repair-items', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ description: d, mobile_hours: hours, source: 'manual', applies_to: 'both', category: 'labor' }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { patchLine(key, { error: j.error ?? 'Could not save to your library.' }); return }
      patchLine(key, { saved: { code: j.item?.labor_code ?? null, description: d }, error: undefined })
      fetchLibItems()
    } catch {
      patchLine(key, { error: 'Could not save to your library.' })
    }
  }, [fetchLibItems, patchLine])

  // Part pricing: cost is what the tech paid the store; customer price is cost
  // marked up, unless the tech manually overrode it.
  const partCostOf = (p: PartWithSuppliers): number => partCosts[p.id] ?? 0
  const getCustomerPrice = (partId: string, cost: number): number =>
    partPriceOverrides[partId] !== undefined ? partPriceOverrides[partId] : cost * (1 + markupPct / 100)
  const getGrossProfit = (partId: string, cost: number): number => getCustomerPrice(partId, cost) - cost
  const customerUnitPrice = (p: PartWithSuppliers): number => getCustomerPrice(p.id, partCostOf(p))

  // Per-part markup is entered as a percent but held as the same per-part customer
  // price (partPriceOverrides) the Customer Price box writes, so nothing new is stored
  // or sent. typedMarkup remembers the percent the tech typed, which keeps "42.5" from
  // displaying as 42.51 after cent rounding. It is used only while that part's price
  // is still exactly what the percent produced. Otherwise the markup comes from the price.
  const [typedMarkup, setTypedMarkup] = useState<Record<string, number>>({})
  const round2 = (n: number) => Math.round(n * 100) / 100
  const priceFromMarkup = (cost: number, pct: number) => Math.max(0, round2(cost * (1 + pct / 100)))
  /** The markup a part carries, or null when it has no cost (a percent of nothing). */
  const partMarkupOf = (p: PartWithSuppliers): number | null => {
    const cost = partCostOf(p)
    if (!(cost > 0)) return null
    const override = partPriceOverrides[p.id]
    if (override === undefined) return markupPct   // no override: the document markup, as before
    const typed = typedMarkup[p.id]
    if (typed !== undefined && priceFromMarkup(cost, typed) === round2(override)) return typed
    return round2((override / cost - 1) * 100)
  }
  const setPartMarkup = (p: PartWithSuppliers, pct: number) => {
    const cost = partCostOf(p)
    if (!(cost > 0)) return
    setTypedMarkup(m => ({ ...m, [p.id]: pct }))
    onPartPriceChange(p.id, priceFromMarkup(cost, pct))
  }

  // Per-job breakdowns — hours, description + part prices honor Quote-tab edits.
  const jobBreakdowns = selectedJobs.map(j => {
    const key        = jobKey(j)
    const guide      = techGuides[key]
    // The guide's hours when it gave some; a guide with no figure (0) leaves the job's
    // own hours - a catalog job's card hours, a typed job's 0 for the tech to fill.
    const guideHrs   = guide && guide.hours > 0 ? guide.hours : null
    const laborHrs   = laborHourOverrides[key] ?? guideHrs ?? j.hours
    // ESTIMATED: the AI range the line started from, wherever the hours came from the AI
    // (a DTC result's range, or the tech guide's). The shop's typed figure is what bills;
    // the range stays beside it, and both are recorded at save (lib/labor-adjustments).
    const estimate   = j.labor_estimate ?? (guideHrs !== null ? guide?.labor_estimate ?? null : null)
    const desc       = laborDescOverrides[key] ?? j.name
    const jParts     = (partsByJob[key] ?? []).filter(p => p.included)
    const partsRev   = jParts.reduce((s, p) => s + customerUnitPrice(p) * p.qty, 0)
    const laborTotal = laborHrs * laborRate
    const subtotal   = partsRev + laborTotal
    return { j, key, desc, laborHrs, estimate, jParts, partsRev, laborTotal, subtotal }
  })

  // The shop's settings, the same answer the New Quote form reads (lib/document-defaults).
  const { defaults: docDefaults, loaded: defaultsLoaded } = useDocumentDefaults()
  const [travelHours,  setTravelHours]  = useState(0)
  const [mileageMiles, setMileageMiles] = useState(0)
  // The service call fee, seeded from Settings once they land, then the tech's to change.
  const [callFee, setCallFee] = useState<number | null>(null)
  useEffect(() => {
    if (defaultsLoaded && callFee === null) setCallFee(newDocumentServiceCall(docDefaults)?.fee ?? 0)
  }, [defaultsLoaded, docDefaults, callFee])
  const showCall = docDefaults.serviceCallAvailable && (docDefaults.serviceCall.bill || (callFee ?? 0) > 0)
  const allIncludedParts = selectedJobs.flatMap(j => (partsByJob[jobKey(j)] ?? []).filter(p => p.included))
  const hasUnpricedParts = allIncludedParts.some(p => !partCosts[p.id] || partCosts[p.id] <= 0)

  const extraLaborHours = extraLaborLines.reduce((s, l) => s + l.hours, 0)

  const totalLaborHours = jobBreakdowns.reduce((s, b) => s + b.laborHrs,   0) + extraLaborHours

  // THE QUOTE'S MONEY, from the one shared calculator (lib/quickwrench-money ->
  // lib/document-money): shop supplies on the marked-up parts, drive time and mileage
  // per the billing method picker, the service call fee taxed per its setting, the tax
  // split into a parts and a labor bucket. The save route prices the same inputs the
  // same way under the same settings, so what is stored is what is on screen. This used
  // to total parts + labor + tax here, with none of the extras, and the route stored it.
  const qwJobs: QwJob[] = jobBreakdowns.map(b => ({
    subtype: b.desc, labor_hours: b.laborHrs, labor_estimate: b.estimate,
    parts: b.jParts.map(p => ({ name: p.name, qty: p.qty, unit_cost: partCostOf(p), unit_price: customerUnitPrice(p) })),
  }))
  const qwExtraLabor = extraLaborLines
    .filter(l => l.description.trim() || l.hours > 0)
    .map(l => ({ description: l.description.trim() || 'Additional labor', hours: l.hours }))
  const { money: docMoney } = quickwrenchMoney({
    jobs: qwJobs, extraLabor: qwExtraLabor, laborRate, markupPct, taxPct,
    // The exemption applied per bucket to the settings it is priced under (lib/tax-exemption).
    taxSettings: defaultsLoaded ? exemptSettings(docDefaults.taxSettings, exemption, null, docDefaults.taxSettings) : null,
    defaults: docDefaults, travelHours, mileageMiles, serviceCallFee: callFee ?? 0,
  })

  function addExtraLabor() {
    setExtraLaborLines(prev => [...prev, { id: crypto.randomUUID(), description: '', hours: 1 }])
  }
  function updateExtraLabor(id: string, patch: Partial<ExtraLaborLine>) {
    setExtraLaborLines(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l))
  }
  function removeExtraLabor(id: string) {
    setExtraLaborLines(prev => prev.filter(l => l.id !== id))
  }

  const quoteHash = [laborRate, markupPct, taxPct, travelHours, mileageMiles, callFee ?? 0,
    JSON.stringify(laborHourOverrides), JSON.stringify(laborDescOverrides),
    JSON.stringify(extraLaborLines), JSON.stringify(partCosts), JSON.stringify(partPriceOverrides), JSON.stringify(exemption),
    ...selectedJobs.map(j => {
      const key = jobKey(j)
      return (partsByJob[key] ?? []).filter(p => p.included)
        .map(p => `${p.id}:${p.qty}`).join(',')
    })
  ].join(':')
  const isSaved = !!quoteNumber && savedHash === quoteHash

  async function save(sendSms: boolean, saveQuote: boolean) {
    if (!vehicle || selectedJobs.length === 0) return
    if (sendSms && !customerPhone) { setError('Enter customer phone to send SMS.'); return }
    // Priced under the shop's settings; saving before they land would price without them.
    if (!defaultsLoaded) { setError('Your shop settings are still loading. Try again in a moment.'); return }
    if (exemptionDraftError(exDraft)) { setError(exemptionDraftError(exDraft)); return }
    setError(null)
    if (sendSms) { setSendingSms(true) } else { setSaving(true) }

    try {
      const jobsPayload: MultiJobEntry[] = jobBreakdowns.map(b => ({
        id:          b.key,
        category:    b.j.category,
        subtype:     b.desc,          // tech-edited description
        labor_hours: b.laborHrs,      // tech-edited hours
        labor_estimate: b.estimate,   // the AI range they started from, if any
        labor_rate:  laborRate,
        parts:       b.jParts.map(p => ({
          name:       p.name,
          qty:        p.qty,
          unit_cost:  Math.round(partCostOf(p) * 100) / 100,          // store cost (COGS)
          unit_price: Math.round(customerUnitPrice(p) * 100) / 100,   // customer price
        })),
        notes: '',
      }))

      const extraLaborPayload = qwExtraLabor

      const allParts = selectedJobs.flatMap(j => partsByJob[jobKey(j)] ?? [])

      const res  = await fetch('/api/quickwrench/quote', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          vehicle,
          job: {
            category:      selectedJobs[0].category,
            categoryLabel: selectedJobs[0].categoryLabel,
            name:          selectedJobs[0].name,
            hours:         jobsPayload[0].labor_hours,
          },
          jobs:           jobsPayload,
          extra_labor:    extraLaborPayload,
          parts:          allParts,
          // What the tech typed. The route prices it (lib/quickwrench-money) under the
          // shop's settings - no total is sent, so none can be stored wrong.
          labor_hours:    totalLaborHours,
          labor_rate:     laborRate,
          markup_percent: markupPct,
          tax_percent:    taxPct,
          // Only when exempt: the route prices and stores it (migration 198).
          ...(exemption ? { tax_exemption: exemption } : {}),
          travel_hours:   travelHours,
          mileage_miles:  mileageMiles,
          service_call_fee: callFee ?? 0,
          customer_id:    customerId,
          customer_name:  customerName,
          customer_phone: customerPhone,
          send_sms:       sendSms,
          save_quote:     saveQuote,
        }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Save failed')
      if (sendSms) setSmsSent(true)
      if (json.quoteNumber) {
        setQuoteNumber(json.quoteNumber)
        setQuoteId(json.quoteId ?? null)
        setSavedHash(quoteHash)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unknown error')
    } finally {
      setSaving(false)
      setSendingSms(false)
    }
  }

  const vehicleLabel = [vehicle?.year, vehicle?.make, vehicle?.model].filter(Boolean).join(' ')
  const isMultiJob   = selectedJobs.length > 1

  return (
    <div className="space-y-5">
      {/* Vehicle + job summary */}
      <div className="nwi-card border-orange/20 bg-orange/5">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex-1 min-w-0">
            <p className="text-white/40 text-xs uppercase tracking-widest">Quote Summary</p>
            <p className="font-condensed font-bold text-xl text-white tracking-wide">{vehicleLabel}</p>
            {isMultiJob ? (
              <div className="flex flex-wrap gap-1 mt-1">
                {selectedJobs.map(j => (
                  <span key={jobKey(j)} className="text-xs text-orange bg-orange/10 border border-orange/20 rounded-full px-2 py-0.5">
                    {j.name}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-orange text-sm">{selectedJobs[0]?.name}</p>
            )}
          </div>
          {smsSent && (
            <span className="ml-auto bg-blue/15 border border-blue/30 text-blue-light text-xs rounded-full px-3 py-1 font-semibold">
              ✓ SMS Sent
            </span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Rate controls */}
        <div className="nwi-card space-y-3">
          <p className="text-white/40 text-xs uppercase tracking-widest">Pricing Settings</p>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="nwi-label">Labor Rate/hr</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">$</span>
                <input
                  type="number" min={0} step={5}
                  className="nwi-input pl-7"
                  value={laborRate}
                  onChange={e => setLaborRate(Number(e.target.value) || 0)}
                />
              </div>
            </div>
            <div>
              <label className="nwi-label">Parts Markup</label>
              <div className="relative">
                <input
                  type="number" min={0} step={5}
                  className="nwi-input pr-7"
                  value={markupPct}
                  onChange={e => setMarkupPct(Number(e.target.value) || 0)}
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">%</span>
              </div>
            </div>
            <div>
              <label className="nwi-label">Tax Rate</label>
              <div className="relative">
                <input
                  type="number" min={0} step={0.25}
                  className="nwi-input pr-7"
                  value={taxPct}
                  onChange={e => setTaxPct(Number(e.target.value) || 0)}
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">%</span>
              </div>
            </div>
          </div>

          {/* Starts from the customer's exemption in Intel Hub ("From the customer");
              a change here is this quote only. */}
          <div className="pt-2">
            <TaxExemptionField value={exDraft} onChange={setExDraft} disabled={saving || sendingSms} testId="qw-tax-exemption" />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
            <div>
              <label className="nwi-label">Customer Name <span className="normal-case text-white/20">(opt)</span></label>
              <input className="nwi-input" placeholder="John Smith" value={customerName} onChange={e => setCustomerName(e.target.value)} />
            </div>
            <div>
              <label className="nwi-label">Customer Phone <span className="normal-case text-white/20">(for SMS)</span></label>
              <input className="nwi-input" type="tel" placeholder="+1 (555) 000-0000" value={customerPhone} onChange={e => setCustomerPhone(e.target.value)} />
            </div>
          </div>
        </div>

        {/* Quote breakdown */}
        <div className="nwi-card">
          <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Quote Breakdown</p>

          {/* Per-job blocks — parts (read-only) + editable labor description & hours */}
          <div className="space-y-3 mb-3">
            {jobBreakdowns.map(b => (
              <div key={b.key} className="border border-white/8 rounded-lg overflow-hidden">
                <div className="flex items-center gap-2 px-3 py-2 bg-white/3">
                  <div className="flex-1 min-w-0">
                    <LaborDescInput
                      value={b.desc}
                      libItems={libItems}
                      onText={v => onLaborDescChange(b.key, v)}
                      onPick={item => {
                        onLaborDescChange(b.key, item.description)
                        // No field time: the hours go blank (0), never a guessed figure.
                        onLaborHoursChange(b.key, libBilledHours(item) ?? 0)
                        pickLibraryItem(b.key, item)
                      }}
                    />
                    <LineLibraryControl description={b.desc} state={lineLibrary[b.key]}
                      onSave={() => saveLaborToLibrary(b.key, b.desc, b.laborHrs)} />
                  </div>
                  <span className="text-orange font-bold text-xs whitespace-nowrap">{fmt(b.subtotal)}</span>
                  <button type="button" onClick={() => onRemoveJob(b.j)} aria-label="Remove job" className="text-white/30 hover:text-danger text-lg leading-none flex-shrink-0">×</button>
                </div>
                <div className="px-3 py-2 space-y-2">
                  {b.jParts.map(p => {
                    const cost = partCostOf(p)
                    const custPrice = customerUnitPrice(p)
                    return (
                      <div key={p.id} className="rounded-lg p-2" style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid rgba(255,255,255,0.06)' }}>
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <span className="text-white/70 text-xs break-words min-w-0 flex-1" title={p.name}>{p.qty > 1 ? `${p.qty}× ` : ''}{shortPartLabel(p.name)}</span>
                          <span className="text-white/60 text-xs whitespace-nowrap">{fmt(custPrice * p.qty)}</span>
                        </div>
                        {onPartQtyChange && (
                          <div className="flex items-center gap-2 mb-1">
                            <label className="text-white/30 text-[10px] w-28 flex-shrink-0">Qty</label>
                            <span className="text-white/30 text-xs invisible">$</span>
                            {/* Seeded from the parts list ("Qty 6" -> 6), never locked: the line
                                total is this times the price, and the tech changes it here. */}
                            <input
                              type="number" min={0.01} step="any" data-testid="qw-quote-part-qty"
                              defaultValue={p.qty}
                              onChange={e => { const n = Number(e.target.value); if (Number.isFinite(n) && n > 0) onPartQtyChange(p.id, n) }}
                              onBlur={e => { const n = Number(e.target.value); if (!(Number.isFinite(n) && n > 0)) e.target.value = String(p.qty) }}
                              className="text-right text-xs text-white rounded px-1.5 py-1 outline-none"
                              style={{ width: 90, background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.15)' }}
                            />
                          </div>
                        )}
                        <div className="flex items-center gap-2">
                          <label className="text-white/30 text-[10px] w-28 flex-shrink-0">Cost (from store)</label>
                          <span className="text-white/30 text-xs">$</span>
                          <input
                            type="number" min={0} step={0.01} placeholder="Store cost"
                            value={partCosts[p.id] ?? ''}
                            onChange={e => onPartCostChange(p.id, Number(e.target.value) || 0)}
                            className="text-right text-xs text-white rounded px-1.5 py-1 outline-none"
                            style={{ width: 90, background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.15)' }}
                          />
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                          <label className="text-white/30 text-[10px] w-28 flex-shrink-0">Markup %</label>
                          <span className="text-white/30 text-xs invisible">$</span>
                          <PartMarkupInput
                            value={partMarkupOf(p)}
                            disabled={!(cost > 0)}
                            onCommit={pct => setPartMarkup(p, pct)}
                          />
                          {!(cost > 0) && <span className="text-white/30 text-[10px]">Enter a cost first</span>}
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                          <label className="text-white/40 text-[10px] w-28 flex-shrink-0">Customer Price</label>
                          <span className="text-white/30 text-xs">$</span>
                          <input
                            type="number" min={0} step={0.01} placeholder="0.00"
                            value={custPrice > 0 ? Math.round(custPrice * 100) / 100 : ''}
                            onChange={e => onPartPriceChange(p.id, Number(e.target.value) || 0)}
                            className="text-right text-xs rounded px-1.5 py-1 outline-none"
                            style={{ width: 90, background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.25)', color: '#fff', fontWeight: 600 }}
                          />
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                          <span className="text-white/25 text-[10px] w-28 flex-shrink-0">Profit</span>
                          <span className="text-white/45 text-xs">{fmt(getGrossProfit(p.id, cost))}</span>
                        </div>
                      </div>
                    )
                  })}
                  {/* Editable labor hours */}
                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/5">
                    <div className="flex items-center gap-1.5">
                      <span className="text-white/50 text-xs">Labor</span>
                      <input
                        type="number" min={0.1} step={0.1}
                        value={b.laborHrs || ''}
                        placeholder="hrs"
                        onChange={e => onLaborHoursChange(b.key, Number(e.target.value) || 0)}
                        className="text-right text-xs text-white rounded px-1.5 py-1 outline-none"
                        style={{ width: 60, background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.15)' }}
                      />
                      <span className="text-white/30 text-xs">h × {fmt(laborRate)}/hr</span>
                      {/* An AI range: say where the number came from. ESTIMATED until the tech's
                          own figure replaces it on the closed work order (lib/labor-estimate). */}
                      {b.estimate && (
                        <span data-testid="qw-labor-estimate" className="text-amber-300/80 text-[10px] uppercase tracking-wide">
                          {estimateLabel(b.estimate)}
                          {Math.abs(b.laborHrs - b.estimate.suggested) > 0.001 && ` - AI suggested ${b.estimate.suggested}h, yours bills`}
                        </span>
                      )}
                    </div>
                    <span className="text-white/70 text-xs whitespace-nowrap">{fmt(b.laborTotal)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Extra custom labor lines */}
          <div className="space-y-2 mb-3">
            {extraLaborLines.map(line => (
              <div key={line.id} className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <LaborDescInput
                    value={line.description}
                    placeholder="e.g. Diagnostic Fee, Shop Supplies, Road Call Fee"
                    libItems={libItems}
                    onText={v => updateExtraLabor(line.id, { description: v })}
                    onPick={item => {
                      // No field time: the hours go blank (0), never a guessed figure.
                      updateExtraLabor(line.id, { description: item.description, hours: libBilledHours(item) ?? 0 })
                      pickLibraryItem(line.id, item)
                    }}
                  />
                  <LineLibraryControl description={line.description} state={lineLibrary[line.id]}
                    onSave={() => saveLaborToLibrary(line.id, line.description, line.hours)} />
                </div>
                <input
                  type="number" min={0} step={0.1}
                  value={line.hours || ''}
                  placeholder="hrs"
                  onChange={e => updateExtraLabor(line.id, { hours: Number(e.target.value) || 0 })}
                  className="text-right text-xs text-white rounded px-1.5 py-1 outline-none"
                  style={{ width: 60, background: '#1a1a2e', border: '1px solid rgba(255,255,255,0.15)' }}
                />
                <span className="text-white/70 text-xs whitespace-nowrap" style={{ width: 64, textAlign: 'right' }}>{fmt(line.hours * laborRate)}</span>
                <button type="button" onClick={() => removeExtraLabor(line.id)} aria-label="Remove labor line" className="text-white/30 hover:text-danger text-lg leading-none flex-shrink-0">×</button>
              </div>
            ))}
            <button type="button" onClick={addExtraLabor} className="text-orange/90 hover:text-orange text-xs font-semibold">
              + Add Labor Line
            </button>
          </div>

          {/* Drive time, mileage and the service call fee, per the shop's billing method
              picker - the inputs the New Quote form shows, read from the same settings. */}
          <div className="space-y-2 pt-2 border-t border-dark-border">
            <ExtrasInputs
              settings={docDefaults.extras}
              loaded={defaultsLoaded}
              travelHours={travelHours}
              mileageMiles={mileageMiles}
              onTravelHours={setTravelHours}
              onMileageMiles={setMileageMiles}
              laborRate={laborRate}
            />
            {showCall && (
              <ServiceCallField fee={callFee ?? 0} tax={docDefaults.serviceCall.tax} taxFrom="settings" loaded={defaultsLoaded} onFee={setCallFee} />
            )}
          </div>

          {/* The shared rows (lib/document-totals): the same rows this quote prints in the
              quote editor and on the work order made from it - shop supplies, drive time,
              mileage and the service call fee inside the subtotal, tax one row per bucket.
              This printed one combined "Tax (x%)" line and no extras at all. */}
          <div className="pt-3 mt-2 border-t border-dark-border">
            <DocumentTotals money={docMoney} markupText={`${markupPct}%`} laborHours={totalLaborHours} taxPct={taxPct}
              mixedMarkup={allIncludedParts.some(p => { const pm = partMarkupOf(p); return pm !== null && pm !== markupPct })} />
          </div>
        </div>
      </div>

      {/* Incomplete-quote warning */}
      {hasUnpricedParts && (
        <div className="px-4 py-3 rounded-lg text-sm" style={{ background: '#2a1f00', border: '1px solid #6b4c00', color: '#FCD34D' }}>
          ⚠ Some parts have no price entered. Add prices before sending to customer.
        </div>
      )}

      {error && <div className="alert-error">{error}</div>}

      {isSaved && quoteNumber && (
        <div className="flex items-center gap-3 px-4 py-3 rounded-lg border border-success/30 bg-success/8">
          <svg className="w-4 h-4 text-success flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <div className="flex-1 min-w-0">
            <p className="text-success text-sm font-semibold">
              Quote saved — <span className="font-mono">{quoteNumber}</span>
            </p>
            <p className="text-white/40 text-xs mt-0.5">Modify the quote and save again to create a new version.</p>
          </div>
          <a
            href={`/financials?tab=quotes${quoteId ? `&quote=${quoteId}` : ''}`}
            className="flex-shrink-0 text-xs font-semibold text-blue-light hover:underline whitespace-nowrap"
          >
            View in Financials &rsaquo; Quotes →
          </a>
        </div>
      )}

      {/* Convert to Work Order — only once the quote exists, because the work order
          copies its money from the quote row server-side. Same feature gate as the
          nav item, so a business without it never sees the path. */}
      {workOrdersEnabled && isSaved && quoteId && (
        <button
          onClick={async () => {
            setWoBusy(true)
            try {
              const res  = await fetch(`/api/quotes/${quoteId}/to-work-order`, { method: 'POST' })
              const json = await res.json()
              // 409 carries the existing work order, so a second click lands on it
              // instead of reporting an error the tech cannot act on.
              if (!res.ok && !json.work_order_id) throw new Error(json.error ?? 'Could not create work order')
              window.location.href = `/work-orders/${json.work_order_id}`
            } catch (e) {
              setWoErr(e instanceof Error ? e.message : 'Could not create work order')
              setWoBusy(false)
            }
          }}
          disabled={woBusy}
          className="flex items-center gap-2 px-5 py-2.5 border border-white/15 hover:border-white/30 text-white/70 hover:text-white text-sm font-semibold rounded-lg transition-colors disabled:opacity-50"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="8" y1="13" x2="16" y2="13" />
            <line x1="8" y1="17" x2="13" y2="17" />
          </svg>
          {woBusy ? 'Opening…' : 'Convert to Work Order'}
        </button>
      )}

      {woErr && <div className="alert-error">{woErr}</div>}

      <div className="flex flex-wrap gap-3">
        <button
          onClick={() => save(false, true)}
          disabled={saving || isSaved}
          className="flex items-center gap-2 px-5 py-2.5 bg-orange hover:bg-orange-hover disabled:opacity-50 text-white font-condensed font-bold text-sm tracking-wide rounded-lg transition-colors"
        >
          {saving ? (
            <>
              <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              Saving…
            </>
          ) : isSaved ? (
            <>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              Saved ✓
            </>
          ) : (
            <>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
                <polyline points="17 21 17 13 7 13 7 21"/>
                <polyline points="7 3 7 8 15 8"/>
              </svg>
              Save as Quote
            </>
          )}
        </button>

        <button
          onClick={() => {
            if (hasUnpricedParts && !window.confirm('Some parts have $0.00 price. Send anyway?')) return
            save(true, true)
          }}
          disabled={sendingSms || smsSent || !customerPhone}
          className="flex items-center gap-2 px-5 py-2.5 bg-blue hover:bg-blue-hover disabled:opacity-50 text-white font-condensed font-bold text-sm tracking-wide rounded-lg transition-colors"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          {sendingSms ? 'Sending…' : smsSent ? '✓ SMS Sent' : 'Text Quote to Customer'}
        </button>
      </div>

      {!customerPhone && (
        <p className="text-white/30 text-xs">Add a customer phone number above to enable SMS.</p>
      )}
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

const TABS = [
  { label: 'Vehicle',    short: '1' },
  { label: 'Job Type',   short: '2' },
  { label: 'Tech Guide', short: '3' },
  { label: 'Quote',      short: '4' },
]

interface LoadedQuoteDefaults {
  laborRate:    number
  markupPct:    number
  taxPct:       number
  customerName: string
  customerPhone: string
  /** The quote's own recorded exemption (198): it wins over the customer's current one. */
  exemption:    TaxExemption | null
}

export default function QuickWrenchClient({
  loadQuoteId,
  defaultLaborRate,
  defaultMarkupPct,
  defaultTaxPct,
  workOrdersEnabled = false,
}: {
  loadQuoteId?:      string
  /** The shop's defaults, through lib/document-defaults. No literal fallback: an unset rate is 0. */
  defaultLaborRate: number
  defaultMarkupPct: number
  defaultTaxPct:    number
  workOrdersEnabled?: boolean
}) {
  const [activeTab,     setActiveTab]     = useState(0)
  const [vehicle,       setVehicle]       = useState<QWVehicle | null>(null)
  const [selectedJobs,  setSelectedJobs]  = useState<SelectedJob[]>([])
  const [techGuides,    setTechGuides]    = useState<Record<string, TechGuide>>({})
  const [guidesLoading, setGuidesLoading] = useState(false)
  const [guidesError,   setGuidesError]   = useState<string | null>(null)
  const [partsByJob,    setPartsByJob]    = useState<Record<string, PartWithSuppliers[]>>({})
  // Per-job labor edits on the Quote tab (keyed by jobKey).
  const [laborHourOverrides, setLaborHourOverrides] = useState<Record<string, number>>({})
  const [laborDescOverrides, setLaborDescOverrides] = useState<Record<string, string>>({})
  // Per-part pricing edits on the Quote tab (keyed by part id).
  const [partCosts, setPartCosts] = useState<Record<string, number>>({})            // store cost (COGS)
  const [partPriceOverrides, setPartPriceOverrides] = useState<Record<string, number>>({}) // manual customer-price override
  // True after a quote was reopened via ?loadQuoteId — shows a banner on Job Type.
  const [quoteRestored, setQuoteRestored] = useState(false)
  // Customer captured on the Vehicle tab (pre-fills the Quote tab Step 5 fields).
  const [customer, setCustomer] = useState<{ name: string; phone: string; id: string | null }>({ name: '', phone: '', id: null })
  const [quoteDefaults, setQuoteDefaults] = useState<LoadedQuoteDefaults | null>(null)
  const loadedQuoteRef = useRef<string | null>(null)

  const loadAllTechGuides = useCallback(async (v: QWVehicle, jobs: SelectedJob[]) => {
    setGuidesLoading(true)
    setGuidesError(null)
    try {
      const results = await Promise.all(
        jobs.map(async j => {
          const res  = await fetch('/api/quickwrench/tech-guide', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ vehicle: v, job: j }),
          })
          const json = await res.json()
          if (!res.ok) throw new Error(json.error ?? 'Failed to load tech guide')
          const k = jobKey(j)
          return { key: k, guide: json.guide as TechGuide, parts: enrichParts(json.guide.parts ?? [], k) }
        })
      )
      setTechGuides(prev => {
        const next = { ...prev }
        for (const r of results) next[r.key] = r.guide
        return next
      })
      setPartsByJob(prev => {
        const next = { ...prev }
        for (const r of results) {
          // Don't overwrite parts that were manually set (e.g. by handleFindTires)
          if (!prev[r.key] || prev[r.key].length === 0) next[r.key] = r.parts
        }
        return next
      })
    } catch (e) {
      setGuidesError(e instanceof Error ? e.message : 'Unknown error')
    } finally {
      setGuidesLoading(false)
    }
  }, [])

  // Pre-fill all steps when navigated here with ?loadQuoteId=
  useEffect(() => {
    if (!loadQuoteId || loadedQuoteRef.current === loadQuoteId) return
    loadedQuoteRef.current = loadQuoteId

    fetch(`/api/quotes/${loadQuoteId}`)
      .then(r => r.ok ? r.json() : null)
      .then(json => {
        const q = json?.quote
        if (!q) return

        // Step 1: Vehicle — restore engine from the saved quote (migration 072).
        if (q.vehicle) {
          setVehicle({
            vin:    q.vehicle.vin  ?? '',
            year:   String(q.vehicle.year ?? ''),
            make:   q.vehicle.make,
            model:  q.vehicle.model,
            engine: q.vehicle_engine ?? 'N/A',
          })
        }

        // Multi-job restore from jobs[] JSONB
        if (Array.isArray(q.jobs) && q.jobs.length > 0) {
          const restoredJobs: SelectedJob[] = []
          const restoredParts: Record<string, PartWithSuppliers[]> = {}
          const restoredCosts: Record<string, number> = {}
          const restoredPriceOverrides: Record<string, number> = {}
          // Its own recorded markup, never an invented one (markupOnReopen's rule).
          const markup = (q.parts_markup_percent ?? 0) / 100

          for (const entry of q.jobs as MultiJobEntry[]) {
            const matchedCat = JOB_CATEGORIES.find(c => c.id === entry.category)
            const sj: SelectedJob = {
              category:      entry.category,
              categoryLabel: matchedCat?.label ?? (entry.category === TYPED_JOB.id ? TYPED_JOB.label : entry.category),
              ...(entry.category === TYPED_JOB.id ? { typed: true } : {}),
              name:          entry.subtype,
              hours:         entry.labor_hours ?? 1,
              // A reopened quote keeps the ESTIMATED mark its hours were saved with.
              labor_estimate: readLaborEstimate(entry.labor_estimate),
            }
            restoredJobs.push(sj)
            const key = jobKey(sj)
            restoredParts[key] = entry.parts.map((p, idx) => {
              const id = `loaded-${key}-${idx}`
              // Restore the exact cost + customer price the tech entered.
              restoredCosts[id] = p.unit_cost
              const autoPrice = Math.round(p.unit_cost * (1 + markup) * 100) / 100
              if (p.unit_price != null && Math.abs(p.unit_price - autoPrice) > 0.005) {
                restoredPriceOverrides[id] = p.unit_price
              }
              return {
                id,
                name:             p.name,
                part_number_hint: '',
                qty:              p.qty,
                price_estimate:   p.unit_cost,
                included:         true,
                selected_supplier: 'custom' as Supplier,
                custom_price:      p.unit_cost,
              }
            })
          }

          setSelectedJobs(restoredJobs)
          setPartsByJob(restoredParts)
          setPartCosts(restoredCosts)
          setPartPriceOverrides(restoredPriceOverrides)
          setQuoteDefaults({
            laborRate:     q.labor_rate          ?? 0,
            markupPct:     q.parts_markup_percent ?? 0,
            taxPct:        q.tax_percent          ?? 0,
            customerName:  q.customer ? `${q.customer.first_name} ${q.customer.last_name}`.trim() : '',
            customerPhone: q.customer?.phone ?? '',
            exemption:     parseExemption(q.tax_exemption),
          })
          setTechGuides({})
          setGuidesError(null)
          setCustomer({
            name:  q.customer ? `${q.customer.first_name} ${q.customer.last_name}`.trim() : '',
            phone: q.customer?.phone ?? '',
            id:    q.customer_id ?? q.customer?.id ?? null,
          })
          // Land on Job Type so the tech can add more services before reviewing.
          setQuoteRestored(true)
          setActiveTab(1)
          return
        }

        // Legacy single-job restore from line_items
        let matchedJob: SelectedJob | null = null
        if (q.job_category || q.job_subtype) {
          for (const cat of JOB_CATEGORIES) {
            if (
              cat.label.toLowerCase() === q.job_category?.toLowerCase() ||
              cat.id === q.job_category?.toLowerCase().replace(/[\s&]+/g, '_')
            ) {
              const matchJob = cat.jobs.find(j => j.name === q.job_subtype)
              if (matchJob) {
                matchedJob = { category: cat.id, categoryLabel: cat.label, name: matchJob.name, hours: matchJob.hours }
              }
              break
            }
          }
          if (!matchedJob && q.job_subtype) {
            matchedJob = {
              category:      q.job_category ?? 'diagnostics',
              categoryLabel: q.job_category ?? 'Service',
              name:          q.job_subtype,
              hours:         q.labor_hours ?? 1,
            }
          }
        }
        if (matchedJob) setSelectedJobs([matchedJob])

        const partItems = (q.line_items ?? []).filter(
          (li: { description: string }) => !/^labor/i.test(li.description ?? '')
        )
        if (partItems.length > 0 && matchedJob) {
          const markup = (q.parts_markup_percent ?? 0) / 100
          const restoredCosts: Record<string, number> = {}
          const restoredPriceOverrides: Record<string, number> = {}
          const loadedParts: PartWithSuppliers[] = partItems.map(
            (li: { description: string; quantity: number; unit_price: number; unit_cost?: number }, i: number) => {
              const id = `loaded-${i}-${Date.now()}`
              // Prefer the stored cost; fall back to reverse-deriving it from price.
              const cost = li.unit_cost != null ? li.unit_cost : (markup > 0 ? li.unit_price / (1 + markup) : li.unit_price)
              restoredCosts[id] = Math.round(cost * 100) / 100
              const autoPrice = Math.round(cost * (1 + markup) * 100) / 100
              if (li.unit_price != null && Math.abs(li.unit_price - autoPrice) > 0.005) {
                restoredPriceOverrides[id] = li.unit_price
              }
              return {
                id,
                name:             li.description,
                part_number_hint: '',
                qty:              li.quantity,
                price_estimate:   cost,
                included:         true,
                selected_supplier: 'custom' as Supplier,
                custom_price:      cost,
              }
            }
          )
          setPartsByJob({ [jobKey(matchedJob)]: loadedParts })
          setPartCosts(restoredCosts)
          setPartPriceOverrides(restoredPriceOverrides)
        }

        setQuoteDefaults({
          laborRate:     q.labor_rate          ?? 0,
          markupPct:     q.parts_markup_percent ?? 0,
          taxPct:        q.tax_percent          ?? 0,
          customerName:  q.customer ? `${q.customer.first_name} ${q.customer.last_name}`.trim() : '',
          customerPhone: q.customer?.phone ?? '',
          exemption:     parseExemption(q.tax_exemption),
        })
        setTechGuides({})
        setGuidesError(null)
        setCustomer({
          name:  q.customer ? `${q.customer.first_name} ${q.customer.last_name}`.trim() : '',
          phone: q.customer?.phone ?? '',
          id:    q.customer_id ?? q.customer?.id ?? null,
        })
        setQuoteRestored(true)
        setActiveTab(1)
      })
      .catch(() => {})
  }, [loadQuoteId])

  // Auto-load missing tech guides when tab 2 (Tech Guide) becomes active
  useEffect(() => {
    if (activeTab !== 2 || !vehicle || selectedJobs.length === 0 || guidesLoading || guidesError) return
    const missing = selectedJobs.filter(j => !techGuides[jobKey(j)])
    if (missing.length === 0) return
    loadAllTechGuides(vehicle, missing)
  }, [activeTab, vehicle, selectedJobs, techGuides, guidesLoading, guidesError, loadAllTechGuides])

  // Reseed parts from a loaded guide when the Quote tab (3) has none.
  //
  // partsByJob is only written when a guide finishes loading, so any route that
  // reaches the Quote without that happening — Skip to Quote during load or after
  // an error, or a guide that arrived without parts — would open it with no part
  // lines: the effect above only runs on tab 2, and it short-circuits because the
  // guide itself is present. This derives the parts from the guide we hold. (Until
  // Nov 7 this ran on the separate Parts screen, which was tab 3.)
  useEffect(() => {
    if (activeTab !== 3 || selectedJobs.length === 0) return
    const seedable = selectedJobs.filter(j => {
      const key = jobKey(j)
      return (partsByJob[key]?.length ?? 0) === 0 && (techGuides[key]?.parts?.length ?? 0) > 0
    })
    if (seedable.length === 0) return
    setPartsByJob(prev => {
      const next = { ...prev }
      for (const j of seedable) {
        const key = jobKey(j)
        next[key] = enrichParts(techGuides[key].parts, key)
      }
      return next
    })
  }, [activeTab, selectedJobs, partsByJob, techGuides])

  function handleVehicleSet(v: QWVehicle) {
    setVehicle(v)
    setSelectedJobs([])
    setTechGuides({})
    setGuidesError(null)
    setPartsByJob({})
  }

  function handleJobToggle(j: SelectedJob) {
    const key = jobKey(j)
    const isSelected = selectedJobs.some(s => jobKey(s) === key)
    if (isSelected) {
      setSelectedJobs(prev => prev.filter(s => jobKey(s) !== key))
      setTechGuides(prev => { const n = { ...prev }; delete n[key]; return n })
      setPartsByJob(prev => { const n = { ...prev }; delete n[key]; return n })
    } else {
      setSelectedJobs(prev => [...prev, j])
    }
  }

  function handleFindTires(sizes: { front: string | null; rear: string | null }) {
    const tireJob: SelectedJob = {
      category:      'tires_wheels',
      categoryLabel: 'Tires & Wheels',
      name:          'Tire Replacement (4 tires)',
      hours:         2.0,
    }
    const key = jobKey(tireJob)

    const items: string[] = []
    const sameTire = !sizes.rear || sizes.front === sizes.rear
    if (sizes.front) {
      items.push(sameTire ? `Tires — ${sizes.front}` : `Front Tires — ${sizes.front}`)
    }
    if (!sameTire && sizes.rear) {
      items.push(`Rear Tires — ${sizes.rear}`)
    }
    if (items.length === 0) items.push('Tires (check door jamb sticker for size)')

    setSelectedJobs(prev => prev.some(j => jobKey(j) === key) ? prev : [...prev, tireJob])
    setPartsByJob(prev => ({ ...prev, [key]: enrichParts(items, key) }))
    setGuidesError(null)
    // Straight to the Quote (tab 3), where the tire lines wait with cost blank.
    setActiveTab(3)
  }

  // Push a DTC diagnosis (from DiagnosticTools) into the quote flow — mirror of
  // handleFindTires: build a SelectedJob, seed parts + tech-guide notes, advance.
  function handleAddDTCJob(job: DTCJobPayload) {
    const categoryLabel = JOB_CATEGORIES.find(c => c.id === job.category)?.label ?? 'Diagnostics'

    const selectedJob: SelectedJob = {
      category:      job.category,
      categoryLabel,
      name:          `${job.code} — ${job.name}`,
      hours:         job.laborHours,
      labor_estimate: job.laborEstimate ?? null,
    }
    const key = jobKey(selectedJob)

    // Seed parts from the DTC result's parts_needed
    if (job.parts.length > 0) {
      setPartsByJob(prev => ({ ...prev, [key]: enrichParts(job.parts, key) }))
    }

    // Pre-fill the tech guide so the suggested repair + hours carry into the
    // Quote tab. TechGuide has no `summary` field, so the repair text goes in
    // `steps` and the labor time in `hours` (what the Quote tab actually reads).
    setTechGuides(prev => ({
      ...prev,
      [key]: {
        torque:  [],
        steps:   job.suggestedRepair ? [job.suggestedRepair] : [],
        tools:   [],
        warning: '',
        hours:   job.laborHours,
        parts:   job.parts,
      },
    }))

    setSelectedJobs(prev => prev.some(j => jobKey(j) === key) ? prev : [...prev, selectedJob])
    setGuidesError(null)

    // Straight to the Quote tab (3); its parts, if any, are already lines there.
    setActiveTab(3)
    // Let React render the new tab, then scroll to the top so the tech lands on
    // the form rather than a mid-page blank scroll.
    setTimeout(() => { window.scrollTo({ top: 0, behavior: 'smooth' }) }, 100)
  }

  const isJobsComplete   = selectedJobs.length > 0
  const isGuidesComplete = selectedJobs.length > 0 && selectedJobs.every(j => !!techGuides[jobKey(j)])

  const canGoTo = (tab: number) => {
    if (tab === 0) return true
    if (tab === 1) return !!vehicle
    if (tab === 2) return !!vehicle && isJobsComplete
    if (tab === 3) return !!vehicle && isJobsComplete
    return false
  }

  function goNext() {
    setActiveTab(t => Math.min(t + 1, TABS.length - 1))
  }

  const STEP_LABELS = ['Vehicle', 'Job Type', 'Tech Guide', 'Quote']

  return (
    <div className="space-y-5">
      {/* ── Step progress indicator ── */}
      <div className="flex items-center gap-0">
        {STEP_LABELS.map((label, i) => {
          const isActive   = i === activeTab
          const isComplete =
            (i === 0 && !!vehicle) ||
            (i === 1 && isJobsComplete) ||
            (i === 2 && isGuidesComplete)
          return (
            <div key={i} className="flex items-center flex-1 last:flex-none">
              <div className="flex flex-col items-center gap-1 flex-shrink-0">
                <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold border-2 transition-colors ${
                  isActive   ? 'bg-orange border-orange text-white' :
                  isComplete ? 'bg-success border-success text-white' :
                               'bg-transparent border-white/20 text-white/30'
                }`}>
                  {isComplete && !isActive ? '✓' : i + 1}
                </div>
                <span className={`text-[9px] font-medium whitespace-nowrap hidden sm:block ${
                  isActive ? 'text-orange' : isComplete ? 'text-success' : 'text-white/25'
                }`}>{label}</span>
              </div>
              {i < STEP_LABELS.length - 1 && (
                <div className={`flex-1 h-0.5 mx-1 transition-colors ${isComplete ? 'bg-success/50' : 'bg-white/10'}`} />
              )}
            </div>
          )
        })}
      </div>

      {/* ── Tab navigation ── */}
      <div className="flex items-center gap-1 overflow-x-auto pb-1">
        {TABS.map((tab, i) => {
          const isActive   = i === activeTab
          const isComplete =
            (i === 0 && !!vehicle) ||
            (i === 1 && isJobsComplete) ||
            (i === 2 && isGuidesComplete)
          const isLocked = !canGoTo(i)

          return (
            <button
              key={i}
              onClick={() => !isLocked && setActiveTab(i)}
              disabled={isLocked}
              className={`
                flex items-center gap-1.5 px-3 sm:px-4 py-2 rounded-lg border text-xs font-medium whitespace-nowrap transition-colors flex-shrink-0
                ${isActive
                  ? 'border-orange/60 bg-orange/15 text-orange'
                  : isComplete
                  ? 'border-success/40 bg-success/5 text-success hover:border-success/60'
                  : isLocked
                  ? 'border-dark-border text-white/20 cursor-not-allowed'
                  : 'border-dark-border text-white/50 hover:border-white/20 hover:text-white'}
              `}
            >
              <span className={`
                w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold flex-shrink-0
                ${isActive ? 'bg-orange text-white' : isComplete ? 'bg-success text-white' : 'bg-white/10 text-white/40'}
              `}>
                {isComplete && !isActive ? '✓' : i + 1}
              </span>
              <span className="hidden sm:inline">{tab.label}</span>
            </button>
          )
        })}

        {/* Vehicle + job context pill */}
        {vehicle && (
          <div className="ml-auto flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-dark-card border border-dark-border rounded-lg">
            <span className="text-white/60 text-xs truncate max-w-[120px]">
              {vehicle.year} {vehicle.make} {vehicle.model}
            </span>
            {selectedJobs.length > 0 && (
              <>
                <span className="text-white/20">·</span>
                <span className="text-orange text-xs truncate max-w-[100px]">
                  {selectedJobs.length === 1 ? selectedJobs[0].name : `${selectedJobs.length} Jobs`}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {/* ── Tab content ── */}
      <div>
        {activeTab === 0 && (
          <VehicleTab
            vehicle={vehicle}
            onVehicleSet={handleVehicleSet}
            onNext={() => { if (vehicle) setActiveTab(1) }}
            onCustomerSet={c => setCustomer({ name: c.customerName, phone: c.customerPhone, id: c.customerId })}
          />
        )}
        {activeTab === 1 && (
          <div className="space-y-4">
            {quoteRestored && (
              <div className="flex items-start gap-3 px-4 py-3 rounded-lg border border-blue/30 bg-blue/8">
                <svg className="w-4 h-4 text-blue-light flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" />
                </svg>
                <p className="text-blue-light text-sm">
                  Quote restored — add more jobs below, or go to the Quote tab to review and send.
                </p>
              </div>
            )}
            <JobTypeTab
              selectedJobs={selectedJobs}
              onJobToggle={handleJobToggle}
              onNext={() => { if (isJobsComplete) setActiveTab(2) }}
            />
          </div>
        )}
        {activeTab === 2 && (
          <TechGuideTab
            vehicle={vehicle}
            jobs={selectedJobs}
            techGuides={techGuides}
            loading={guidesLoading}
            error={guidesError}
            partsByJob={partsByJob}
            onRetry={() => vehicle && loadAllTechGuides(vehicle, selectedJobs.filter(j => !techGuides[jobKey(j)]))}
            onNext={() => {
              goNext()
              // Let React render the Quote tab, then scroll to the top of the form.
              setTimeout(() => { window.scrollTo({ top: 0, behavior: 'smooth' }) }, 100)
            }}
          />
        )}
        {activeTab === 3 && (
          <QuoteTab
            workOrdersEnabled={workOrdersEnabled}
            vehicle={vehicle}
            selectedJobs={selectedJobs}
            techGuides={techGuides}
            partsByJob={partsByJob}
            laborHourOverrides={laborHourOverrides}
            laborDescOverrides={laborDescOverrides}
            partCosts={partCosts}
            partPriceOverrides={partPriceOverrides}
            onLaborHoursChange={(key, hours) => setLaborHourOverrides(prev => ({ ...prev, [key]: hours }))}
            onLaborDescChange={(key, desc) => setLaborDescOverrides(prev => ({ ...prev, [key]: desc }))}
            onPartCostChange={(id, cost) => setPartCosts(prev => ({ ...prev, [id]: cost }))}
            onPartPriceChange={(id, price) => setPartPriceOverrides(prev => ({ ...prev, [id]: price }))}
            onPartQtyChange={(id, qty) => setPartsByJob(prev => Object.fromEntries(
              Object.entries(prev).map(([k, ps]) => [k, ps.map(p => p.id === id ? { ...p, qty } : p)]),
            ))}
            onRemoveJob={handleJobToggle}
            initialLaborRate={quoteDefaults?.laborRate ?? defaultLaborRate}
            initialMarkupPct={quoteDefaults?.markupPct ?? defaultMarkupPct}
            initialTaxPct={quoteDefaults?.taxPct ?? defaultTaxPct}
            customerId={customer?.id ?? null}
            initialExemption={quoteDefaults ? quoteDefaults.exemption : undefined}
            initialCustomerName={customer.name || quoteDefaults?.customerName}
            initialCustomerPhone={customer.phone || quoteDefaults?.customerPhone}
          />
        )}
      </div>

      {/* ── Diagnostic Tools ── */}
      <DiagnosticTools vehicle={vehicle} onFindTires={handleFindTires} onAddDTCJob={handleAddDTCJob} />
    </div>
  )
}
