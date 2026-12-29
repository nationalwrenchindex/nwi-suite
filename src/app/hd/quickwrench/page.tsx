'use client'

import { use, useState, useEffect, useRef, useMemo } from 'react'
import Link from 'next/link'
import { useRouter, usePathname } from 'next/navigation'
import QuickWrenchCustomer from '@/components/hd/QuickWrenchCustomer'
import { EMPTY_QW_CUSTOMER, customerHandoff, qwManufacturer, type QwCustomer, type QwUnit } from '@/lib/hd/qw-handoff'
import { formatUnitHours } from '@/lib/hd/unit-hours'
import { isReeferSurfacePath } from '@/lib/reefer-standalone'
import { runGaugeDiagnostic, SEVERITY_CONFIG } from '@/lib/hd/gauge-diagnostic'
import type { TrailerSystem } from '@/lib/hd/trailer/types'
import PartsOnTheWay, { type PartInput } from '@/components/parts-delivery/PartsOnTheWay'
import { parsePartQty } from '@/lib/quickwrench-parts'
import PartText from '@/components/parts/PartText'
import type { PartVendor } from '@/lib/parts/parse-part-numbers'
import { money } from '@/lib/format'
import { textTone, tint, ON_FILL } from '@/lib/hd/text-tone'
import SaveDiagnosticToDocument, { type SnapshotMeta } from '@/components/hd/SaveDiagnosticToDocument'
import type { SnapshotTool } from '@/lib/hd/diagnostic-snapshots'
import { estimateLabel, parseDiagnosisLabor, tenthsMidpoint, type LaborEstimate as StatedLabor } from '@/lib/labor-estimate'
import { typedJobLine, typedJobSnapshot, TYPED_JOB_MAX, type HdEquipment } from '@/lib/hd/typed-job'
import { parseAnalysis, safetyBlocksFor, stripLaborLines, type SafetyBlock } from '@/lib/hd/qw-analysis'
import { FMI_CODES, FMI_MIN, FMI_MAX } from '@/lib/hd/fmi-codes'
import ThreadReferencePanel from '@/components/hd/ThreadReferencePanel'
import { handoffParts } from '@/lib/hd/handoff-parts'

// Best-effort parse of the Parts Manager result text into structured parts for
// delivery. Each meaningful line → { name, oem } with any part-number token pulled out.
function extractHDParts(text: string | null): PartInput[] {
  if (!text) return []
  return text.split('\n').map(l => l.trim())
    .filter(l => l.length > 3 && !/^(parts reference|note:|verify|part data|no parts)/i.test(l))
    .slice(0, 12)
    .map(l => {
      const { name: l2, qty } = parsePartQty(l)
      const clean = l2.replace(/^part number:?\s*/i, '')
      const oemM  = clean.match(/([A-Z0-9]{2,}[-–][A-Z0-9-]{2,}|\b\d{3,}[A-Z0-9-]*)/)
      const name  = clean.split(/—|–| - |:/)[0].trim() || clean.trim()
      return { name: name.slice(0, 80), oem: oemM ? oemM[1].replace('–', '-') : '', qty }
    })
}

const HD_ORANGE = '#E85D24'
const HD_BLUE   = '#1A6BAF'
const NWI_BLUE  = '#2969B0'   // Repair Labor Guide accent

// ─── Push-to-workflow destinations ───────────────────────────────────────────
// A diagnostic result can become any of the three billing documents. Each page
// consumes the same hd_guided_diagnostic_prefill payload on mount; the work order
// lands in the scheduler's booking modal, which is where jobs get created.
const WORKFLOW_DESTS = {
  quote:      '/hd/quotes/new',
  work_order: '/hd/scheduler?new=1',
  invoice:    '/hd/invoices/new',
} as const
type WorkflowDest = keyof typeof WORKFLOW_DESTS

function WorkflowActions({ onPush }: { onPush: (dest: WorkflowDest) => void }) {
  const buttons: { dest: WorkflowDest; label: string; primary?: boolean }[] = [
    { dest: 'quote',      label: 'Create Quote', primary: true },
    { dest: 'work_order', label: 'Create Work Order' },
    { dest: 'invoice',    label: 'Create Invoice' },
  ]
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
      {buttons.map(b => (
        <button
          key={b.dest}
          type="button"
          onClick={() => onPush(b.dest)}
          className="py-3 rounded-lg text-sm font-semibold transition-colors"
          style={b.primary
            ? { background: '#FF6600', color: 'var(--hd-text)', minHeight: 48 }
            : { background: 'var(--hd-inner)', color: 'rgba(var(--hd-ink-rgb), 0.75)', border: '1px solid var(--hd-border)', minHeight: 48 }}
        >
          {b.label}
        </button>
      ))}
    </div>
  )
}

interface ModelGroup { group: string; models: string[] }

const TK_TRUCK_GROUPS: ModelGroup[] = [
  { group: 'MD Series',      models: ['MD-100', 'MD-200', 'MD-300'] },
  { group: 'T Series',       models: ['T-590', 'T-690', 'T-690 MAX', 'T-880', 'T-880S', 'T-890', 'T-890 MAX', 'T-1000', 'T-1080S', 'T-1090', 'T-1090 MAX', 'T-1090 Spectrum'] },
  { group: 'T-R Series',     models: ['T-560R', 'T-580R', 'T-600R', 'T-680R', 'T-800R', 'T-880R', 'T-1000R', 'T-1200R'] },
  { group: 'V Series',       models: ['V-220', 'V-320', 'V-520 Nosemount', 'V-520 Rooftop', 'V-800'] },
  { group: 'II Series',      models: ['KDII', 'MDII', 'RDII', 'TDII'] },
  { group: 'B Series',       models: ['B-100'] },
  { group: 'Electric',       models: ['e200', 'E1000'] },
]

const TK_TRAILER_GROUPS: ModelGroup[] = [
  { group: 'SB Series',        models: ['SB-100', 'SB-110', 'SB-130', 'SB-190', 'SB-200', 'SB-210', 'SB-230', 'SB-300', 'SB-310', 'SB-330', 'SB-400'] },
  { group: 'Precedent Series', models: ['Precedent C-600', 'Precedent C-600M', 'Precedent S-600', 'Precedent S-610', 'Precedent S-610M', 'Precedent S-610DE', 'Precedent S-700', 'Precedent S-710', 'Precedent S-750i'] },
  { group: 'SLX / SLXi',      models: ['SLX-100', 'SLX-200', 'SLX-300', 'SLX-400', 'SLXi Local'] },
  { group: 'Classic Series',   models: ['Super II', 'Sentry', 'Sentry II', 'SMX', 'SMX II', 'SMX SR', 'URD', 'URD-III Max'] },
  { group: 'Advancer Series',  models: ['Advancer A-500e'] },
  { group: 'APU',              models: ['TriPac APU'] },
]

const CT_TRUCK_GROUPS: ModelGroup[] = [
  { group: 'Supra Series',   models: ['Supra 322', 'Supra 422', 'Supra 444', 'Supra 522', 'Supra 544', 'Supra 550', 'Supra 560', 'Supra 622', 'Supra 644', 'Supra 650', 'Supra 660', 'Supra 722', 'Supra 744', 'Supra 750', 'Supra 760', 'Supra 822', 'Supra 844', 'Supra 850', 'Supra 860', 'Supra 922', 'Supra 944', 'Supra 950', 'Supra 950MT', 'Supra 960'] },
  { group: 'Supra S Series', models: ['Supra S5', 'Supra S6', 'Supra S7', 'Supra S8', 'Supra S9', 'Supra S10'] },
  { group: 'Neos Series',    models: ['Neos 100S', '20X', '30S', '35X', '40X', '40XR', '50X', '50XR'] },
  { group: 'Supra eCool',    models: ['Supra eCool e9', 'Supra eCool e11'] },
  { group: 'Metrobird',      models: ['Metrobird'] },
]

const CT_TRAILER_GROUPS: ModelGroup[] = [
  { group: 'Eagle / Classic', models: ['Eagle', 'Eagle Plus', 'Extra', 'Extra XT', 'Extra XTC', 'Thunderbird', 'Advantage'] },
  { group: 'Phoenix Series',  models: ['Euro Phoenix', 'Phoenix Ultra', 'Phoenix Ultra XL', 'Phoenix Advantage'] },
  { group: 'Genesis Series',  models: ['Genesis R70', 'Genesis R90', 'Genesis TM900', 'Genesis TM1000', 'Genesis TR100'] },
  { group: 'Mistral Series',  models: ['Mistral 410', 'Mistral 500', 'Mistral 700'] },
  { group: 'Optima / Ultra',  models: ['Optima', 'Ultra', 'Ultra XTC', 'Ultra XL'] },
  { group: 'Ultima Series',   models: ['Ultima 53', 'Ultima XT', 'Ultima XTC'] },
  { group: 'Maxima Series',   models: ['Maxima 1000', 'Maxima 1200', 'Maxima 1200MT', 'Maxima 1300', 'Maxima 1300MT'] },
  { group: 'Vector Series',   models: ['Vector 1350', 'Vector 1550', 'Vector 1800', 'Vector 1800MT', 'Vector 1850', 'Vector 1950', 'Vector 1950MT', 'Vector 6500', 'Vector 6600'] },
  { group: 'X2 / X4 Series',  models: ['X2 2100', 'X2 2500', 'X4 7300', 'X4 7300R', 'X4 7500', 'X4 7500R', 'X4 7700'] },
  { group: 'ComfortPro APU',  models: ['ComfortPro PC5000', 'ComfortPro PC6000'] },
]

const ENGINE_MODELS: Record<string, string[]> = {
  'Cummins':        ['ISB', 'ISC', 'ISL', 'ISX', 'X15', 'X12'],
  'Detroit Diesel': ['DD13', 'DD15', 'DD16', 'Series 60'],
  'Mercedes-Benz':  ['OM936', 'OM470', 'OM471', 'OM473'],
  'PACCAR':         ['MX-11', 'MX-13'],
  'Volvo':          ['D11', 'D13', 'D16'],
  'Mack':           ['MP7', 'MP8', 'MP10'],
  'International':   ['A26', 'N13'],
  'Caterpillar':    ['C12', 'C13', 'C15', 'C18', '3406E'],
}

// FMI_CODES (0-31) lives in lib/hd/fmi-codes.

type Manufacturer     = 'Thermo King' | 'Carrier Transicold'
type UnitType         = 'truck' | 'trailer'
type EngineBrand      = 'Cummins' | 'Detroit Diesel' | 'Mercedes-Benz' | 'PACCAR' | 'Volvo' | 'Mack' | 'International' | 'Caterpillar'
type ActiveTab        = 'reefer' | 'truck' | 'electrical' | 'procedures' | 'parts' | 'trailer' | 'threads' | 'abs'
// On /reefer (Reefer Standalone) only these tabs exist. Truck Engine, Electrical Systems
// (a heavy-duty vehicle electrical tutor), Trailer Systems and Trailer ABS are HD only,
// and their APIs refuse a reefer account anyway.
const REEFER_SURFACE_TABS: ActiveTab[] = ['reefer', 'procedures', 'parts']
type ElectricalTopic  = 'Component Library' | 'Schematic Reading' | 'Fault Tracing' | 'Multimeter Guide' | 'Wire Repair'

const ELECTRICAL_TOPICS: { key: ElectricalTopic; desc: string }[] = [
  { key: 'Component Library', desc: 'Relays, diodes, solenoids, fuses, sensors — how they work and how to test them' },
  { key: 'Schematic Reading', desc: 'Wiring diagrams, connector pinouts, circuit symbols, tracing a circuit' },
  { key: 'Fault Tracing',     desc: 'Systematic diagnosis of open circuits, shorts, high resistance, intermittents' },
  { key: 'Multimeter Guide',  desc: 'Voltage, resistance, current, diode test, voltage drop — step by step' },
  { key: 'Wire Repair',       desc: 'Splicing, connector repair, fusible links, chafe repair, proper methods' },
]
type TKSeverity    = 'ok_to_run' | 'check_specified' | 'immediate_action'

interface TKSource {
  code:           string
  description:    string
  severity:       TKSeverity
  operatorAction: string
  source:         'tk_main' | 'tk_dsr'
}

interface AlarmPattern {
  codes:         string[]
  pattern:       string
  diagnoseFirst: string
  severity:      'critical' | 'warning'
}

interface AlarmCodeResult {
  id:                  string
  manufacturer:        string
  unit_family:         string
  alarm_code:          string | null
  display_text:        string | null
  meaning:             string
  severity:            string
  common_causes:       string | null
  diagnostic_steps:    string | null
  field_notes:         string | null
  common_fix:          string | null
  parts_needed:        string | null
  safety_warning:      string | null
  shore_power_warning: boolean
  wiring_reference:    string | null
  book_time:           number | null
  mobile_time:         number | null
}

const AC_SEVERITY_CONFIG: Record<string, { label: string; color: string; bg: string; border: string }> = {
  immediate:   { label: 'IMMEDIATE ACTION', color: 'var(--hd-negative)', bg: '#EF444415', border: '#EF444440' },
  check:       { label: 'CHECK AS SPECIFIED', color: 'var(--hd-warn)', bg: '#F59E0B15', border: '#F59E0B40' },
  maintenance: { label: 'MAINTENANCE DUE',  color: 'var(--hd-info)', bg: '#1A6BAF15', border: '#1A6BAF40' },
  info:        { label: 'INFO',             color: 'var(--hd-positive)', bg: '#22C55E15', border: '#22C55E40' },
}

const TK_SEVERITY_CONFIG: Record<TKSeverity, { label: string; color: string; bg: string; border: string }> = {
  ok_to_run:        { label: 'OK TO RUN',             color: 'var(--hd-positive)', bg: '#22C55E15', border: '#22C55E40' },
  check_specified:  { label: 'CHECK AS SPECIFIED',    color: 'var(--hd-warn)', bg: '#F59E0B15', border: '#F59E0B40' },
  immediate_action: { label: 'TAKE IMMEDIATE ACTION', color: 'var(--hd-negative)', bg: '#EF444415', border: '#EF444440' },
}

// ─── Refrigerant Pressure Calculator ─────────────────────────────────────────

type RefrigerantType = 'R-404A' | 'R-452A'

// [temp°F, low PSI, high PSI]
const SUCTION_REFS: Record<RefrigerantType, [number, number, number][]> = {
  'R-404A': [[-20,2,8],[-10,5,12],[0,8,16],[10,14,22],[20,20,30],[35,32,44],[65,58,72]],
  'R-452A': [[-20,2,7],[-10,4,11],[0,7,14],[10,12,20],[20,18,27],[35,29,40],[65,52,65]],
}
const DISCHARGE_REFS: Record<RefrigerantType, [number, number, number][]> = {
  'R-404A': [[70,185,215],[80,210,240],[90,240,275],[95,260,295],[100,280,320],[105,300,340]],
  'R-452A': [[70,167,194],[80,189,216],[90,216,248],[95,234,266],[100,252,288],[105,270,306]],
}

function interpolatePressure(x: number, refs: [number, number, number][]): [number, number] {
  if (x <= refs[0][0]) return [refs[0][1], refs[0][2]]
  if (x >= refs[refs.length - 1][0]) return [refs[refs.length - 1][1], refs[refs.length - 1][2]]
  for (let i = 0; i < refs.length - 1; i++) {
    if (x >= refs[i][0] && x <= refs[i + 1][0]) {
      const t = (x - refs[i][0]) / (refs[i + 1][0] - refs[i][0])
      return [
        Math.round(refs[i][1] + t * (refs[i + 1][1] - refs[i][1])),
        Math.round(refs[i][2] + t * (refs[i + 1][2] - refs[i][2])),
      ]
    }
  }
  return [refs[refs.length - 1][1], refs[refs.length - 1][2]]
}

// ─── Plain-text section parser ────────────────────────────────────────────────

const SECTION_DEFS = [
  { key: 'ALARM MEANING',      label: 'Alarm Meaning',       color: 'rgba(var(--hd-ink-rgb), 0.9)', bg: null,      accent: null      },
  { key: 'MOST LIKELY CAUSES', label: 'Most Likely Causes',  color: 'var(--hd-accent-text)',               bg: null,      accent: HD_ORANGE },
  { key: 'DIAGNOSTIC STEPS',   label: 'Diagnostic Steps',    color: HD_BLUE,                 bg: null,      accent: HD_BLUE   },
  { key: 'COMMON FIX',         label: 'Common Fix',          color: 'var(--hd-positive)',               bg: 'var(--hd-inner)', accent: null      },
  { key: 'PARTS NEEDED',       label: 'Parts Needed',        color: 'var(--hd-text-faint)', bg: null,      accent: null      },
  { key: 'SPECIAL TOOLS REQUIRED', label: 'Special Tools Required', color: 'rgba(var(--hd-ink-rgb), 0.7)', bg: null, accent: null   },
  { key: 'SAFETY WARNINGS',    label: 'Safety & Compliance', color: 'var(--hd-warn)',               bg: null,      accent: null      },
  { key: 'PM NOTE',            label: 'PM Note',             color: 'var(--hd-text-faint)', bg: null,      accent: null      },
] as const

type SectionKey = typeof SECTION_DEFS[number]['key']

// Static legal disclaimer for the truck-engine tab. The diagnostic now streams
// plain text, so the disclaimer is set client-side on completion (kept in sync
// with TRUCK_DISCLAIMER in @/lib/hd/truck-diagnostic).
const TRUCK_DISCLAIMER = 'Truck engine diagnostics reference SAE J1939 standard and OEM documentation. Always verify fault codes using OEM diagnostic software — Cummins Insite, Detroit Diesel DiagnosticLink, or Mercedes-Benz Xentry. Fault code definitions and repair procedures vary by engine software version.'

// ── Resume the last saved result ──────────────────────────────────────────────
// The three submit handlers save the last result under QW_LAST_RESULT_KEY. The
// HD quote form reads the same key for "Pull from QuickWrench" (QuoteForm.tsx),
// so this page never removes or rewrites it: dismissing the resume card records
// the dismissed result's timestamp under its own key instead. A new diagnosis
// writes a new timestamp, so its card shows again.
const QW_LAST_RESULT_KEY = 'hd_last_quickwrench_result'
const QW_RESUME_DISMISSED_KEY = 'hd_last_quickwrench_result_dismissed'
// The quote form offers a saved result for 24 hours; the card uses the same window
// so the two never disagree about whether a result is still there.
const QW_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000

type SavedQwResult = {
  analysis:     string
  timestamp:    string
  savedAt:      number
  manufacturer: string
  model:        string
  symptom:      string
  /** The tab that rendered it, told apart by what each write site stores as manufacturer. */
  tab:          'reefer' | 'truck' | 'electrical'
}

function savedResultTab(manufacturer: string): SavedQwResult['tab'] | null {
  if (manufacturer === 'Thermo King' || manufacturer === 'Carrier Transicold') return 'reefer'
  if (manufacturer === 'Electrical Systems') return 'electrical'
  if (Object.prototype.hasOwnProperty.call(ENGINE_MODELS, manufacturer)) return 'truck'
  return null
}

/** The saved result if it is under 24 hours old, renderable, and not dismissed; else null. */
function readSavedQwResult(): SavedQwResult | null {
  try {
    const raw = localStorage.getItem(QW_LAST_RESULT_KEY)
    if (!raw) return null
    const s = JSON.parse(raw) as Record<string, unknown>
    if (typeof s.analysis !== 'string' || !s.analysis.trim()) return null
    if (typeof s.timestamp !== 'string') return null
    const savedAt = new Date(s.timestamp).getTime()
    if (!Number.isFinite(savedAt) || Date.now() - savedAt >= QW_RESUME_MAX_AGE_MS) return null
    if (localStorage.getItem(QW_RESUME_DISMISSED_KEY) === s.timestamp) return null
    const manufacturer = typeof s.manufacturer === 'string' ? s.manufacturer : ''
    const tab = savedResultTab(manufacturer)
    if (!tab) return null
    return {
      analysis:  s.analysis,
      timestamp: s.timestamp,
      savedAt,
      manufacturer,
      model:     typeof s.model   === 'string' ? s.model   : '',
      symptom:   typeof s.symptom === 'string' ? s.symptom : '',
      tab,
    }
  } catch {
    return null
  }
}

/** Reefer and truck saves store model as "<manufacturer> <model>"; show the model alone. */
function savedModelLabel(s: SavedQwResult): string {
  const m = s.model.trim()
  return m.startsWith(s.manufacturer) ? m.slice(s.manufacturer.length).trim() : m
}

function savedAgo(savedAt: number): string {
  const mins = Math.max(0, Math.floor((Date.now() - savedAt) / 60000))
  if (mins < 1)  return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hrs = Math.floor(mins / 60)
  return `${hrs} hr${hrs === 1 ? '' : 's'} ago`
}

// parseAnalysis lives in lib/hd/qw-analysis (shared with the work order safety banner).

// Strip any leading list numbering a source line already carries ("1. ", "2. ",
// or a doubled "1. 1. ") so a renderer that adds its own number never produces
// "1. 1.". Trim first so leading whitespace can't defeat the ^ anchor; the
// required space after the period preserves decimals like "3.5V". Used by EVERY
// numbered-list render path in this file.
const stripListNumber = (line: string) => line.trim().replace(/^(?:\d+\.\s+)+/, '').trim()

function SectionContent({ sectionKey, content, vendor = 'auto' }: { sectionKey: SectionKey; content: string; vendor?: PartVendor }) {
  const def = SECTION_DEFS.find(s => s.key === sectionKey)!

  if (sectionKey === 'MOST LIKELY CAUSES' || sectionKey === 'DIAGNOSTIC STEPS') {
    // Trim FIRST so leading indentation from the formatter doesn't defeat
    // the ^ anchor, then strip any leading numbering the formatter already added
    // (one or more "N. " groups). The renderer adds its own number, so this
    // prevents double numbering like "1. 1.". Requiring a space after the period
    // preserves decimals such as "3.5V".
    const lines = content
      .split('\n')
      .map(stripListNumber)
      .filter(Boolean)
    return (
      <ol className="space-y-1.5">
        {lines.map((line, i) => (
          <li key={i} className="flex gap-2 text-sm" style={{ color: 'rgba(var(--hd-ink-rgb), 0.82)' }}>
            {sectionKey === 'DIAGNOSTIC STEPS' ? (
              <span
                className="w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 mt-0.5"
                style={{ background: 'var(--hd-border)', color: textTone(HD_BLUE) }}
              >
                {i + 1}
              </span>
            ) : (
              <span className="font-bold flex-shrink-0" style={{ color: 'var(--hd-accent-text)' }}>{i + 1}.</span>
            )}
            {line}
          </li>
        ))}
      </ol>
    )
  }

  if (sectionKey === 'PARTS NEEDED') {
    const items = content.split('\n').map(l => l.replace(/^[-•]\s*/, '').trim()).filter(Boolean)
    return (
      <div className="flex flex-wrap gap-2">
        {items.map((p, i) => (
          <span key={i} className="text-xs px-2.5 py-1 rounded-full" style={{ background: 'var(--hd-border)', color: 'rgba(var(--hd-ink-rgb), 0.7)' }}>
            <PartText text={p} vendor={vendor} />
          </span>
        ))}
      </div>
    )
  }

  if (sectionKey === 'SAFETY WARNINGS') {
    const lines = content.split('\n').map(l => l.replace(/^[-•]\s*/, '').trim()).filter(Boolean)
    return (
      <div className="space-y-1">
        {lines.map((w, i) => (
          <p key={i} className="text-xs" style={{ color: 'rgba(var(--hd-ink-rgb), 0.65)' }}>⚠ {w}</p>
        ))}
      </div>
    )
  }

  const paragraphs = content.split('\n').filter(l => l.trim())
  return (
    <div className="space-y-1">
      {paragraphs.map((p, i) => (
        <p key={i} className="text-sm leading-relaxed" style={{ color: textTone(def.color) }}>
          {p}
        </p>
      ))}
    </div>
  )
}

// ─── TK UI components ─────────────────────────────────────────────────────────

function TKSeverityBadge({ severity }: { severity: TKSeverity }) {
  const cfg = TK_SEVERITY_CONFIG[severity] ?? TK_SEVERITY_CONFIG.check_specified
  return (
    <span
      className="text-xs font-bold px-2.5 py-0.5 rounded-full tracking-wide whitespace-nowrap"
      style={{ background: cfg.color, color: 'var(--hd-bg)' }}
    >
      {cfg.label}
    </span>
  )
}

function PrimaryTKBanner({ src }: { src: TKSource }) {
  const cfg = TK_SEVERITY_CONFIG[src.severity] ?? TK_SEVERITY_CONFIG.check_specified
  return (
    <div
      className="px-5 py-4 flex items-start gap-4"
      style={{ background: cfg.bg, borderBottom: `1px solid ${cfg.border}` }}
    >
      <div className="flex-1">
        <div className="flex items-center gap-2 mb-1.5">
          <TKSeverityBadge severity={src.severity} />
          <span className="text-xs font-medium" style={{ color: 'var(--hd-text-faint)' }}>
            {src.source === 'tk_dsr' ? 'DSR Code' : 'TK Code'} · TK 40933-8-CH Rev 15
          </span>
        </div>
        <p className="text-white font-semibold text-sm leading-snug">{src.description}</p>
      </div>
    </div>
  )
}

function TKCodeRow({ src }: { src: TKSource }) {
  const cfg = TK_SEVERITY_CONFIG[src.severity] ?? TK_SEVERITY_CONFIG.check_specified
  return (
    <div
      className="rounded-lg p-3"
      style={{ background: cfg.bg, border: `1px solid ${cfg.border}` }}
    >
      <div className="flex items-center gap-2 mb-1">
        <span className="font-condensed font-bold text-white text-sm">Code {src.code}</span>
        <TKSeverityBadge severity={src.severity} />
        <span className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
          {src.source === 'tk_dsr' ? 'DSR' : 'TK'} · TK 40933-8-CH Rev 15
        </span>
      </div>
      <p className="text-sm text-white font-medium leading-snug">{src.description}</p>
      <p className="text-xs mt-1" style={{ color: 'var(--hd-text-muted)' }}>
        Operator action: {src.operatorAction}
      </p>
    </div>
  )
}

// ─── Manifold Gauge SVG ───────────────────────────────────────────────────────

const G = {
  CX: 100, CY: 100, R: 96,
  BAND_OUT: 92, BAND_IN: 74,
  TICK_MAJ_OUT: 90, TICK_MAJ_IN: 79,
  TICK_MIN_OUT: 90, TICK_MIN_IN: 85,
  LABEL_R: 67,
  NEEDLE: 83, TAIL: 15, HUB: 8,
  START: 135, SWEEP: 270,
} as const

function gAngle(v: number, lo: number, hi: number): number {
  return G.START + Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * G.SWEEP
}

function gXY(r: number, deg: number): { x: number; y: number } {
  const a = deg * Math.PI / 180
  return { x: G.CX + r * Math.cos(a), y: G.CY + r * Math.sin(a) }
}

function gArc(rOut: number, rIn: number, a1: number, a2: number): string {
  const span = ((a2 - a1) % 360 + 360) % 360
  if (span < 0.5) return ''
  const lg = span > 180 ? 1 : 0
  const p1 = gXY(rOut, a1), p2 = gXY(rOut, a2)
  const p3 = gXY(rIn,  a2), p4 = gXY(rIn,  a1)
  const f = (n: number) => n.toFixed(1)
  return `M${f(p1.x)},${f(p1.y)} A${rOut},${rOut} 0 ${lg},1 ${f(p2.x)},${f(p2.y)} L${f(p3.x)},${f(p3.y)} A${rIn},${rIn} 0 ${lg},0 ${f(p4.x)},${f(p4.y)}Z`
}

function ManifoldGauge({
  accentColor, minPsi, maxPsi, majorTicks, minorTicks,
  normalLow, normalHigh, actualPsi,
}: {
  accentColor: string
  minPsi: number; maxPsi: number
  majorTicks: number[]; minorTicks: number[]
  normalLow: number | null; normalHigh: number | null
  actualPsi: number | null
}) {
  const gaugeEnd = G.START + G.SWEEP
  const hasRange = normalLow !== null && normalHigh !== null
  const nLo = hasRange ? gAngle(normalLow!, minPsi, maxPsi) : G.START
  const nHi = hasRange ? gAngle(normalHigh!, minPsi, maxPsi) : G.START

  const hasReading = actualPsi !== null
  const inRange = hasRange && hasReading
    ? actualPsi! >= normalLow! && actualPsi! <= normalHigh!
    : null
  const needleAngle = hasReading ? gAngle(actualPsi!, minPsi, maxPsi) : G.START
  const needleColor = inRange === true ? '#22C55E' : inRange === false ? '#EF4444' : 'rgba(var(--hd-ink-rgb), 0.85)'

  return (
    <svg viewBox="0 0 200 200" style={{ display: 'block', width: '100%' }}>
      <circle cx={G.CX} cy={G.CY} r={G.R} fill="var(--hd-sunken)" />
      <circle cx={G.CX} cy={G.CY} r={G.R} fill="none" stroke={accentColor} strokeWidth="2.5" opacity="0.45" />

      {hasRange ? (
        <>
          {nLo > G.START + 0.5 && <path d={gArc(G.BAND_OUT, G.BAND_IN, G.START, nLo)} fill="#EF444428" />}
          <path d={gArc(G.BAND_OUT, G.BAND_IN, nLo, nHi)} fill="#22C55E45" />
          {nHi < gaugeEnd - 0.5 && <path d={gArc(G.BAND_OUT, G.BAND_IN, nHi, gaugeEnd)} fill="#EF444428" />}
        </>
      ) : (
        <path d={gArc(G.BAND_OUT, G.BAND_IN, G.START, gaugeEnd)} fill="var(--hd-inner)" />
      )}

      {minorTicks.map(v => {
        const a = gAngle(v, minPsi, maxPsi)
        const p1 = gXY(G.TICK_MIN_OUT, a), p2 = gXY(G.TICK_MIN_IN, a)
        return <line key={v} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="rgba(var(--hd-ink-rgb), 0.2)" strokeWidth="1" />
      })}

      {majorTicks.map(v => {
        const a = gAngle(v, minPsi, maxPsi)
        const p1 = gXY(G.TICK_MAJ_OUT, a), p2 = gXY(G.TICK_MAJ_IN, a)
        const lp = gXY(G.LABEL_R, a)
        return (
          <g key={v}>
            <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y}
              stroke="rgba(var(--hd-ink-rgb), 0.65)" strokeWidth="2" strokeLinecap="round" />
            <text x={lp.x} y={lp.y}
              fill="var(--hd-text-muted)" fontSize="9" fontFamily="monospace"
              textAnchor="middle" dominantBaseline="middle">
              {v}
            </text>
          </g>
        )
      })}

      <text x={G.CX} y={G.CY + 25}
        fill={hasReading ? needleColor : 'rgba(var(--hd-ink-rgb), 0.3)'}
        fontSize="16" fontWeight="bold" fontFamily="monospace"
        textAnchor="middle" dominantBaseline="middle">
        {hasReading ? Math.round(actualPsi!) : '---'}
      </text>
      <text x={G.CX} y={G.CY + 38}
        fill="var(--hd-text-faint)" fontSize="7" fontFamily="monospace"
        textAnchor="middle" letterSpacing="1">
        PSI
      </text>

      <g style={{
        transform: `rotate(${needleAngle}deg)`,
        transformOrigin: `${G.CX}px ${G.CY}px`,
        transition: hasReading ? 'transform 0.45s cubic-bezier(0.34,1.56,0.64,1)' : 'none',
      }}>
        <line x1={G.CX - G.TAIL} y1={G.CY} x2={G.CX} y2={G.CY}
          stroke="rgba(var(--hd-ink-rgb), 0.25)" strokeWidth="3" strokeLinecap="round" />
        <line x1={G.CX} y1={G.CY} x2={G.CX + G.NEEDLE} y2={G.CY}
          stroke={needleColor} strokeWidth="2" strokeLinecap="round" />
      </g>

      <circle cx={G.CX} cy={G.CY} r={G.HUB} fill={accentColor} opacity="0.65" />
      <circle cx={G.CX} cy={G.CY} r={G.HUB - 2.5} fill="var(--hd-sunken)" />
    </svg>
  )
}

// Hazard detection and classifySafety live in lib/hd/qw-analysis (safetyBlocksFor),
// shared with the work order safety banner so both show the same warning.

// High-visibility alert block — always rendered at the very top of a result.
function SafetyAlert({ content, color, label }: { content: string; color: string; label: string }) {
  const lines = content
    .split('\n')
    .map(l => l.replace(/^[-•⚠!\s]+/, '').trim())
    .filter(Boolean)
  return (
    <div className="rounded-xl overflow-hidden" style={{ border: `3px solid ${color}` }} role="alert">
      <div className="px-5 py-4 flex items-start gap-4" style={{ background: color }}>
        <span aria-hidden="true" className="text-white font-bold flex-shrink-0 leading-none" style={{ fontSize: '2.5rem' }}>⚠</span>
        <div className="flex-1">
          <p className="font-condensed font-bold text-white tracking-widest uppercase text-lg mb-2">
            {label}
          </p>
          <div className="space-y-1.5">
            {lines.map((l, i) => (
              <p key={i} className="text-white font-bold text-base leading-snug">{l}</p>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Labor estimate ──────────────────────────────────────────────────────────
// Labor times arrive as trailing plain-text lines in the diagnostic ("Book Time:
// X hours" / "Mobile Field Time: Y hours"), which — having no section header —
// otherwise bleed into the last parsed section (often SAFETY WARNINGS). We
// extract them for a dedicated block and strip the lines from the sections.
//
// PRICED AT THE SHOP'S OWN HD LABOR RATE (Settings), passed in. This block printed
// "At $125/hr" from a constant here, whatever the shop charges - a $145 shop's techs
// read a quote $20/hr light. With no rate set (or not loaded yet) it prints hours
// only and says where to set one; it never guesses a number.

// Lines that belong to the labor guide, not to a diagnostic section.
// The book/mobile hours the diagnostic text states - THE SAME figures the hand-off
// bills (parseDiagnosisLabor: labelled lines only, a range's midpoint in tenths), so
// the block on screen never says one number while the quote line says another. It
// used to read only a single "Book Time: N hours" and missed the truck prompt's
// "Estimated Labor: 1.5-3.0 hours" and any range. Null when neither is stated.
function extractLaborTimes(text: string): { book: number; mobile: number } | null {
  const { book, mobile } = parseDiagnosisLabor(text)
  if (!book || !mobile) return null
  return { book: book.suggested, mobile: mobile.suggested }
}

function LaborEstimate({ book, mobile, rate }: { book: number; mobile: number; rate: number | null }) {
  const same = Math.abs(book - mobile) < 0.01
  const fee  = (h: number) => `$${Math.round(h * (rate ?? 0))}`
  return (
    <div className="rounded-lg px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-info) 14%, var(--hd-card))', borderLeft: '3px solid #2969B0' }}>
      <p className="text-xs uppercase tracking-widest mb-1.5" style={{ color: '#2969B0' }}>
        Labor Estimate
      </p>
      <p className="text-sm font-medium" style={{ color: 'rgba(var(--hd-ink-rgb), 0.85)' }}>
        {same
          ? `Labor Time: ${book.toFixed(1)} hours`
          : `Book Time: ${book.toFixed(1)} hours  |  Mobile Field Time: ${mobile.toFixed(1)} hours`}
      </p>
      <p className="text-sm mt-0.5" style={{ color: 'var(--hd-text-muted)' }}>
        {rate != null
          ? <>At ${rate}/hr: {same ? fee(mobile) : `${fee(book)} to ${fee(mobile)}`}</>
          : 'Set your HD labor rate in Settings to price this.'}
      </p>
    </div>
  )
}

// ─── Parts Manager ───────────────────────────────────────────────────────────
// One-tap targeted parts lookup. The button replaces itself with the parts
// result inline (no navigation); the X dismisses the result and restores the
// button. Rendered above Create Quote on every diagnostic result.

function PartsManager({
  loading, error, result, onRun, onClear, vendor = 'auto',
}: {
  loading: boolean
  error:   string | null
  result:  string | null
  onRun:   () => void
  onClear: () => void
  vendor?: PartVendor
}) {
  return (
    <>
      {result === null ? (
        <button
          type="button"
          onClick={onRun}
          disabled={loading}
          className="w-full py-3 rounded-lg text-sm font-semibold text-on-fill transition-colors disabled:opacity-60"
          style={{ background: '#2969B0', minHeight: 48 }}
        >
          {loading ? 'Looking up parts…' : 'Parts Manager'}
        </button>
      ) : (
        <div className="rounded-lg overflow-hidden" style={{ background: 'color-mix(in srgb, var(--hd-info) 14%, var(--hd-card))', borderLeft: '3px solid #2969B0' }}>
          <div className="flex items-start justify-between gap-3 px-4 pt-3">
            <p className="text-xs uppercase tracking-widest" style={{ color: '#2969B0' }}>Parts Manager</p>
            <button
              type="button"
              onClick={onClear}
              aria-label="Dismiss parts"
              className="flex-shrink-0 text-lg leading-none"
              style={{ color: 'var(--hd-text-faint)' }}
            >
              ×
            </button>
          </div>
          <div className="px-4 pt-2 pb-3 space-y-1">
            {result.split('\n').map((line, i) =>
              line.trim()
                ? <p key={i} className="text-sm leading-snug" style={{ color: 'rgba(var(--hd-ink-rgb), 0.85)' }}><PartText text={line} vendor={vendor} /></p>
                : <div key={i} className="h-1.5" />
            )}
          </div>
          <div className="px-4 pb-3">
            <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
              Parts data is AI-generated. Verify part numbers with your TK or Carrier dealer before ordering.
            </p>
          </div>
        </div>
      )}
      {error && (
        <div className="rounded-lg px-4 py-2.5 text-sm" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #7f1d1d', color: 'var(--hd-negative)' }}>
          {error}
        </div>
      )}
    </>
  )
}

// ─── Typed jobs ──────────────────────────────────────────────────────────────
// The job being performed, in plain words, straight to a quote line (lib/hd/typed-job).
// The Symptom/Question box above diagnoses; this one adds jobs - as many as the quote
// needs, no labor card required. Each answer is fetched from THIS tab's own route under
// its own hardened system prompt and renders through AnalysisCard, so its safety blocks
// (safetyBlocksFor) sit at the top exactly as a diagnosis's do. Hours start at the AI
// range's midpoint in tenths, marked ESTIMATED; the shop's figure here (or on the quote)
// is what bills.

interface TypedJob {
  id:        string
  job:       string
  equipment: HdEquipment
  status:    'loading' | 'done' | 'error'
  analysis:  string
  error?:    string
  /** The hours box: what the line bills. Seeded from the AI's midpoint. */
  hours:     string
}

const EQUIPMENT_WORD: Record<HdEquipment, string> = { reefer: 'reefer unit', truck: 'truck', trailer: 'trailer' }

function TypedJobsPanel({
  equipment, jobs, laborRate, context, blocked, onAdd, onRemove, onRetry, onHours, onCreateQuote, children,
}: {
  equipment:     HdEquipment
  jobs:          TypedJob[]
  laborRate:     number | null
  /** What the guide is told the machine is, in words ("Thermo King Precedent S-600"). */
  context:       string
  /** Why a job cannot be sent yet (no unit model picked), or null. */
  blocked:       string | null
  onAdd:         (job: string) => void
  onRemove:      (id: string) => void
  onRetry:       (id: string) => void
  onHours:       (id: string, hours: string) => void
  onCreateQuote: () => void
  children?:     React.ReactNode
}) {
  const [text, setText] = useState('')
  const [err, setErr]   = useState<string | null>(null)
  const mine = jobs.filter(j => j.equipment === equipment)
  const ready = mine.filter(j => j.status === 'done')
  // One job at a time: while an answer is on its way, Add is disabled and the row shows
  // a spinner and a skeleton - a typed job can take most of a minute.
  const inFlight = mine.some(j => j.status === 'loading')
  const add = () => {
    if (inFlight) return
    const t = text.replace(/\s+/g, ' ').trim()
    if (!t) { setErr('Type the job being performed first.'); return }
    if (blocked) { setErr(blocked); return }
    if (mine.some(j => j.job.toLowerCase() === t.toLowerCase())) { setErr('That job is already on this quote.'); return }
    onAdd(t.slice(0, TYPED_JOB_MAX)); setText(''); setErr(null)
  }
  return (
    <div className="rounded-xl p-4 space-y-3" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }} data-testid={`hd-typed-job-${equipment}`}>
      <div>
        <label htmlFor={`hd-typed-job-input-${equipment}`} className="block text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-accent-text)' }}>
          Type the job being performed
        </label>
        <p className="text-xs mb-2" style={{ color: 'var(--hd-text-faint)' }}>
          A job on this {EQUIPMENT_WORD[equipment]}, in your own words - it becomes a quote line with hours. Add as many as the quote needs. No labor card needed. The Symptom / Question box above is for diagnosis.
        </p>
        {children}
        <div className="flex gap-2">
          <input
            id={`hd-typed-job-input-${equipment}`}
            value={text}
            maxLength={TYPED_JOB_MAX}
            onChange={e => { setText(e.target.value); setErr(null) }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add() } }}
            placeholder={equipment === 'reefer' ? 'e.g. Replace condenser fan motor' : equipment === 'truck' ? 'e.g. Replace air dryer cartridge' : 'e.g. Replace brake chamber, axle 2 curb side'}
            className="flex-1 rounded-lg px-3 py-2.5 text-sm"
            style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text)', minHeight: 44 }}
          />
          <button type="button" onClick={add} disabled={inFlight} aria-disabled={inFlight}
            className="px-4 rounded-lg text-sm font-semibold whitespace-nowrap"
            data-testid={`hd-typed-job-add-${equipment}`}
            title={inFlight ? 'Wait for the job being looked up to finish' : undefined}
            style={{ background: HD_ORANGE, color: 'var(--hd-text)', minHeight: 44, opacity: inFlight ? 0.5 : 1, cursor: inFlight ? 'not-allowed' : 'pointer' }}>
            {inFlight ? (
              <span className="flex items-center gap-2">
                <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24" aria-hidden="true">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                Working
              </span>
            ) : 'Add job'}
          </button>
        </div>
        {(err || blocked) && <p className="text-xs mt-1.5" style={{ color: 'var(--hd-negative)' }}>{err ?? blocked}</p>}
        {context && <p className="text-[11px] mt-1.5" style={{ color: 'var(--hd-text-faint)' }}>The guide is told: {context}</p>}
      </div>

      {mine.map(j => {
        const est = j.status === 'done' ? parseDiagnosisLabor(j.analysis).mobile : null
        const hrs = Number(j.hours)
        const overridden = est && j.hours.trim() !== '' && Number.isFinite(hrs) && Math.abs(hrs - est.suggested) > 0.001
        return (
          <div key={j.id} className="rounded-lg p-3 space-y-3" style={{ border: '1px solid var(--hd-border)' }} data-testid="hd-typed-job-item">
            <div className="flex items-start justify-between gap-3">
              <p className="text-sm font-semibold" style={{ color: 'var(--hd-text)' }}>{j.job}</p>
              <button type="button" onClick={() => onRemove(j.id)} aria-label={`Remove ${j.job}`} className="text-lg leading-none" style={{ color: 'var(--hd-text-faint)' }}>×</button>
            </div>
            {j.status === 'loading' && (
              <div role="status" aria-live="polite" data-testid="hd-typed-job-loading" className="space-y-2">
                <p className="flex items-center gap-2 text-sm" style={{ color: 'var(--hd-text-muted)' }}>
                  <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24" aria-hidden="true" style={{ color: HD_ORANGE }}>
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                  Getting the procedure and hours - this can take up to a minute.
                </p>
                <div className="space-y-1.5 animate-pulse" aria-hidden="true">
                  {['92%', '78%', '85%', '60%'].map((w, i) => (
                    <div key={i} className="h-2.5 rounded" style={{ width: w, background: 'var(--hd-inner)' }} />
                  ))}
                </div>
              </div>
            )}
            {j.status === 'error' && (
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm" style={{ color: 'var(--hd-negative)' }}>{j.error}</p>
                <button type="button" onClick={() => onRetry(j.id)} disabled={inFlight} className="text-xs underline" style={{ color: 'var(--hd-accent-text)', opacity: inFlight ? 0.5 : 1 }}>Try again</button>
              </div>
            )}
            {j.status === 'done' && (
              <>
                <AnalysisCard
                  parsedSections={parseAnalysis(j.analysis)}
                  analysis={j.analysis}
                  disclaimer={null}
                  primaryTkSource={null}
                  alarmPattern={null}
                  tkSources={[]}
                  laborRate={laborRate}
                />
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <label htmlFor={`hd-typed-hours-${j.id}`} style={{ color: 'var(--hd-text-muted)' }}>Hours on the quote</label>
                  <input
                    id={`hd-typed-hours-${j.id}`}
                    type="number" min={0} step={0.1}
                    value={j.hours}
                    onChange={e => onHours(j.id, e.target.value)}
                    className="w-20 rounded px-2 py-1 text-right"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text)' }}
                  />
                  {est
                    ? <span className="text-xs uppercase tracking-wide" style={{ color: 'var(--hd-warn)' }} data-testid="hd-typed-job-estimate">
                        {estimateLabel(est)}{overridden ? ` - AI suggested ${est.suggested}h, yours bills` : ''}
                      </span>
                    : <span className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>The answer gave no hours - enter them.</span>}
                </div>
              </>
            )}
          </div>
        )
      })}

      {ready.length > 0 && (
        <button type="button" onClick={onCreateQuote} className="w-full py-3 rounded-lg text-sm font-semibold"
          style={{ background: HD_ORANGE, color: 'var(--hd-text)', minHeight: 48 }} data-testid={`hd-typed-job-create-quote-${equipment}`}>
          Create Quote with {ready.length} typed job{ready.length === 1 ? '' : 's'}
        </button>
      )}
    </div>
  )
}

// ─── Suggested Repairs ───────────────────────────────────────────────────────
// Master + custom repair labor items, matched to the diagnostic's category.
// Tapping an item selects it; selected items become labor lines in the quote.

interface RepairItem {
  id:                     string
  description:            string
  category:               string | null
  applies_to:             string
  mobile_hours:           number | null
  /** The top of a ranged card (166). NULL = a single value. The column is _high, not _max. */
  mobile_hours_high?:     number | null
  shop_hours:             number | null
  shop_hours_high?:       number | null
  /** 166: what kind of equipment the card is for. NULL = general, shown on every tab. */
  equipment_type?:        string | null
  requires_refrigeration: boolean
  refrigeration_service:  string | null
  refrigeration_hours:    number | null
  notes:                  string | null
  is_master:              boolean
}

/** A line as the hand-off carries it to the quote, work order or invoice form: labor, or
 *  (Dec 30, 2026) a part from an answer's PARTS NEEDED (lib/hd/handoff-parts) - its
 *  quantity, its reason in the description, cost and price zero for the tech to fill. */
interface HandoffLine {
  id:                     string
  type:                   'labor' | 'part'
  description:            string
  book_hours:             number
  book_hours_max:         number
  mobile_hours:           number
  mobile_hours_max:       number
  requires_refrigeration: boolean
  recharge_added:         boolean
  part_number:            string
  quantity:               number
  unit_cost:              number
  amount:                 number
  amount_max:             number
  /** The AI's stated range behind these hours: the line reads ESTIMATED (lib/labor-estimate). */
  labor_estimate?:        StatedLabor
  /** The work order's 1-hour Diagnostic Fee line: billed, never counted as job hours. */
  diagnostic_fee_line?:   true
}

/** A card's hours: the midpoint of its range in tenths, or its single value. */
function cardHours(lo: number | null | undefined, hi: number | null | undefined): number {
  const l = Number(lo ?? 0), h = Number(hi)
  return hi != null && Number.isFinite(h) && h > l ? tenthsMidpoint(l, h) : l
}

/**
 * The diagnosis line's hours. A verified alarm code's own times (hd_alarm_codes, sent on
 * tk_sources) come first; else the labor the answer states, as a midpoint in tenths and
 * marked ESTIMATED (parseDiagnosisLabor); else NO hours - the line arrives at 0 for the
 * tech to fill, never at a fixed figure nobody stated.
 */
function diagnosisHours(analysis: string, verified: { book: number | null; mobile: number | null } = { book: null, mobile: null }) {
  let mobile: number, book: number, estimate: StatedLabor | null = null
  if (verified.mobile != null || verified.book != null) {
    mobile = (verified.mobile ?? verified.book) as number
    book   = (verified.book ?? verified.mobile) as number
  } else {
    const parsed = parseDiagnosisLabor(analysis)
    mobile   = parsed.mobile?.suggested ?? 0
    book     = parsed.book?.suggested ?? mobile
    estimate = parsed.mobile
  }
  return {
    book_hours: book, book_hours_max: book,
    mobile_hours: mobile, mobile_hours_max: mobile,
    ...(estimate ? { labor_estimate: estimate } : {}),
  }
}

// Best-effort map of a REEFER diagnostic result to a repair-item category. Returns
// null (no category filter) when nothing matches, so relevant repairs are never hidden.
//
// REEFER TAB ONLY. On the truck tab it matched "high pressure" (fuel pump), "charge"
// (charge air), "compressor" (air compressor) and the EPA 608 safety boilerplate, and
// offered refrigeration jobs for an engine diagnosis. The truck and trailer tabs now
// filter by equipment_type alone. Here the refrigeration test runs LAST, so a reefer
// answer that names a specific system (a contactor, a fuel solenoid, a sensor) is not
// pulled into refrigeration by a passing mention of the refrigerant circuit.
function guessRepairCategory(text: string): string | null {
  const t = (text || '').toLowerCase()
  if (/\bmotor\b|contactor|alternator|\brelay\b|\bsolenoid\b|\bvac\b|energized|electrical|voltage/.test(t)) return 'electrical'
  if (/\bfuel\b|injector/.test(t)) return 'fuel'
  if (/\bsensor\b|thermistor|probe/.test(t)) return 'sensors'
  if (/\begr\b|coolant|head gasket/.test(t)) return 'engine'
  if (/\bbelt\b|clutch|bearing/.test(t)) return 'mechanical'
  if (/refrigerant|compressor|discharge pressure|suction|evacuat|drier|\bcharge\b|r-404|r-452|epa\s?608|3-way valve|\betv\b|pump down|high pressure/.test(t)) return 'refrigeration'
  return null
}

// Mobile-hours label for a suggested repair: "2.0 hrs mobile" (or a range when a
// distinct max exists), with "+ refrigeration service" appended when required.
// Returns '' when mobile_hours is 0/null so no dash or hours render at all.
function mobileHoursLabel(item: RepairItem): string {
  const min = item.mobile_hours
  if (min == null || min === 0) return ''
  const max = item.mobile_hours_high
  const base = (max != null && max !== min) ? `${min}-${max} hrs mobile` : `${min} hrs mobile`
  return item.requires_refrigeration ? `${base} + refrigeration service` : base
}

function SuggestedRepairs({
  loading, items, selectedIds, onToggle,
}: {
  loading:     boolean
  items:       RepairItem[]
  selectedIds: string[]
  onToggle:    (id: string) => void
}) {
  if (!loading && items.length === 0) return null
  return (
    <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
      <div className="px-4 py-3" style={{ background: 'var(--hd-sunken)', borderBottom: '1px solid var(--hd-border)' }}>
        <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-accent-text)' }}>Suggested Repairs</p>
        <p className="text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>Tap the repairs performed — they’ll be added to the quote.</p>
      </div>
      {loading ? (
        <p className="px-4 py-4 text-sm" style={{ color: 'var(--hd-text-faint)' }}>Loading repairs…</p>
      ) : (
        <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
          {items.map(item => {
            const sel = selectedIds.includes(item.id)
            const hoursLabel = mobileHoursLabel(item)
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onToggle(item.id)}
                className="w-full text-left px-4 py-3 flex items-start gap-3 transition-colors"
                style={{
                  background: sel ? `${HD_ORANGE}22` : 'transparent',
                  borderLeft: sel ? `3px solid ${HD_ORANGE}` : '3px solid transparent',
                }}
              >
                <span
                  className="mt-0.5 w-4 h-4 rounded flex-shrink-0 flex items-center justify-center text-[10px] font-bold"
                  style={{ background: sel ? HD_ORANGE : 'var(--hd-inner)', color: 'var(--hd-text)', border: sel ? 'none' : '1px solid var(--hd-border)' }}
                >
                  {sel ? '✓' : ''}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm" style={{ color: textTone(sel ? '#fff' : 'rgba(var(--hd-ink-rgb), 0.8)') }}>
                    {item.description}
                    {hoursLabel && <span style={{ color: 'var(--hd-text-muted)' }}> — {hoursLabel}</span>}
                    {!item.is_master && <span className="ml-1.5 text-[10px] uppercase" style={{ color: textTone(HD_BLUE) }}>custom</span>}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Repair Labor Guide ──────────────────────────────────────────────────────
// Read-only R&R labor-time reference matched to the diagnostic's category. Unlike
// Suggested Repairs, nothing here is selectable — the tech reads it to quote, and
// still picks the actual repairs performed in Suggested Repairs. Collapsed by
// default; tap the header to expand. Reuses the repairItems already fetched from
// GET /api/hd/repair-items when the diagnostic loaded.

interface LaborGuideGroup {
  description:   string
  truck:         number | null
  trailer:       number | null
  both:          number | null
  refrigeration: { service: string | null; hours: number | null } | null
}

// Collapse rows sharing a description into one entry so a truck row and a trailer
// row for the same repair render as one card with both lines (matching the guide
// mockup). applies_to === 'both' wins over per-unit rows.
function buildLaborGuideGroups(items: RepairItem[]): LaborGuideGroup[] {
  const map = new Map<string, LaborGuideGroup>()
  for (const it of items) {
    const key = it.description.trim().toLowerCase()
    let g = map.get(key)
    if (!g) {
      g = { description: it.description.trim(), truck: null, trailer: null, both: null, refrigeration: null }
      map.set(key, g)
    }
    if (it.applies_to === 'truck')        g.truck   = it.mobile_hours
    else if (it.applies_to === 'trailer') g.trailer = it.mobile_hours
    else                                  g.both    = it.mobile_hours
    if (it.requires_refrigeration) g.refrigeration = { service: it.refrigeration_service, hours: it.refrigeration_hours }
  }
  return [...map.values()]
}

function fmtGuideHours(n: number | null): string {
  return n != null ? `${n} hrs mobile` : 'Not specified'
}

function RepairLaborGuide({ items, category }: { items: RepairItem[]; category?: string | null }) {
  const [open, setOpen] = useState(false)

  // Soft category filter: prefer items in the diagnostic's category, but never
  // hide the whole guide — if nothing matches, fall back to all loaded items
  // (which were already category-filtered when fetched).
  const byCategory = category
    ? items.filter(it => (it.category ?? '').toLowerCase() === category.toLowerCase())
    : items
  const effective = byCategory.length > 0 ? byCategory : items

  const groups = buildLaborGuideGroups(effective)
  if (groups.length === 0) return null

  return (
    <div className="rounded-xl overflow-hidden" style={{ background: 'color-mix(in srgb, var(--hd-info) 14%, var(--hd-card))', border: '1px solid #14263f', borderLeft: `3px solid ${NWI_BLUE}` }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left"
      >
        <span className="min-w-0">
          <span className="text-xs uppercase tracking-widest" style={{ color: textTone(NWI_BLUE) }}>Repair Labor Guide</span>
          <span className="block text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>
            R&amp;R labor times — reference only. Read it to quote; select repairs below.
          </span>
        </span>
        <span className="text-sm flex-shrink-0" style={{ color: textTone(NWI_BLUE) }}>{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 divide-y" style={{ borderColor: '#14263f' }}>
          {groups.map((g, i) => (
            <div key={i} className="py-3 first:pt-1">
              <p className="text-sm" style={{ color: 'rgba(var(--hd-ink-rgb), 0.85)' }}>{g.description}</p>
              <div className="mt-1 space-y-0.5">
                {g.both != null && (
                  <div className="flex justify-between gap-3 text-xs">
                    <span style={{ color: 'var(--hd-text-muted)' }}>Both</span>
                    <span style={{ color: 'var(--hd-text)' }}>{fmtGuideHours(g.both)}</span>
                  </div>
                )}
                {g.both == null && g.truck != null && (
                  <div className="flex justify-between gap-3 text-xs">
                    <span style={{ color: 'var(--hd-text-muted)' }}>Truck unit</span>
                    <span style={{ color: 'var(--hd-text)' }}>{fmtGuideHours(g.truck)}</span>
                  </div>
                )}
                {g.both == null && g.trailer != null && (
                  <div className="flex justify-between gap-3 text-xs">
                    <span style={{ color: 'var(--hd-text-muted)' }}>Trailer unit</span>
                    <span style={{ color: 'var(--hd-text)' }}>{fmtGuideHours(g.trailer)}</span>
                  </div>
                )}
                {g.refrigeration && (
                  <div className="flex justify-between gap-3 text-xs">
                    <span style={{ color: 'var(--hd-text-muted)' }}>
                      + Refrigeration Service {g.refrigeration.service ?? ''}
                    </span>
                    <span style={{ color: 'var(--hd-text)' }}>{fmtGuideHours(g.refrigeration.hours)}</span>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Shared analysis card ─────────────────────────────────────────────────────

function AnalysisCard({
  parsedSections,
  analysis,
  disclaimer,
  primaryTkSource,
  alarmPattern,
  tkSources,
  codeStatus = 'ai',
  partVendor = 'auto',
  laborRate = null,
}: {
  parsedSections: Array<{ key: SectionKey; content: string }>
  analysis: string
  disclaimer: string | null
  primaryTkSource: TKSource | null
  alarmPattern: AlarmPattern | null
  tkSources: TKSource[]
  codeStatus?: 'verified' | 'ai' | 'unverified'
  partVendor?: PartVendor
  /** The shop's HD labor rate from Settings. NULL until loaded, or when none is set. */
  laborRate?: number | null
}) {
  // SAFETY-FIRST: pull any SAFETY WARNINGS section out of the normal flow and
  // render it at the very top; detect hazard categories from the full text to
  // pick the alert color and to generate a generic warning when hazards are
  // present but no explicit safety section exists. Applies to fresh AND cached
  // results (both render through this card), so a cached result with a buried
  // safety warning shows the same top-of-page alert as a fresh one.
  // Labor times get their own block below; strip their lines from every section
  // so they never render inside the safety warning (or any other) section.
  const laborTimes    = extractLaborTimes(analysis)
  const bodySections  = parsedSections
    .filter(s => s.key !== 'SAFETY WARNINGS')
    .map(s => ({ ...s, content: stripLaborLines(s.content) }))
    .filter(s => s.content.length > 0)
  // Procedure-aware safety blocks: the SAFETY WARNINGS section classified (live ->
  // orange, unit-off -> red, both phases -> orange then red); otherwise a generic
  // warning when hazard keywords are detected. safetyBlocksFor (lib/hd/qw-analysis) is
  // the same call the work order's safety banner makes, so the two never disagree.
  const safetyBlocks: SafetyBlock[] = safetyBlocksFor(analysis)

  return (
    <div className="space-y-4">
      {safetyBlocks.map((b, i) => (
        <SafetyAlert key={i} content={b.text} color={b.color} label={b.label} />
      ))}

      {/* Labor Estimate — its own block, between the safety warning and the
          alarm meaning. Never inside the safety block. */}
      {laborTimes && <LaborEstimate book={laborTimes.book} mobile={laborTimes.mobile} rate={laborRate} />}

      {alarmPattern && (
        <div
          className="rounded-xl overflow-hidden"
          style={{
            border: alarmPattern.severity === 'critical' ? '2px solid #EF4444' : `2px solid ${HD_ORANGE}`,
          }}
        >
          <div
            className="px-5 py-3 flex items-center gap-3"
            style={{ background: alarmPattern.severity === 'critical' ? '#EF4444' : HD_ORANGE }}
          >
            <svg className="w-5 h-5 text-white flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
            </svg>
            <p className="font-condensed font-bold text-white text-base tracking-widest uppercase">
              Multi-Alarm Pattern Detected
            </p>
            <span
              className="ml-auto text-xs font-bold px-2 py-0.5 rounded-full"
              style={{ background: 'rgba(0,0,0,0.25)', color: 'var(--hd-text)' }}
            >
              {alarmPattern.severity === 'critical' ? 'CRITICAL' : 'WARNING'}
            </span>
          </div>

          <div
            className="p-5 space-y-4"
            style={{ background: alarmPattern.severity === 'critical' ? '#1a0505' : '#1a0a00' }}
          >
            <div
              className="rounded-lg px-4 py-3"
              style={{
                background: alarmPattern.severity === 'critical' ? '#EF444420' : `${HD_ORANGE}20`,
                border:     alarmPattern.severity === 'critical' ? '1px solid #EF444450' : `1px solid ${HD_ORANGE}50`,
              }}
            >
              <span className="font-bold text-sm" style={{ color: textTone(alarmPattern.severity === 'critical' ? 'var(--hd-negative)' : 'var(--hd-accent-text)') }}>
                DO NOT diagnose these alarms independently — they are related.
              </span>
            </div>

            <div>
              <p className="text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Pattern</p>
              <p className="text-sm text-white leading-relaxed">{alarmPattern.pattern}</p>
            </div>

            <div className="rounded-lg p-4" style={{ background: 'var(--hd-inner)' }}>
              <p className="text-xs uppercase tracking-widest mb-1.5" style={{ color: textTone(alarmPattern.severity === 'critical' ? 'var(--hd-negative)' : 'var(--hd-accent-text)') }}>
                Diagnose First
              </p>
              <p className="text-sm font-bold text-white leading-relaxed">{alarmPattern.diagnoseFirst}</p>
            </div>

            {tkSources.length > 0 && (
              <div className="space-y-2">
                <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>Official TK Definitions</p>
                {tkSources.map(src => <TKCodeRow key={src.code} src={src} />)}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
        {primaryTkSource && !alarmPattern && (
          <PrimaryTKBanner src={primaryTkSource} />
        )}

        {primaryTkSource && !alarmPattern && (
          <div
            className="px-5 py-3 flex items-start gap-2"
            style={{ background: 'var(--hd-inner)', borderBottom: '1px solid var(--hd-border)' }}
          >
            <svg className="w-4 h-4 flex-shrink-0 mt-0.5" fill="none" stroke={HD_ORANGE} strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <div>
              <p className="text-xs uppercase tracking-widest mb-0.5" style={{ color: 'var(--hd-text-faint)' }}>
                Operator Action (TK Official)
              </p>
              <p className="text-sm font-medium text-white">{primaryTkSource.operatorAction}</p>
            </div>
          </div>
        )}

        <div className="p-5 space-y-5" style={{ background: 'var(--hd-card)' }}>
          {/* Provenance badge — green = verified DB entry, yellow = AI assisted,
              neutral blue = code could not be verified anywhere */}
          {(tkSources.length > 0 || codeStatus === 'verified') ? (
            <span
              className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-full tracking-wide"
              style={{ background: 'color-mix(in srgb, var(--hd-positive) 14%, var(--hd-card))', color: '#34D399', border: '1px solid #1c5c34' }}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: '#34D399' }} />
              VERIFIED DATABASE ENTRY
            </span>
          ) : codeStatus === 'unverified' ? (
            <span
              className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-full tracking-wide"
              style={{ background: 'color-mix(in srgb, var(--hd-info) 14%, var(--hd-card))', color: 'var(--hd-info)', border: '1px solid #2c4a66' }}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: '#93C5FD' }} />
              CODE NOT FOUND · DOUBLE-CHECK ENTRY
            </span>
          ) : (
            <span
              className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-full tracking-wide"
              style={{ background: '#352a06', color: 'var(--hd-warn)', border: '1px solid #6b520f' }}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: '#FBBF24' }} />
              AI ASSISTED · VERIFY BEFORE RELYING
            </span>
          )}
          {bodySections.length > 0 ? (
            bodySections.map(({ key, content }) => {
              const def = SECTION_DEFS.find(s => s.key === key)!
              return (
                <div
                  key={key}
                  className={def.bg ? 'rounded-lg p-4' : ''}
                  style={def.bg ? { background: def.bg } : {}}
                >
                  <p className="text-xs uppercase tracking-widest mb-2" style={{ color: textTone(def.color) }}>
                    {def.label}
                  </p>
                  <SectionContent sectionKey={key} content={content} vendor={partVendor} />
                </div>
              )
            })
          ) : parsedSections.length === 0 ? (
            <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.8)' }}>
              {analysis}
            </p>
          ) : null}

          {disclaimer && (
            <div className="rounded-lg p-3" style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
                {disclaimer}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Visual Reference (image-search buttons) ──────────────────────────────────
// Tightly-scoped Google Images links. Every query is fully qualified with the
// equipment identity the tech already entered and ends with a technical anchor
// term (wiring diagram / location / troubleshooting / diagnostic) so results
// skew to schematics and service content. We NEVER host images — buttons only.

const VR_SKIP_LINE = /^(note:|select a unit model|no parts|parts reference|always replace|verify|inspect|see )/i
const VR_SKIP_NAME = /^(none|n\/a|na|various|tbd|unknown|see above)$/i

// Collapse an ordered list of fields into one space-separated query, skipping
// blanks and collapsing runs of whitespace.
function tightQuery(parts: Array<string | null | undefined>): string {
  return parts
    .map(p => (p ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// SAFETY CRITICAL: safe=active forces Google SafeSearch ON for every link,
// regardless of the tech's own browser setting. Never omit it on any button.
function buildImageSearchUrl(query: string): string {
  const q = query.replace(/\s+/g, ' ').trim()
  return `https://www.google.com/search?tbm=isch&safe=active&q=${encodeURIComponent(q)}`
}

// Clean one parsed line into a tight component name, or null if it's junk.
function cleanComponentName(raw: string): string | null {
  let s = raw.trim()
  if (VR_SKIP_LINE.test(s)) return null
  // "Part Number: 37-33-6021 — Head Gasket Kit" → keep the text after the dash
  if (/part\s*number/i.test(s)) s = s.split(/[—–-]/).slice(1).join('-').trim()
  // Drop trailing detail after an em/en dash or " - " separator
  s = s.split(/\s[—–]\s|\s-\s|—|–/)[0]
  // Strip leading bullets / numbering
  s = s.replace(/^[\s\-•*\d.)]+/, '')
  // Strip dashed part-number tokens (e.g. 37-33-6021) and bracketed flags
  s = s.replace(/\b\d{2,}(?:-\d+)+\b/g, '').replace(/\[[^\]]*\]/g, '')
  // Drop parenthetical asides, collapse whitespace, trim stray punctuation
  s = s.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').replace(/^[\s,;:.\-]+|[\s,;:.\-]+$/g, '').trim()
  if (s.length < 3 || s.length > 40) return null
  if (!/[a-zA-Z]/.test(s)) return null
  if (VR_SKIP_NAME.test(s)) return null
  return s
}

// Extract up to 4 specific suspect components from a parsed diagnostic result —
// preferring the "Parts Needed" list (cleanest names), then the causes section.
function extractComponents(sections: Array<{ key: SectionKey; content: string }>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (name: string | null) => {
    if (!name || out.length >= 4) return
    const k = name.toLowerCase()
    if (seen.has(k)) return
    seen.add(k)
    out.push(name)
  }
  const fromSection = (key: SectionKey) => {
    const sec = sections.find(s => s.key === key)
    if (!sec) return
    sec.content.split('\n').forEach(line => push(cleanComponentName(line)))
  }
  fromSection('PARTS NEEDED')
  if (out.length === 0) fromSection('MOST LIKELY CAUSES')
  return out.slice(0, 4)
}

interface VisualButton { label: string; query: string }

function VisualReference({ buttons }: { buttons: VisualButton[] }) {
  if (buttons.length === 0) return null
  return (
    <div className="rounded-xl p-5" style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}>
      <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
        Visual Reference
      </p>
      <p className="text-xs mb-3" style={{ color: 'var(--hd-text-faint)' }}>
        Opens Google Images (SafeSearch on) in a new tab — diagrams &amp; component locations.
      </p>
      <div className="flex flex-wrap gap-2">
        {buttons.map((b, i) => (
          <a
            key={i}
            href={buildImageSearchUrl(b.query)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs px-3 py-2 rounded-lg transition-colors"
            style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text-muted)' }}
          >
            {b.label}
          </a>
        ))}
      </div>
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

const ALL_TABS: readonly ActiveTab[] = ['reefer', 'truck', 'electrical', 'procedures', 'parts', 'trailer', 'threads', 'abs']

export default function HDQuickWrenchPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {

  const router = useRouter()
  const reeferSurface = isReeferSurfacePath(usePathname())

  // ── Tab ──
  // ?tab=truck (or trailer, ...) opens that tab on first paint, server render included, so
  // a link - and the smoke suite, which reads rendered HTML - can reach a tab other than
  // Reefer. Anything else, or a tab /reefer does not carry, opens Reefer as before.
  const sp = searchParams ? use(searchParams) : {}
  const tabParam = typeof sp.tab === 'string' ? sp.tab : ''
  const initialTab: ActiveTab = (ALL_TABS as readonly string[]).includes(tabParam)
    && (!reeferSurface || REEFER_SURFACE_TABS.includes(tabParam as ActiveTab)) ? tabParam as ActiveTab : 'reefer'
  const [activeTab, setActiveTabRaw] = useState<ActiveTab>(initialTab)
  // Every tab change goes through here, so on /reefer no path - a tab button or a
  // hand-off like "Open Trailer Systems" - can land on a tab Reefer does not carry.
  const setActiveTab = (t: ActiveTab) =>
    setActiveTabRaw(reeferSurface && !REEFER_SURFACE_TABS.includes(t) ? 'reefer' : t)

  // Seed text for the Trailer Systems panel. Set when the Parts Ref panel hands a
  // search across ("brake chamber" typed at the parts counter, trailer specs matched),
  // so the tech lands on the trailer tab with the same query already run.
  const [trailerQuery, setTrailerQuery] = useState('')

  // Trailer ABS session history — the last 5 diagnoses, held here rather than inside
  // TrailerABSPanel so switching tabs (which unmounts the panel) does not lose them.
  // In memory only: a page reload starts empty, by design.
  const [absHistory, setAbsHistory] = useState<ABSHistoryEntry[]>([])

  // ── Calculator state ──
  const [calcOpen,            setCalcOpen]            = useState(false)
  const [calcAmbient,         setCalcAmbient]         = useState('')
  const [calcSetpoint,        setCalcSetpoint]        = useState('')
  const [calcRefrigerant,     setCalcRefrigerant]     = useState<RefrigerantType>('R-404A')
  const [calcActualBoxTemp,   setCalcActualBoxTemp]   = useState('')
  const [calcActualSuction,   setCalcActualSuction]   = useState('')
  const [calcActualDischarge, setCalcActualDischarge] = useState('')

  // ── Reefer state ──
  const [manufacturer,         setManufacturer]         = useState<Manufacturer>('Thermo King')
  const [unitType,             setUnitType]             = useState<UnitType>('trailer')
  const [model,                setModel]                = useState('')
  const [serialNumber,         setSerialNumber]         = useState('')
  const [alarmCode,            setAlarmCode]            = useState('')
  const [displayMessage,       setDisplayMessage]       = useState('')
  const [additionalAlarmInput, setAdditionalAlarmInput] = useState('')
  const [symptom,              setSymptom]              = useState('')
  const [loading,              setLoading]              = useState(false)
  const [loadingMessage,       setLoadingMessage]       = useState('Looking up alarm codes...')
  const loadingStartRef = useRef<number>(0)
  const [analysis,             setAnalysis]             = useState<string | null>(null)
  const [tkSources,            setTkSources]            = useState<TKSource[]>([])
  const [codeStatus,           setCodeStatus]           = useState<'verified' | 'ai' | 'unverified'>('ai')
  const [alarmPattern,         setAlarmPattern]         = useState<AlarmPattern | null>(null)
  const [disclaimer,           setDisclaimer]           = useState<string | null>(null)
  const [error,                setError]                = useState<string | null>(null)

  // ── Unit profile / BM lookup state (optional reefer fields) ──
  const [bmNumber,             setBmNumber]             = useState('')   // TK build number
  const [modelNumber,          setModelNumber]          = useState('')   // Carrier build number
  // THIS JOB'S hour meter: only what the tech types (or puts there with Use it). It is
  // never filled from the unit profile or the unit record (Brock, Nov 9) - a July number
  // in this box read as today's.
  const [engineHours,          setEngineHours]          = useState('')
  // The tech's saved unit profile's LAST reading and when it was saved - shown under
  // Engine Hours as "(not this job's)", never put in the box.
  const [profileLastHours,     setProfileLastHours]     = useState<{ hours: number; savedAt: string | null } | null>(null)
  // The shared customer block above the tabs, and a unit picked from HD Intel Hub.
  const [qwCustomer,           setQwCustomer]           = useState<QwCustomer>(EMPTY_QW_CUSTOMER)
  const [qwUnit,               setQwUnit]               = useState<QwUnit | null>(null)
  // The reefer unit is identified by its unit number or serial (HD is not VIN-first).
  const [unitNumber,           setUnitNumber]           = useState('')
  // The truck or trailer the reefer is on - a different machine, its own secondary block.
  const [reeferTruckMake,      setReeferTruckMake]      = useState('')
  const [reeferTruckModel,     setReeferTruckModel]     = useState('')
  const [reeferTruckYear,      setReeferTruckYear]      = useState('')
  const [reeferTruckVin,       setReeferTruckVin]       = useState('')
  // Set by a unit pick: run the serial lookup once the picked serial is in state.
  const [unitLookupPending,    setUnitLookupPending]    = useState(false)
  const [profileNotes,         setProfileNotes]         = useState('')
  const [includeDiagFee,       setIncludeDiagFee]       = useState(true)

  // The tech's configured HD labor rate, so every price on this screen and every
  // pushed quote/work order/invoice carries their real rate. NULL until Settings
  // answers, or when no rate is set - never a made-up 125.
  const [laborRate,            setLaborRate]            = useState<number | null>(null)
  // The shop's diagnostic fee (migration 156), when it has set one. null means it has
  // not, and the fee stays priced at one hour of labor - which is what this screen did
  // before the setting existed. NOT collapsed to 0: a shop that charges nothing to
  // diagnose and a shop that never answered are different, and only one of them wants
  // an hour of labor put on the quote.
  const [diagnosticFee,        setDiagnosticFee]        = useState<number | null>(null)
  useEffect(() => {
    fetch('/api/hd/settings')
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        const rate = Number(d?.settings?.hd_labor_rate)
        if (Number.isFinite(rate) && rate > 0) setLaborRate(rate)
        const fee = d?.settings?.hd_diagnostic_fee
        if (fee !== null && fee !== undefined && Number.isFinite(Number(fee))) setDiagnosticFee(Number(fee))
      })
      .catch(() => {})
  }, [])

  // ── Parts Manager (shared reefer/truck) ──
  const [partsResult,          setPartsResult]          = useState<string | null>(null)
  const [showDelivery,         setShowDelivery]         = useState(false)
  const [partsLoading,         setPartsLoading]         = useState(false)
  const [partsError,           setPartsError]           = useState<string | null>(null)

  // ── Suggested Repairs (shared reefer/truck) ──
  const [repairItems,          setRepairItems]          = useState<RepairItem[]>([])
  const [repairLoading,        setRepairLoading]        = useState(false)
  const [selectedRepairIds,    setSelectedRepairIds]    = useState<string[]>([])
  const [unitLookupLoading,    setUnitLookupLoading]    = useState(false)
  const [identifiedModel,      setIdentifiedModel]      = useState<string | null>(null)
  const [identifiedRefrigerant, setIdentifiedRefrigerant] = useState<string | null>(null)

  // ── Alarm Code Lookup state ──
  const [acOpen,    setAcOpen]    = useState(false)
  const [acManuf,   setAcManuf]   = useState<'TK' | 'Carrier'>('TK')
  const [acFamily,  setAcFamily]  = useState('All')
  const [acCode,    setAcCode]    = useState('')
  const [acText,    setAcText]    = useState('')
  const [acMode,    setAcMode]    = useState<'code' | 'text'>('code')
  const [acLoading, setAcLoading] = useState(false)
  const [acResults, setAcResults] = useState<AlarmCodeResult[]>([])
  const [acWarning, setAcWarning] = useState<string | null>(null)
  const [acError,   setAcError]   = useState<string | null>(null)

  // ── Truck state ──
  const [vin,               setVin]               = useState('')
  // The truck or trailer's odometer, taken where the VIN is entered and carried to the
  // quote / invoice as the reading at this service (migration 183). Optional.
  const [odometer,          setOdometer]          = useState('')
  const [vinLoading,        setVinLoading]        = useState(false)
  const [vinError,          setVinError]          = useState<string | null>(null)
  const [vinDecoded,        setVinDecoded]        = useState<string | null>(null)
  const [vehicleYear,       setVehicleYear]       = useState('')
  const [vehicleMake,       setVehicleMake]       = useState('')
  const [vehicleModel,      setVehicleModel]      = useState('')
  const [vehicleEngine,     setVehicleEngine]     = useState('')
  const [truckBrand,        setTruckBrand]        = useState<EngineBrand>('Cummins')
  const [engineModel,       setEngineModel]       = useState('')
  const [spn,               setSpn]               = useState('')
  const [fmi,               setFmi]               = useState('')
  const [truckSymptom,      setTruckSymptom]      = useState('')
  const [fmiGuideOpen,      setFmiGuideOpen]      = useState(false)
  const [truckLoading,      setTruckLoading]      = useState(false)
  const [truckLoadingMsg,   setTruckLoadingMsg]   = useState('Analyzing fault code...')
  const truckLoadingRef = useRef<number>(0)
  const [truckAnalysis,     setTruckAnalysis]     = useState<string | null>(null)
  // Typed jobs (lib/hd/typed-job), every tab's, kept here so a tab switch keeps them.
  const [typedJobs,         setTypedJobs]         = useState<TypedJob[]>([])
  // The trailer a Trailer Systems typed job is on. Told to the guide; carried to the quote.
  const [trailerYear,       setTrailerYear]       = useState('')
  const [trailerMake,       setTrailerMake]       = useState('')
  const [trailerModel,      setTrailerModel]      = useState('')
  const [trailerVin,        setTrailerVin]        = useState('')
  const [truckDisclaimer,   setTruckDisclaimer]   = useState<string | null>(null)
  const [truckError,        setTruckError]        = useState<string | null>(null)

  // ── Electrical state ──
  const [elecTopic,     setElecTopic]     = useState<ElectricalTopic>('Fault Tracing')
  const [elecQuestion,  setElecQuestion]  = useState('')
  const [elecLoading,   setElecLoading]   = useState(false)
  const [elecLoadingMsg,setElecLoadingMsg]= useState('Searching electrical knowledge base...')
  const elecLoadingRef = useRef<number>(0)
  const [elecAnalysis,  setElecAnalysis]  = useState<string | null>(null)
  const [elecError,     setElecError]     = useState<string | null>(null)

  // ── What each tab's current result was run on, for "Save to job" (migration 196) ──
  // Captured when the result arrives, so editing the form afterwards cannot relabel a
  // saved snapshot. Null while a result is loading or after it is cleared, which hides
  // the Save control. Separate from the localStorage hand-off, which is unchanged.
  const [qwSnapMeta, setQwSnapMeta] = useState<Record<SnapshotTool, SnapshotMeta | null>>({
    reefer: null, truck: null, electrical: null,
  })
  const setSnapMeta = (tool: SnapshotTool, meta: SnapshotMeta | null) =>
    setQwSnapMeta(m => ({ ...m, [tool]: meta }))

  // ── Resume card: the last saved result, offered, never restored on its own ──
  // A tech starting a new job must not be shown the previous truck's results
  // without asking, so the saved result only renders after an explicit tap.
  const [savedQw, setSavedQw] = useState<SavedQwResult | null>(null)
  useEffect(() => {
    const saved = readSavedQwResult()
    // On /reefer only the Reefer tab exists, so only a reefer result can be shown.
    if (saved && reeferSurface && saved.tab !== 'reefer') return
    setSavedQw(saved)
  }, [reeferSurface])

  function dismissSavedQw() {
    // Hide this result's card only. The result itself stays saved: the HD quote
    // form reads the same key for "Pull from QuickWrench".
    if (savedQw) {
      try { localStorage.setItem(QW_RESUME_DISMISSED_KEY, savedQw.timestamp) } catch {}
    }
    setSavedQw(null)
  }

  function restoreSavedQw() {
    const saved = savedQw
    if (!saved) return
    setSavedQw(null)
    // A restored result can be saved to a job too, labelled with what it was run on
    // and when - not with the form, which the restore clears.
    setSnapMeta(saved.tab, {
      manufacturer: saved.manufacturer || null,
      model:        saved.model || null,
      symptom:      saved.symptom || null,
      captured_at:  saved.timestamp,
    })
    // The same clean slate a tab change gives, then the result in that tab's view.
    setTrailerQuery('')
    setPartsResult(null)
    setPartsError(null)
    setRepairItems([])
    setSelectedRepairIds([])
    setActiveTab(saved.tab)
    if (saved.tab === 'reefer') {
      // Part vendor links follow the manufacturer, so it comes back with the result.
      // Code provenance, alarm pattern and sources were never saved: the card shows
      // the plain AI-assisted badge rather than claiming a verification it cannot prove.
      // Switching manufacturer clears the model exactly as the manufacturer buttons do,
      // so the form never pairs a Carrier result with a Thermo King model.
      if (saved.manufacturer !== manufacturer) {
        setManufacturer(saved.manufacturer as Manufacturer)
        setModel('')
        setIdentifiedModel(null)
        setIdentifiedRefrigerant(null)
      }
      setError(null)
      setTkSources([])
      setCodeStatus('ai')
      setAlarmPattern(null)
      setDisclaimer(null)
      setAnalysis(saved.analysis)
      loadRepairItems(guessRepairCategory(saved.analysis), 'reefer')
    } else if (saved.tab === 'truck') {
      // Same rule as the brand buttons: a new brand clears the engine model.
      if (saved.manufacturer !== truckBrand) {
        setTruckBrand(saved.manufacturer as EngineBrand)
        setEngineModel('')
      }
      setTruckError(null)
      setTruckDisclaimer(TRUCK_DISCLAIMER)
      setTruckAnalysis(saved.analysis)
      loadRepairItems(null, 'truck')
    } else {
      setElecError(null)
      setElecAnalysis(saved.analysis)
    }
  }

  // ── Calculator derived values ──
  const ambientNum       = parseFloat(calcAmbient)
  const setpointNum      = parseFloat(calcSetpoint)
  const actualBoxTempNum = parseFloat(calcActualBoxTemp)
  const hasCalcInputs    = !isNaN(ambientNum) && !isNaN(setpointNum)
  const isPulldown       = !isNaN(actualBoxTempNum) && !isNaN(setpointNum) && actualBoxTempNum > setpointNum + 10
  const suctionTempToUse = isPulldown ? actualBoxTempNum : setpointNum
  const [suctionLow,   suctionHigh]   = hasCalcInputs ? interpolatePressure(suctionTempToUse, SUCTION_REFS[calcRefrigerant])   : [0, 0]
  const [dischargeLow, dischargeHigh] = hasCalcInputs ? interpolatePressure(ambientNum,        DISCHARGE_REFS[calcRefrigerant]) : [0, 0]
  const actualSuction    = parseFloat(calcActualSuction)
  const actualDischarge  = parseFloat(calcActualDischarge)
  const hasSuctionActual    = !isNaN(actualSuction)
  const hasDischargeActual  = !isNaN(actualDischarge)
  const suctionInRange      = hasSuctionActual   && actualSuction   >= suctionLow   && actualSuction   <= suctionHigh
  const dischargeInRange    = hasDischargeActual && actualDischarge >= dischargeLow && actualDischarge <= dischargeHigh

  const gaugeDiag = useMemo(() => {
    if (!hasSuctionActual || !hasDischargeActual) return null
    return runGaugeDiagnostic({
      actualSuction,
      actualDischarge,
      suctionLow:    hasCalcInputs ? suctionLow    : undefined,
      suctionHigh:   hasCalcInputs ? suctionHigh   : undefined,
      dischargeLow:  hasCalcInputs ? dischargeLow  : undefined,
      dischargeHigh: hasCalcInputs ? dischargeHigh : undefined,
      ambientTemp:   isNaN(ambientNum)       ? undefined : ambientNum,
      boxTemp:       isNaN(actualBoxTempNum) ? undefined : actualBoxTempNum,
    })
  }, [actualSuction, actualDischarge, hasSuctionActual, hasDischargeActual,
      hasCalcInputs, suctionLow, suctionHigh, dischargeLow, dischargeHigh,
      ambientNum, actualBoxTempNum])

  // Extract pattern/severity outside JSX so TypeScript can narrow without IIFE
  const diagPattern = gaugeDiag ? gaugeDiag.pattern : null
  const diagSev     = diagPattern ? SEVERITY_CONFIG[diagPattern.severity] : null

  const modelGroups =
    manufacturer === 'Thermo King'
      ? unitType === 'truck' ? TK_TRUCK_GROUPS : TK_TRAILER_GROUPS
      : unitType === 'truck' ? CT_TRUCK_GROUPS : CT_TRAILER_GROUPS

  // Whether the current model value is one of the dropdown options — when a BM
  // lookup auto-fills a model that isn't in the canonical list, we inject it as
  // a synthetic option so the <select> can still display it.
  const modelInGroups = modelGroups.some(g => g.models.includes(model))

  const truckModelOptions = ENGINE_MODELS[truckBrand] ?? []

  // ── Loading message effects ──
  useEffect(() => {
    if (!loading) return
    setLoadingMessage('Looking up alarm codes...')
    const interval = setInterval(() => {
      const elapsed = (Date.now() - loadingStartRef.current) / 1000
      if      (elapsed < 5)  setLoadingMessage('Looking up alarm codes...')
      else if (elapsed < 10) setLoadingMessage('Searching technical databases...')
      else if (elapsed < 20) setLoadingMessage('Generating diagnostic analysis...')
      else                   setLoadingMessage('Almost ready — complex multi-alarm analysis takes a moment...')
    }, 1000)
    return () => clearInterval(interval)
  }, [loading])

  useEffect(() => {
    if (!truckLoading) return
    setTruckLoadingMsg('Analyzing fault code...')
    const interval = setInterval(() => {
      const elapsed = (Date.now() - truckLoadingRef.current) / 1000
      if      (elapsed < 5)  setTruckLoadingMsg('Analyzing fault code...')
      else if (elapsed < 12) setTruckLoadingMsg('Searching diagnostic databases...')
      else if (elapsed < 22) setTruckLoadingMsg('Generating repair procedure...')
      else                   setTruckLoadingMsg('Almost ready...')
    }, 1000)
    return () => clearInterval(interval)
  }, [truckLoading])

  useEffect(() => {
    if (!elecLoading) return
    setElecLoadingMsg('Searching electrical knowledge base...')
    const interval = setInterval(() => {
      const elapsed = (Date.now() - elecLoadingRef.current) / 1000
      if      (elapsed < 5)  setElecLoadingMsg('Searching electrical knowledge base...')
      else if (elapsed < 12) setElecLoadingMsg('Building field diagnosis...')
      else                   setElecLoadingMsg('Almost ready...')
    }, 1000)
    return () => clearInterval(interval)
  }, [elecLoading])

  // ── Alarm Code Lookup ──
  async function handleAlarmLookup() {
    const codeVal = acCode.trim()
    const textVal = acText.trim()
    if (acMode === 'code' && !codeVal) return
    if (acMode === 'text' && !textVal) return

    setAcLoading(true)
    setAcResults([])
    setAcWarning(null)
    setAcError(null)

    const params = new URLSearchParams({ manufacturer: acManuf })
    const resolvedFamily = acManuf === 'TK' ? '' : acFamily !== 'All' ? acFamily : ''
    if (resolvedFamily) params.set('unit_family', resolvedFamily)
    if (acMode === 'code') params.set('alarm_code', codeVal)
    else params.set('display_text', textVal)

    try {
      const res  = await fetch(`/api/hd/alarm-codes?${params}`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Lookup failed')
      setAcResults(data.results ?? [])
      setAcWarning(data.multi_family_warning ?? null)
    } catch (e) {
      setAcError(e instanceof Error ? e.message : 'Lookup failed')
    } finally {
      setAcLoading(false)
    }
  }

  // ── Unit profile / BM lookup ──
  // Fires when a BM (TK) / model number (Carrier) or serial is entered. Looks up
  // the tech's own private profile AND the global BM map, then auto-fills.
  useEffect(() => {
    if (!unitLookupPending) return
    setUnitLookupPending(false)
    void lookupUnit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unitLookupPending])

  async function lookupUnit() {
    const manufCode = manufacturer === 'Thermo King' ? 'TK' : 'Carrier'
    const build  = (manufCode === 'TK' ? bmNumber : modelNumber).trim()
    const serial = serialNumber.trim()
    if (!build && !serial) return

    setUnitLookupLoading(true)
    setProfileLastHours(null)
    try {
      const params = new URLSearchParams({ manufacturer: manufCode })
      if (build)  params.set('bm_number', build)
      if (serial) params.set('serial_number', serial)

      const res = await fetch(`/api/hd/unit-profile?${params}`)
      if (!res.ok) return
      const data = await res.json() as {
        profile: { unit_model?: string | null; refrigerant_type?: string | null; engine_hours?: number | null; notes?: string | null; updated_at?: string | null } | null
        bmMap:   { unit_model?: string | null; refrigerant_type?: string | null; known_parts?: string | null } | null
      }

      if (data.bmMap) {
        // Global match — show the green banner and auto-fill the unit model.
        setIdentifiedModel(data.bmMap.unit_model ?? null)
        setIdentifiedRefrigerant(data.bmMap.refrigerant_type ?? null)
        if (data.bmMap.unit_model) setModel(data.bmMap.unit_model)
      } else {
        setIdentifiedModel(null)
        setIdentifiedRefrigerant(null)
      }

      if (data.profile) {
        // The tech's own saved unit - notes (and model, if the global map didn't
        // already provide one). Its hours are the unit's LAST reading: offered under
        // Engine Hours with the date it was saved, NEVER put in the box.
        const lastH = Number(data.profile.engine_hours)
        if (data.profile.engine_hours != null && Number.isFinite(lastH) && lastH > 0) {
          setProfileLastHours({ hours: lastH, savedAt: data.profile.updated_at ?? null })
        }
        if (data.profile.notes) setProfileNotes(data.profile.notes)
        if (!data.bmMap && data.profile.unit_model) setModel(data.profile.unit_model)
      }
    } catch {
      // Lookup is a convenience — never block the tech if it fails.
    } finally {
      setUnitLookupLoading(false)
    }
  }

  // ── Reefer submit ──
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!model || (!alarmCode && !symptom)) return
    loadingStartRef.current = Date.now()
    setLoading(true)
    setAnalysis(null)
    setSnapMeta('reefer', null)
    setTkSources([])
    setCodeStatus('ai')
    setAlarmPattern(null)
    setDisclaimer(null)
    setError(null)
    setPartsResult(null)   // never show stale parts under a new result
    setPartsError(null)
    setRepairItems([])
    setSelectedRepairIds([])

    const additionalAlarmCodes = additionalAlarmInput
      .split(',')
      .map(c => c.trim())
      .filter(Boolean)

    try {
      const res = await fetch('/api/hd/quickwrench', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          mode: 'reefer',
          manufacturer, model, unitType,
          alarmCode, additionalAlarmCodes,
          symptom, serialNumber,
          display_message: displayMessage,
        }),
      })

      const text = await res.text()
      let json: Record<string, unknown> = {}
      try {
        json = JSON.parse(text) as Record<string, unknown>
      } catch {
        throw new Error(`Server returned an unexpected response (status ${res.status}). Please try again.`)
      }

      if (!res.ok) {
        throw new Error(typeof json.error === 'string' ? json.error : `Request failed (${res.status})`)
      }

      const reeferAnalysis = typeof json.analysis === 'string' ? json.analysis : null
      setAnalysis(reeferAnalysis)
      if (reeferAnalysis) loadRepairItems(guessRepairCategory(reeferAnalysis), 'reefer')
      if (reeferAnalysis) {
        try {
          localStorage.setItem('hd_last_quickwrench_result', JSON.stringify({
            analysis:      reeferAnalysis,
            timestamp:     new Date().toISOString(),
            manufacturer,
            model:         `${manufacturer} ${model}`,
            symptom:       symptom || alarmCode,
          }))
        } catch {}
      }
      if (reeferAnalysis) setSnapMeta('reefer', {
        manufacturer, model: `${manufacturer} ${model}`, symptom: symptom || alarmCode,
        captured_at: new Date().toISOString(),
      })
      setTkSources(Array.isArray(json.tk_sources) ? json.tk_sources as TKSource[] : [])
      setCodeStatus(
        json.code_status === 'verified' || json.code_status === 'unverified'
          ? json.code_status
          : 'ai'
      )
      setAlarmPattern(
        json.alarm_pattern != null && typeof json.alarm_pattern === 'object'
          ? json.alarm_pattern as AlarmPattern
          : null
      )
      setDisclaimer(typeof json.disclaimer === 'string' ? json.disclaimer : null)

      // Auto-save the unit profile (and contribute to the global BM map) — but
      // ONLY when the tech actually entered a BM/serial. Never persist an empty
      // profile. Fire-and-forget: a save failure must not break the diagnostic.
      const manufCode = manufacturer === 'Thermo King' ? 'TK' : 'Carrier'
      const build = (manufCode === 'TK' ? bmNumber : modelNumber).trim()
      if (build || serialNumber.trim()) {
        try {
          await fetch('/api/hd/unit-profile', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({
              manufacturer:     manufCode,
              serial_number:    serialNumber.trim() || null,
              bm_number:        manufCode === 'TK'      ? (bmNumber.trim()    || null) : null,
              model_number:     manufCode === 'Carrier' ? (modelNumber.trim() || null) : null,
              unit_model:       model || null,
              refrigerant_type: identifiedRefrigerant,
              // Only a reading the tech typed. Sending null for an empty box would
              // erase the profile's last reading and its date (unit-profile route).
              ...(engineHours.trim() ? { engine_hours: engineHours.trim() } : {}),
              notes:            profileNotes.trim() || null,
            }),
          })
        } catch {}
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  // ── VIN decode (NHTSA) — optional; auto-populates year/make/model/engine ──
  async function decodeVin() {
    const v = vin.trim().toUpperCase()
    if (v.length !== 17) {
      setVinError('VIN not found — please enter vehicle info manually')
      setVinDecoded(null)
      return
    }
    setVinLoading(true)
    setVinError(null)
    try {
      const res  = await fetch(`/api/hd/quickwrench/vin/${v}`)
      const json = await res.json()
      if (!res.ok || !json.vehicle) {
        setVinError(typeof json.error === 'string' ? json.error : 'VIN not found — please enter vehicle info manually')
        setVinDecoded(null)
        return
      }
      const vehicle = json.vehicle as { year?: string; make?: string; model?: string; engine?: string | null }
      if (vehicle.year)   setVehicleYear(vehicle.year)
      if (vehicle.make)   setVehicleMake(vehicle.make)
      if (vehicle.model)  setVehicleModel(vehicle.model)
      setVehicleEngine(vehicle.engine ?? '')
      setVinDecoded(
        [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') +
        (vehicle.engine ? ` — ${vehicle.engine}` : '')
      )
    } catch {
      setVinError('VIN not found — please enter vehicle info manually')
      setVinDecoded(null)
    } finally {
      setVinLoading(false)
    }
  }

  // ── Truck submit ──
  async function handleTruckSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!engineModel || (!spn && !fmi && !truckSymptom)) return
    truckLoadingRef.current = Date.now()
    setTruckLoading(true)
    setTruckAnalysis(null)
    setSnapMeta('truck', null)
    setTruckDisclaimer(null)
    setTruckError(null)
    setPartsResult(null)   // never show stale parts under a new result
    setPartsError(null)
    setRepairItems([])
    setSelectedRepairIds([])

    try {
      const res = await fetch('/api/hd/truck-diagnostic', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          truckBrand, engineModel, spn, fmi, symptom: truckSymptom,
          vehicleYear, vehicleMake, vehicleModel, vehicleEngine,
        }),
      })

      // Auth / validation failures come back as JSON, not a stream.
      if (!res.ok || !res.body) {
        let msg = `Request failed (${res.status})`
        try {
          const j = await res.json() as { error?: unknown }
          if (typeof j.error === 'string') msg = j.error
        } catch {}
        throw new Error(msg)
      }

      // Stream the diagnostic text in as it arrives.
      const reader  = res.body.getReader()
      const decoder = new TextDecoder()
      let acc = ''
      setTruckLoadingMsg('Searching service data…')
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        acc += decoder.decode(value, { stream: true })
        setTruckAnalysis(acc)   // live update — card renders and grows
      }
      acc += decoder.decode()   // flush any trailing bytes
      setTruckAnalysis(acc)
      setTruckDisclaimer(TRUCK_DISCLAIMER)
      if (acc.trim()) loadRepairItems(null, 'truck')

      if (acc.trim()) {
        try {
          localStorage.setItem('hd_last_quickwrench_result', JSON.stringify({
            analysis:      acc,
            timestamp:     new Date().toISOString(),
            manufacturer:  truckBrand,
            model:         `${truckBrand} ${engineModel}`,
            symptom:       truckSymptom || [spn && `SPN ${spn}`, fmi && `FMI ${fmi}`].filter(Boolean).join(' '),
          }))
        } catch {}
      }
      // Only once the stream has finished: a half-streamed result is never offered.
      if (acc.trim()) setSnapMeta('truck', {
        manufacturer: truckBrand, model: `${truckBrand} ${engineModel}`,
        symptom: truckSymptom || [spn && `SPN ${spn}`, fmi && `FMI ${fmi}`].filter(Boolean).join(' '),
        captured_at: new Date().toISOString(),
      })
    } catch (err) {
      setTruckError(err instanceof Error ? err.message : 'Something went wrong. Please try again.')
    } finally {
      setTruckLoading(false)
    }
  }

  // ── Electrical submit ──
  async function handleElecSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!elecQuestion.trim()) return
    elecLoadingRef.current = Date.now()
    setElecLoading(true)
    setElecAnalysis(null)
    setSnapMeta('electrical', null)
    setElecError(null)

    try {
      const res = await fetch('/api/hd/quickwrench', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ mode: 'electrical', topic: elecTopic, question: elecQuestion }),
      })
      const text = await res.text()
      let json: Record<string, unknown> = {}
      try { json = JSON.parse(text) as Record<string, unknown> } catch {
        throw new Error(`Server returned an unexpected response (status ${res.status}). Please try again.`)
      }
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `Request failed (${res.status})`)
      const elecAnalysisResult = typeof json.analysis === 'string' ? json.analysis : null
      setElecAnalysis(elecAnalysisResult)
      if (elecAnalysisResult) {
        try {
          localStorage.setItem('hd_last_quickwrench_result', JSON.stringify({
            analysis:      elecAnalysisResult,
            timestamp:     new Date().toISOString(),
            manufacturer:  'Electrical Systems',
            model:         elecTopic,
            symptom:       elecQuestion,
          }))
        } catch {}
      }
      if (elecAnalysisResult) setSnapMeta('electrical', {
        manufacturer: 'Electrical Systems', model: elecTopic, symptom: elecQuestion,
        captured_at: new Date().toISOString(),
      })
    } catch (err) {
      setElecError(err instanceof Error ? err.message : 'Something went wrong. Please try again.')
    } finally {
      setElecLoading(false)
    }
  }

  const primaryTkSource = tkSources[0] ?? null
  const parsedSections  = analysis ? parseAnalysis(analysis) : []
  const truckParsedSections = truckAnalysis ? parseAnalysis(truckAnalysis) : []
  const elecParsedSections  = elecAnalysis  ? parseAnalysis(elecAnalysis)  : []

  // ── Visual Reference buttons (image search) ──
  // Reefer: ${manufacturer} ${unit_model} ${component} wiring diagram location
  //         + ${manufacturer} ${unit_model} Code ${alarm_code} troubleshooting
  const reeferComponents = analysis ? extractComponents(parsedSections) : []
  const reeferVisualButtons: VisualButton[] = [
    ...reeferComponents.map(c => ({
      label: `${c} — diagram & location`,
      query: tightQuery([manufacturer, model, c, 'wiring diagram location']),
    })),
    ...(alarmCode.trim()
      ? [{
          label: `Code ${alarmCode.trim()} — troubleshooting`,
          query: tightQuery([manufacturer, model, `Code ${alarmCode.trim()}`, 'troubleshooting']),
        }]
      : []),
  ]

  // Truck: ${year} ${make} ${model} ${engine_brand} ${engine_model} ${component} location wiring diagram
  //        + ${engine_brand} ${engine_model} SPN ${spn} FMI ${fmi} diagnostic
  const truckComponents = truckAnalysis ? extractComponents(truckParsedSections) : []
  const truckCodeLabel = [spn.trim() ? `SPN ${spn.trim()}` : null, fmi.trim() ? `FMI ${fmi.trim()}` : null]
    .filter(Boolean).join(' ')
  const truckVisualButtons: VisualButton[] = [
    ...truckComponents.map(c => ({
      label: `${c} — diagram & location`,
      query: tightQuery([vehicleYear, vehicleMake, vehicleModel, truckBrand, engineModel, c, 'location wiring diagram']),
    })),
    ...((spn.trim() || fmi.trim())
      ? [{
          label: `${truckCodeLabel} — diagnostic`,
          query: tightQuery([truckBrand, engineModel, spn.trim() ? `SPN ${spn.trim()}` : null, fmi.trim() ? `FMI ${fmi.trim()}` : null, 'diagnostic']),
        }]
      : []),
  ]

  // ── Push-to-workflow ──
  // Writes the standard hd_guided_diagnostic_prefill object and navigates to the
  // chosen destination, whose consumer hook reads the key on mount and clears it.
  // Every destination gets the same payload; each reads the parts it can use.
  function pushPrefill(prefill: Record<string, unknown>, dest: WorkflowDest) {
    try { localStorage.setItem('hd_guided_diagnostic_prefill', JSON.stringify(prefill)) } catch {}
    router.push(WORKFLOW_DESTS[dest])
  }

  // THE DIAGNOSTIC FEE IS ONE FIELD, NEVER A LINE AND A FIELD (lib/hd/diagnostic-charge).
  // The quote and the invoice both have a diagnostic-fee field, and the quote form ticks
  // the shop's fee from Settings by itself - so the 1-hour "Diagnostic Fee" labor line
  // this used to send the quote landed ON TOP of that fee: $145 + $145. Both now get the
  // fee decision (the box on this screen) and no line. Only the work order, which has no
  // diagnostic fee field at booking, still gets the labor line.
  // hasDiagnosis false: a push of typed jobs only - nothing was diagnosed, so no fee.
  function diagFeeFields(dest: WorkflowDest, hasDiagnosis = true) {
    return dest !== 'work_order'
      // The shop's own fee when it has set one; an hour of labor otherwise, which is
      // what this screen priced it at before there was anywhere to say otherwise.
      ? { ...(laborRate != null ? { labor_rate: laborRate } : {}), include_diagnostic: hasDiagnosis && includeDiagFee,
          ...((diagnosticFee ?? laborRate) != null ? { diagnostic_fee: diagnosticFee ?? laborRate } : {}) }
      // No rate known: the destination form prices at the shop's rate from Settings.
      : (laborRate != null ? { labor_rate: laborRate } : {})
  }

  // Marked, so the scheduler bills it but never counts it as job hours (HDCalendarClient):
  // a fee is not time the job takes.
  const DIAG_FEE_LINE = (): HandoffLine => ({
    id:                     crypto.randomUUID(),
    type:                   'labor' as const,
    description:            'Diagnostic Fee',
    book_hours:             1.0, book_hours_max:   1.0,
    mobile_hours:           1.0, mobile_hours_max: 1.0,
    requires_refrigeration: false,
    recharge_added:         false,
    part_number: '', quantity: 1, unit_cost: 0,
    amount: 0, amount_max: 0,
    diagnostic_fee_line:    true,
  })

  // The unit's last known hours: the picked Intel Hub unit's record, else the profile's.
  function reeferLastKnown(): number | null {
    const u = Number(qwUnit?.total_hours)
    if (qwUnit && Number.isFinite(u) && u > 0) return u
    return profileLastHours?.hours ?? null
  }

  // A unit picked from HD Intel Hub fills the reefer tab - number, serial, manufacturer,
  // model, year, BM number - so none of it is retyped. Its hours do NOT go in Engine
  // Hours. The serial lookup then runs as if the serial had been typed.
  function applyQwUnit(u: QwUnit) {
    setQwUnit(u)
    setUnitNumber(u.unit_number ?? '')
    setSerialNumber(u.serial_number ?? '')
    const m = qwManufacturer(u.manufacturer)
    if (m) setManufacturer(m)
    if (u.model) setModel(u.model)
    if (u.bm_number) setBmNumber(u.bm_number)
    setProfileLastHours(null)
    setUnitLookupPending(true)
  }

  // ── Typed jobs ──
  // Each goes to THIS tab's own route under its own hardened system prompt (lib/hd/
  // typed-job): reefer -> /api/hd/quickwrench; truck and trailer -> /api/hd/truck-
  // diagnostic (a trailer adds the trailer safety addendum there). The machine's fields
  // are sent with it, so the guide knows which machine the job is on.
  function typedJobRequest(equipment: HdEquipment, job: string): { url: string; body: Record<string, unknown> } {
    if (equipment === 'reefer') {
      return { url: '/api/hd/quickwrench', body: { mode: 'reefer', job, manufacturer, model, unitType, serialNumber: serialNumber.trim() } }
    }
    if (equipment === 'truck') {
      return { url: '/api/hd/truck-diagnostic', body: { job, equipment: 'truck', truckBrand, engineModel, vehicleYear, vehicleMake, vehicleModel, vehicleEngine } }
    }
    return { url: '/api/hd/truck-diagnostic', body: { job, equipment: 'trailer', trailerYear, trailerMake, trailerModel, trailerVin } }
  }

  async function fetchTypedJob(id: string, equipment: HdEquipment, job: string) {
    setTypedJobs(js => js.map(j => j.id === id ? { ...j, status: 'loading', error: undefined } : j))
    try {
      const { url, body } = typedJobRequest(equipment, job)
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      let answer = ''
      if ((res.headers.get('content-type') ?? '').includes('application/json')) {
        const j = await res.json().catch(() => ({})) as { error?: unknown; analysis?: unknown }
        if (!res.ok) throw new Error(typeof j.error === 'string' ? j.error : `Request failed (${res.status})`)
        answer = typeof j.analysis === 'string' ? j.analysis : ''
      } else {
        if (!res.ok) throw new Error(`Request failed (${res.status})`)
        answer = await res.text()
      }
      if (!answer.trim()) throw new Error('No answer came back. Try again.')
      // The line starts at the AI's midpoint in tenths; no figure in the answer, no hours.
      const est = parseDiagnosisLabor(answer).mobile
      setTypedJobs(js => js.map(j => j.id === id ? { ...j, status: 'done', analysis: answer, hours: est ? String(est.suggested) : '' } : j))
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'That job could not be answered. Try again.'
      setTypedJobs(js => js.map(j => j.id === id ? { ...j, status: 'error', error: msg } : j))
    }
  }

  function addTypedJob(equipment: HdEquipment, job: string) {
    const id = crypto.randomUUID()
    setTypedJobs(js => [...js, { id, job, equipment, status: 'loading', analysis: '', hours: '' }])
    void fetchTypedJob(id, equipment, job)
  }
  const removeTypedJob = (id: string) => setTypedJobs(js => js.filter(j => j.id !== id))
  const setTypedHours  = (id: string, hours: string) => setTypedJobs(js => js.map(j => j.id === id ? { ...j, hours } : j))
  function retryTypedJob(id: string) {
    const j = typedJobs.find(x => x.id === id)
    if (j) void fetchTypedJob(j.id, j.equipment, j.job)
  }

  /** This tab's answered typed jobs as quote lines, at the hours in their boxes. */
  /** Every part the hand-off's answers list (the diagnosis and this tab's answered typed
   *  jobs), one line each: quantity carried, reason kept, no price, no duplicates. */
  function partLines(diagnosis: string | null, equipment: HdEquipment): HandoffLine[] {
    const typedAnswers = typedJobs.filter(j => j.equipment === equipment && j.status === 'done').map(j => j.analysis)
    return handoffParts([diagnosis, ...typedAnswers]).map(p => ({
      id:                     crypto.randomUUID(),
      type:                   'part' as const,
      description:            p.description,
      book_hours: 0, book_hours_max: 0, mobile_hours: 0, mobile_hours_max: 0,
      requires_refrigeration: false,
      recharge_added:         false,
      part_number:            p.part_number,
      quantity:               p.quantity,
      unit_cost: 0, amount: 0, amount_max: 0,
    }))
  }

  function typedLines(equipment: HdEquipment) {
    return typedJobs
      .filter(j => j.equipment === equipment && j.status === 'done')
      .map(j => typedJobLine({
        id: j.id, job: j.job, equipment, answer: j.analysis,
        hours: j.hours.trim() === '' ? null : Number(j.hours),
      }))
  }

  /** This tab's answered typed jobs as diagnostic snapshots, so their safety warnings
   *  reach the work order's banner (lib/hd/typed-job typedJobSnapshot). */
  function typedSnapshots(equipment: HdEquipment, maker: string, unitModel: string) {
    return typedJobs
      .filter(j => j.equipment === equipment && j.status === 'done')
      .map(j => typedJobSnapshot({ line_id: j.id, job: j.job, equipment, answer: j.analysis, manufacturer: maker, model: unitModel }))
  }

  // The trailer's own hand-off: typed jobs only (Trailer ABS keeps its own). The unit
  // fields are the TRAILER's; there is no truck on this document.
  function pushTrailerTo(dest: WorkflowDest) {
    const typed = typedLines('trailer')
    if (typed.length === 0) return
    pushPrefill({
      complaint:   `Trailer${[trailerYear, trailerMake, trailerModel].some(v => v.trim()) ? ' ' + [trailerYear, trailerMake, trailerModel].map(v => v.trim()).filter(Boolean).join(' ') : ''} — ${typed.map(l => l.description).join('; ')}`,
      diagnosis:   '',
      notes:       '',
      unit_manufacturer: trailerMake.trim(),
      unit_model:        trailerModel.trim(),
      unit_serial:       '',
      ...(trailerYear.trim() ? { unit_year: trailerYear.trim() } : {}),
      truck_make: '', truck_model: '', truck_year: '',
      ...(trailerVin.trim() ? { vin: trailerVin.trim().toUpperCase() } : {}),
      ...customerHandoff(qwCustomer, null, ''),
      service_type: 'Trailer Repair',
      ...diagFeeFields(dest, false),
      lineItems: [...typed, ...partLines(null, 'trailer')],
      typed_job_snapshots: typedSnapshots('trailer', trailerMake, trailerModel),
    }, dest)
  }

  function pushReeferTo(dest: WorkflowDest) {
    // A diagnosis, typed jobs, or both. Typed jobs alone carry no diagnosis line and no fee.
    const typed = typedLines('reefer')
    if (analysis === null && typed.length === 0) return
    const hasDiag = analysis !== null
    // Verified labor times aren't present on the client-side tk_sources payload,
    // so this falls back to standard hours; if a book_time/mobile_time ever ships
    // on that payload it is used automatically.
    const src0       = tkSources[0] as (TKSource & { book_time?: number; mobile_time?: number }) | undefined
    const bookTime   = typeof src0?.book_time   === 'number' ? src0.book_time   : null
    const mobileTime = typeof src0?.mobile_time === 'number' ? src0.mobile_time : null

    const code      = alarmCode.trim()
    const disp      = displayMessage.trim()
    const codeLabel = code ? `Code ${code}` : 'Diagnostic'

    const prefill = {
      complaint:         hasDiag
        ? `${manufacturer} ${model} — ${codeLabel}${disp ? ': ' + disp : ''}`
        : `${manufacturer} ${model} — ${typed.map(l => l.description).join('; ')}`,
      diagnosis:         '',
      notes: [
        bmNumber     ? `BM Number: ${bmNumber}`       : null,
        serialNumber ? `Serial: ${serialNumber}`      : null,
        engineHours  ? `Engine Hours: ${engineHours}` : null,
        profileNotes ? `Unit Notes: ${profileNotes}`  : null,
      ].filter(Boolean).join(' | ') || '',
      unit_manufacturer: manufacturer,
      unit_model:        model,
      // The customer and the unit (lib/hd/qw-handoff) - only the keys that are filled.
      ...customerHandoff(qwCustomer, qwUnit, unitNumber),
      ...(serialNumber.trim()     ? { unit_serial: serialNumber.trim() }     : {}),
      ...(qwUnit?.year != null    ? { unit_year:   String(qwUnit.year) }     : {}),
      ...(reeferTruckMake.trim()  ? { truck_make:  reeferTruckMake.trim() }  : {}),
      ...(reeferTruckModel.trim() ? { truck_model: reeferTruckModel.trim() } : {}),
      ...(reeferTruckYear.trim()  ? { truck_year:  reeferTruckYear.trim() }  : {}),
      ...(reeferTruckVin.trim()   ? { vin:         reeferTruckVin.trim().toUpperCase() } : {}),
      // The hour meter TYPED above is the reading at this service. The unit's last known
      // reading (the picked unit's record, else the tech's unit profile) travels only as
      // unit_hours_last_known, offered under the destination's box - never in it.
      ...(engineHours.trim() ? { unit_hours: engineHours.trim() } : {}),
      ...(!engineHours.trim() && reeferLastKnown() != null ? { unit_hours_last_known: reeferLastKnown() } : {}),
      service_type:      hasDiag ? 'Reefer Diagnostic' : 'Reefer Repair',
      typed_job_snapshots: typedSnapshots('reefer', manufacturer, model),
      ...diagFeeFields(dest, hasDiag),
      lineItems: [
        ...(analysis === null ? [] : [{
          id:                     crypto.randomUUID(),
          type:                   'labor' as const,
          description:            `HD Diagnostic & Repair — ${manufacturer} ${model} ${codeLabel}${disp ? ' (' + disp + ')' : ''}`,
          // A verified code's own times, else the labor the answer states, else none -
          // never the fixed 1.0 book / 1.5 mobile this used to send whatever was said.
          ...diagnosisHours(analysis, { book: bookTime, mobile: mobileTime }),
          equipment_type:         'reefer' as const,
          requires_refrigeration: false,
          recharge_added:         false,
          part_number: '', quantity: 1, unit_cost: 0,
          amount: 0, amount_max: 0,
        }]),
        ...(hasDiag ? buildRepairLines() : []),
        ...typed,
        ...partLines(analysis, 'reefer'),
        ...(hasDiag && includeDiagFee && dest === 'work_order' ? [DIAG_FEE_LINE()] : []),
      ],
    }
    pushPrefill(prefill, dest)
  }

  function pushTruckTo(dest: WorkflowDest) {
    // A diagnosis, typed jobs, or both. Typed jobs alone carry no diagnosis line and no fee.
    const typed = typedLines('truck')
    if (truckAnalysis === null && typed.length === 0) return
    const hasDiag = truckAnalysis !== null
    const spnV      = spn.trim()
    const fmiV      = fmi.trim()
    const codeLabel = [spnV && `SPN ${spnV}`, fmiV && `FMI ${fmiV}`].filter(Boolean).join(' ') || 'Diagnostic'
    const vehicle   = [vehicleYear, vehicleMake, vehicleModel].map(v => v.trim()).filter(Boolean).join(' ')

    const prefill = {
      complaint:         hasDiag
        ? `${truckBrand} ${engineModel} — ${codeLabel}`
        : `${[vehicle, [truckBrand, engineModel].filter(Boolean).join(' ')].filter(Boolean).join(', ')} — ${typed.map(l => l.description).join('; ')}`,
      diagnosis:         '',
      notes: [
        vehicle      ? `Vehicle: ${vehicle}`      : null,
        truckSymptom ? `Symptom: ${truckSymptom}` : null,
      ].filter(Boolean).join(' | ') || '',
      unit_manufacturer: truckBrand,
      unit_model:        engineModel,
      unit_serial:       '',
      truck_make:        vehicleMake.trim(),
      truck_model:       vehicleModel.trim(),
      truck_year:        vehicleYear.trim(),
      // The VIN typed above, and the odometer taken with it - carried, not retyped.
      vin:               vin.trim(),
      vehicle_odometer:  odometer.trim() || null,
      // The customer only: a unit picked above is a reefer unit, and this hand-off's
      // unit fields are the ENGINE's.
      ...customerHandoff(qwCustomer, null, ''),
      service_type:      hasDiag ? 'Truck Engine Diagnostic' : 'Truck Repair',
      typed_job_snapshots: typedSnapshots('truck', vehicleMake.trim() || truckBrand, vehicleModel.trim() || engineModel),
      ...diagFeeFields(dest, hasDiag),
      lineItems: [
        ...(truckAnalysis === null ? [] : [{
          id:                     crypto.randomUUID(),
          type:                   'labor' as const,
          description:            `Truck Engine Diagnostic & Repair — ${truckBrand} ${engineModel} ${codeLabel}`,
          // The "Estimated Labor:" the answer states, its midpoint in tenths, marked
          // ESTIMATED - this was a fixed 1.0 book / 1.5 mobile whatever the AI said.
          ...diagnosisHours(truckAnalysis),
          equipment_type:         'truck' as const,
          requires_refrigeration: false,
          recharge_added:         false,
          part_number: '', quantity: 1, unit_cost: 0,
          amount: 0, amount_max: 0,
        }]),
        ...(hasDiag ? buildRepairLines() : []),
        ...typed,
        ...partLines(truckAnalysis, 'truck'),
        ...(hasDiag && includeDiagFee && dest === 'work_order' ? [DIAG_FEE_LINE()] : []),
      ],
    }
    pushPrefill(prefill, dest)
  }

  // Trailer ABS uses the identical hand-off as reefer and truck: the panel builds the
  // diagnosis-specific half of the payload, this adds the shared fields and the
  // diagnostic-fee treatment each destination expects. No second path.
  function pushAbsTo(payload: ABSPrefill, dest: WorkflowDest) {
    pushPrefill({
      // The customer only - this hand-off's unit fields are the ABS ECU's.
      ...customerHandoff(qwCustomer, null, ''),
      unit_serial: '', unit_year: '',
      truck_make:  '', truck_model: '', truck_year: '', vin: '',
      service_type: 'Trailer ABS Diagnostic',
      ...payload,
      ...diagFeeFields(dest),
      lineItems: [
        ...payload.lineItems,
        ...(includeDiagFee && dest === 'work_order' ? [DIAG_FEE_LINE()] : []),
      ],
    }, dest)
  }

  // ── Parts Manager lookups ──
  async function runPartsManager(payload: Record<string, string>) {
    setPartsLoading(true)
    setPartsError(null)
    setPartsResult(null)
    try {
      const res  = await fetch('/api/hd/parts-manager', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(payload),
      })
      const json = await res.json().catch(() => ({})) as { parts?: unknown; error?: unknown }
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `Parts lookup failed (${res.status})`)
      setPartsResult(typeof json.parts === 'string' ? json.parts : '')
    } catch (e) {
      setPartsError(e instanceof Error ? e.message : 'Parts lookup failed. Please try again.')
    } finally {
      setPartsLoading(false)
    }
  }

  function runReeferPartsManager() {
    if (analysis === null) return
    runPartsManager({
      manufacturer,
      model,
      alarmCode:      alarmCode.trim(),
      displayMessage: displayMessage.trim(),
      unitType,
      serialNumber:   serialNumber.trim(),
    })
  }

  function runTruckPartsManager() {
    if (truckAnalysis === null) return
    const code = [spn.trim() ? `SPN ${spn.trim()}` : null, fmi.trim() ? `FMI ${fmi.trim()}` : null].filter(Boolean).join(' ')
    runPartsManager({
      manufacturer:   truckBrand,
      model:          engineModel,
      alarmCode:      code,
      displayMessage: truckSymptom.trim(),
      unitType:       'truck',
      serialNumber:   '',
    })
  }

  const clearParts = () => { setPartsResult(null); setPartsError(null) }

  // ── Suggested Repairs ──
  // `equipment` is the tab the diagnosis came from: the route returns that equipment's
  // cards plus untyped ones, never another kind's (a truck diagnosis is never offered
  // reefer work). With few truck or trailer cards in the catalog the list can be short
  // or empty - an empty list is honest, a list of reefer jobs is not.
  async function loadRepairItems(category: string | null, equipment: 'reefer' | 'truck' | 'trailer') {
    setRepairLoading(true)
    setRepairItems([])
    setSelectedRepairIds([])
    try {
      const params = new URLSearchParams({ equipment_type: equipment })
      if (category) params.set('category', category)
      const res = await fetch(`/api/hd/repair-items?${params.toString()}`)
      const json = await res.json().catch(() => ({})) as { items?: unknown }
      setRepairItems(Array.isArray(json.items) ? json.items as RepairItem[] : [])
    } catch {
      setRepairItems([])
    } finally {
      setRepairLoading(false)
    }
  }

  const toggleRepair = (id: string) =>
    setSelectedRepairIds(ids => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id])

  // Build labor lines for the selected repair items. A refrigeration repair also
  // adds its refrigeration service as a separate labor line.
  // A ranged card bills its MIDPOINT in tenths (cardHours) - the labor modal's rule. It
  // billed the low end: the range was in mobile_hours_high, which this never read.
  function buildRepairLines(): HandoffLine[] {
    const lines: HandoffLine[] = []
    for (const item of repairItems.filter(it => selectedRepairIds.includes(it.id))) {
      const mobile = cardHours(item.mobile_hours, item.mobile_hours_high)
      const book   = item.shop_hours != null ? cardHours(item.shop_hours, item.shop_hours_high) : mobile
      lines.push({
        id:                     crypto.randomUUID(),
        type:                   'labor' as const,
        description:            item.description,
        book_hours:             book, book_hours_max:   book,
        mobile_hours:           mobile, mobile_hours_max: mobile,
        requires_refrigeration: item.requires_refrigeration,
        recharge_added:         false,
        part_number: '', quantity: 1, unit_cost: 0, amount: 0, amount_max: 0,
      })
      if (item.requires_refrigeration && item.refrigeration_hours) {
        const rh = Number(item.refrigeration_hours)
        lines.push({
          id:                     crypto.randomUUID(),
          type:                   'labor' as const,
          description:            `Refrigeration Service ${item.refrigeration_service ?? ''} — recover, evacuate & charge`.replace(/\s+/g, ' ').trim(),
          book_hours:             rh, book_hours_max:   rh,
          mobile_hours:           rh, mobile_hours_max: rh,
          requires_refrigeration: true,
          recharge_added:         true,
          part_number: '', quantity: 1, unit_cost: 0, amount: 0, amount_max: 0,
        })
      }
    }
    return lines
  }

  return (
    <main className="flex-1 p-4 sm:p-6">
      <div className="max-w-3xl mx-auto space-y-6">

        <div>
          <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
            {reeferSurface ? 'Reefer Diagnostic Assistant' : 'HD Diagnostic Assistant'}
          </p>
          <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">{reeferSurface ? 'REEFER DIAGNOSTICS' : 'HD QUICKWRENCH'}</h1>
          <p className="text-sm mt-1" style={{ color: 'var(--hd-text-faint)' }}>
            Alarm codes, specs, and repair procedures from a 17-year field veteran.
          </p>
        </div>

        {/* ── Resume card: the last saved result, restored only on a tap ── */}
        {savedQw && analysis === null && truckAnalysis === null && elecAnalysis === null
          && !loading && !truckLoading && !elecLoading && (
          <div
            className="rounded-xl flex items-stretch overflow-hidden"
            style={{ background: 'var(--hd-card)', border: `1px solid ${HD_ORANGE}` }}
          >
            <button
              type="button"
              onClick={restoreSavedQw}
              className="flex-1 min-w-0 px-4 py-3 text-left"
              style={{ minHeight: 48 }}
            >
              <p className="text-xs uppercase tracking-widest mb-0.5" style={{ color: HD_ORANGE }}>
                Resume last diagnostic · {savedAgo(savedQw.savedAt)}
              </p>
              <p className="font-semibold text-white text-sm truncate">
                {savedQw.manufacturer}{savedModelLabel(savedQw) ? ` · ${savedModelLabel(savedQw)}` : ''}
              </p>
              {savedQw.symptom && (
                <p className="text-xs truncate" style={{ color: 'var(--hd-text-muted)' }}>
                  {savedQw.symptom}
                </p>
              )}
            </button>
            <button
              type="button"
              onClick={dismissSavedQw}
              aria-label="Dismiss last diagnostic"
              className="px-4 flex items-center justify-center"
              style={{ color: 'var(--hd-text-faint)', minWidth: 48 }}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}

        {/* ── Customer + unit, shared by every tab's hand-off (lib/hd/qw-handoff) ── */}
        <QuickWrenchCustomer
          value={qwCustomer}
          onChange={setQwCustomer}
          unit={qwUnit}
          onUnitPicked={applyQwUnit}
          onUnitCleared={() => setQwUnit(null)}
        />

        {/* ── Tab switcher ── */}
        <div className="flex flex-wrap gap-2">
          {([
            { key: 'reefer',      label: 'Reefer Unit'        },
            { key: 'truck',       label: 'Truck Engine'       },
            { key: 'electrical',  label: 'Electrical Systems' },
            { key: 'procedures',  label: 'Procedures'         },
            { key: 'parts',       label: 'Parts Ref'          },
            { key: 'trailer',     label: 'Trailer Systems'    },
            { key: 'threads',     label: 'Taps & Drills'      },
            { key: 'abs',         label: 'Trailer ABS'        },
          ] as { key: ActiveTab; label: string }[]).filter(tab => !reeferSurface || REEFER_SURFACE_TABS.includes(tab.key)).map(tab => (
            <button
              key={tab.key}
              type="button"
              onClick={() => { setActiveTab(tab.key); setTrailerQuery(''); setPartsResult(null); setPartsError(null); setRepairItems([]); setSelectedRepairIds([]) }}
              className="flex-1 sm:flex-none px-5 py-3 rounded-lg text-sm font-semibold transition-colors"
              style={activeTab === tab.key
                ? { background: HD_ORANGE, color: 'var(--hd-text)', minHeight: 44 }
                : { background: 'var(--hd-card)', color: 'var(--hd-text-muted)', border: '1px solid var(--hd-border)', minHeight: 44 }
              }
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* ══════════════════════════════════════════════════════════════════════
            REEFER TAB
        ══════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'reefer' && (
          <>
            {/* ── Alarm Code Lookup ── */}
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>

              <button
                type="button"
                onClick={() => setAcOpen(o => !o)}
                className="w-full px-5 py-4 flex items-center gap-3 text-left"
                style={{ background: 'var(--hd-card)' }}
              >
                <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke={HD_ORANGE} strokeWidth={1.8} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                <div className="flex-1">
                  <p className="text-xs uppercase tracking-widest mb-0.5" style={{ color: 'var(--hd-text-faint)' }}>Verified Database</p>
                  <p className="font-condensed font-bold text-white text-lg tracking-wide">Alarm Code Lookup</p>
                </div>
                <svg
                  className="w-4 h-4 flex-shrink-0 transition-transform duration-200"
                  style={{ color: 'var(--hd-text-faint)', transform: acOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
                  fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
              </button>

              {acOpen && (
                <div className="px-5 pb-5 space-y-4" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>

                  {/* Manufacturer toggle */}
                  <div className="pt-4">
                    <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>Manufacturer</p>
                    <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
                      {(['TK', 'Carrier'] as const).map(m => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => { setAcManuf(m); setAcFamily('All'); setAcResults([]); setAcWarning(null); setAcError(null) }}
                          className="flex-1 py-2.5 text-sm font-semibold transition-colors"
                          style={acManuf === m
                            ? { background: HD_ORANGE, color: 'var(--hd-text)' }
                            : { background: 'var(--hd-inner)', color: 'var(--hd-text-muted)' }}
                        >
                          {m === 'TK' ? 'Thermo King' : 'Carrier Transicold'}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Carrier unit family */}
                  {acManuf === 'Carrier' && (
                    <div>
                      <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>Unit Model Family</p>
                      <div className="flex gap-2 flex-wrap">
                        {(['All', 'X2', 'Vector'] as const).map(f => (
                          <button
                            key={f}
                            type="button"
                            onClick={() => { setAcFamily(f); setAcResults([]); setAcWarning(null) }}
                            className="px-4 py-2 rounded-lg text-sm font-semibold transition-colors"
                            style={acFamily === f
                              ? { background: HD_BLUE, color: 'var(--hd-text)' }
                              : { background: 'var(--hd-inner)', color: 'var(--hd-text-muted)', border: '1px solid var(--hd-border)' }}
                          >
                            {f === 'All' ? 'All Models' : f}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Search mode toggle */}
                  <div>
                    <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>Search By</p>
                    <div className="flex gap-2">
                      {([
                        { key: 'code', label: 'Alarm Code Number' },
                        { key: 'text', label: 'Description / Keyword' },
                      ] as { key: 'code' | 'text'; label: string }[]).map(opt => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => { setAcMode(opt.key); setAcResults([]); setAcWarning(null); setAcError(null) }}
                          className="flex-1 py-2 rounded-lg text-xs font-semibold transition-colors"
                          style={acMode === opt.key
                            ? { background: 'var(--hd-border)', color: 'var(--hd-text)', border: `1px solid ${HD_ORANGE}` }
                            : { background: 'var(--hd-inner)', color: 'var(--hd-text-faint)', border: '1px solid var(--hd-border)' }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Search input */}
                  {acMode === 'code' ? (
                    <div>
                      <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                        Alarm Code Number
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={acCode}
                          onChange={e => setAcCode(e.target.value)}
                          onKeyDown={e => e.key === 'Enter' && handleAlarmLookup()}
                          placeholder={acManuf === 'TK' ? 'e.g. 10, 25, 89' : 'e.g. A00073, A05036'}
                          className="flex-1 px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                          style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', fontFamily: 'monospace' }}
                        />
                        <button
                          type="button"
                          onClick={handleAlarmLookup}
                          disabled={acLoading || !acCode.trim()}
                          className="px-5 py-2.5 rounded-lg text-sm font-bold transition-colors"
                          style={{ background: acLoading || !acCode.trim() ? 'var(--hd-border)' : HD_ORANGE, color: 'var(--hd-text)', minWidth: 80 }}
                        >
                          {acLoading ? '...' : 'Look Up'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                        Description or Keyword
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={acText}
                          onChange={e => setAcText(e.target.value)}
                          onKeyDown={e => e.key === 'Enter' && handleAlarmLookup()}
                          placeholder="e.g. High Discharge, Alternator, ETV"
                          className="flex-1 px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                          style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                        />
                        <button
                          type="button"
                          onClick={handleAlarmLookup}
                          disabled={acLoading || !acText.trim()}
                          className="px-5 py-2.5 rounded-lg text-sm font-bold transition-colors"
                          style={{ background: acLoading || !acText.trim() ? 'var(--hd-border)' : HD_ORANGE, color: 'var(--hd-text)', minWidth: 80 }}
                        >
                          {acLoading ? '...' : 'Search'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Multi-family warning */}
                  {acWarning && (
                    <div className="rounded-lg px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', border: '1px solid #F59E0B40' }}>
                      <p className="text-sm" style={{ color: 'var(--hd-warn)' }}>⚠ {acWarning}</p>
                    </div>
                  )}

                  {/* Error */}
                  {acError && (
                    <div className="rounded-lg px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #EF444440' }}>
                      <p className="text-sm" style={{ color: 'var(--hd-negative)' }}>{acError}</p>
                    </div>
                  )}

                  {/* No results */}
                  {!acLoading && !acError && acResults.length === 0 && (acCode.trim() || acText.trim()) && (
                    <p className="text-sm text-center py-2" style={{ color: 'var(--hd-text-faint)' }}>
                      No results found. Try a different code or keyword.
                    </p>
                  )}

                  {/* Results */}
                  {acResults.map(r => {
                    const sev = AC_SEVERITY_CONFIG[r.severity] ?? AC_SEVERITY_CONFIG.check
                    // Strip any leading numbering the DB stored ("1. ", "2. ") so the
                    // renderer's own number is never added on top → no "1. 1." doubling.
                    // Split causes on comma OR newline so numbered newline lists split too.
                    const steps = r.diagnostic_steps ? r.diagnostic_steps.split('\n').map(stripListNumber).filter(Boolean) : []
                    const causes = r.common_causes ? r.common_causes.split(/[,\n]/).map(stripListNumber).filter(Boolean) : []
                    return (
                      <div key={r.id} className="rounded-xl overflow-hidden" style={{ border: `1px solid ${sev.border}` }}>

                        {/* Header */}
                        <div className="px-4 py-3 flex items-start justify-between gap-3" style={{ background: sev.bg }}>
                          <div className="flex-1">
                            <div className="flex items-center gap-2 flex-wrap mb-1">
                              {r.alarm_code && (
                                <span
                                  className="text-sm font-bold px-2.5 py-0.5 rounded"
                                  style={{ background: 'var(--hd-sunken)', color: 'var(--hd-accent-text)', fontFamily: 'monospace', border: `1px solid ${tint(HD_ORANGE, 25)}` }}
                                >
                                  {r.manufacturer === 'TK' ? `Code ${r.alarm_code}` : r.alarm_code}
                                </span>
                              )}
                              <span
                                className="text-xs font-bold px-2.5 py-0.5 rounded-full tracking-wide"
                                style={{ background: sev.color, color: 'var(--hd-bg)' }}
                              >
                                {sev.label}
                              </span>
                              {acManuf === 'Carrier' && (
                                <span className="text-xs px-2 py-0.5 rounded" style={{ background: 'var(--hd-inner)', color: 'var(--hd-text-muted)' }}>
                                  {r.unit_family}
                                </span>
                              )}
                            </div>
                            <p className="font-bold text-white text-sm leading-snug">{r.display_text ?? r.meaning}</p>
                          </div>
                        </div>

                        {/* Meaning */}
                        <div className="px-4 py-3" style={{ borderTop: '1px solid var(--hd-border)' }}>
                          <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>Alarm Meaning</p>
                          <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.85)' }}>{r.meaning}</p>
                        </div>

                        {/* Shore power warning — always first if applicable */}
                        {r.shore_power_warning && (
                          <div className="px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', borderTop: '1px solid #EF444440' }}>
                            <p className="text-xs font-bold uppercase tracking-widest mb-1" style={{ color: 'var(--hd-negative)' }}>⚡ High Voltage Warning</p>
                            <p className="text-sm leading-relaxed" style={{ color: 'var(--hd-negative)' }}>
                              Shore power on this unit operates at 460–480V three-phase. This is LETHAL VOLTAGE.
                              Only qualified electricians may work on shore power connections.
                              Disconnect and lock out power before servicing the power inlet.
                            </p>
                          </div>
                        )}

                        {/* Safety warning */}
                        {r.safety_warning && (
                          <div className="px-4 py-3" style={{ borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-warn)' }}>⚠ Safety</p>
                            <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.7)' }}>{r.safety_warning}</p>
                          </div>
                        )}

                        {/* Battery warning — always shown */}
                        <div className="px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-positive) 14%, var(--hd-card))', borderTop: '1px solid #22C55E30' }}>
                          <p className="text-xs font-bold uppercase tracking-widest mb-1" style={{ color: 'var(--hd-positive)' }}>🔋 Field Protocol</p>
                          <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                            Always perform a battery load test before any other diagnosis on TK and Carrier units.
                            A weak battery causes false sensor readings and false alarm codes on microprocessor controlled units.
                          </p>
                        </div>

                        {/* Most likely causes */}
                        {causes.length > 0 && (
                          <div className="px-4 py-3" style={{ borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-accent-text)' }}>Most Likely Causes</p>
                            <ol className="space-y-1">
                              {causes.map((c, i) => (
                                <li key={i} className="flex gap-2 text-sm" style={{ color: 'rgba(var(--hd-ink-rgb), 0.8)' }}>
                                  <span className="font-bold flex-shrink-0" style={{ color: 'var(--hd-accent-text)' }}>{i + 1}.</span>
                                  {c}
                                </li>
                              ))}
                            </ol>
                          </div>
                        )}

                        {/* Diagnostic steps */}
                        {steps.length > 0 && (
                          <div className="px-4 py-3" style={{ borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-2" style={{ color: textTone(HD_BLUE) }}>Diagnostic Steps</p>
                            <ol className="space-y-2">
                              {steps.map((step, i) => (
                                <li key={i} className="flex gap-2 text-sm" style={{ color: 'rgba(var(--hd-ink-rgb), 0.82)' }}>
                                  <span
                                    className="w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 mt-0.5"
                                    style={{ background: 'var(--hd-border)', color: textTone(HD_BLUE) }}
                                  >
                                    {i + 1}
                                  </span>
                                  {step}
                                </li>
                              ))}
                            </ol>
                          </div>
                        )}

                        {/* Common fix */}
                        {r.common_fix && (
                          <div className="px-4 py-3" style={{ background: 'var(--hd-inner)', borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-positive)' }}>Common Fix</p>
                            <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.85)' }}>{r.common_fix}</p>
                          </div>
                        )}

                        {/* Parts needed */}
                        {r.parts_needed && r.parts_needed !== 'None' && (
                          <div className="px-4 py-3" style={{ borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>Parts Needed</p>
                            <div className="flex flex-wrap gap-1.5">
                              {r.parts_needed.split(',').map(p => p.trim()).filter(Boolean).map((p, i) => (
                                <span key={i} className="text-xs px-2.5 py-1 rounded-full" style={{ background: 'var(--hd-border)', color: 'rgba(var(--hd-ink-rgb), 0.7)' }}>
                                  {p}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Wiring reference */}
                        {r.wiring_reference && (
                          <div className="px-4 py-3" style={{ borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>Wiring Reference</p>
                            <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>{r.wiring_reference}</p>
                          </div>
                        )}

                        {/* Field notes */}
                        {r.field_notes && (
                          <div className="px-4 py-3" style={{ background: 'var(--hd-sunken)', borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>Field Notes</p>
                            <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>{r.field_notes}</p>
                          </div>
                        )}

                        {/* Labor estimate */}
                        {(r.book_time != null || r.mobile_time != null) && (
                          <div className="px-4 py-2.5 flex items-center gap-4" style={{ background: 'var(--hd-inner)', borderTop: '1px solid var(--hd-border)' }}>
                            <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="rgba(var(--hd-ink-rgb), 0.25)" strokeWidth={1.5} viewBox="0 0 24 24">
                              <circle cx="12" cy="12" r="10" /><path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2" />
                            </svg>
                            {r.book_time != null && (
                              <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                                <span className="font-semibold" style={{ color: 'var(--hd-text-muted)' }}>Book: </span>
                                {r.book_time}h
                              </p>
                            )}
                            {r.mobile_time != null && (
                              <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                                <span className="font-semibold" style={{ color: 'var(--hd-text-muted)' }}>Mobile: </span>
                                {r.mobile_time}h
                              </p>
                            )}
                          </div>
                        )}

                      </div>
                    )
                  })}

                  <p className="text-xs text-center" style={{ color: 'var(--hd-text-faint)' }}>
                    Field-verified data · Battery load test required before all diagnoses
                  </p>
                </div>
              )}
            </div>

            {/* ── Refrigerant Pressure Calculator ── */}
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>

              <button
                type="button"
                onClick={() => setCalcOpen(o => !o)}
                className="w-full px-5 py-4 flex items-center gap-3 text-left"
                style={{ background: 'var(--hd-card)' }}
              >
                <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke={HD_BLUE} strokeWidth={1.8} viewBox="0 0 24 24">
                  <rect x="4" y="2" width="16" height="20" rx="2" strokeLinecap="round" strokeLinejoin="round" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 6h2m4 0h2M8 10h2m4 0h2M8 14h2m4 0h2M8 18h2m4 0h2" />
                </svg>
                <div className="flex-1">
                  <p className="text-xs uppercase tracking-widest mb-0.5" style={{ color: 'var(--hd-text-faint)' }}>Reference Tool</p>
                  <p className="font-condensed font-bold text-white text-lg tracking-wide">Refrigerant Pressure Calculator</p>
                </div>
                <svg
                  className="w-4 h-4 flex-shrink-0 transition-transform duration-200"
                  style={{ color: 'var(--hd-text-faint)', transform: calcOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
                  fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
              </button>

              {calcOpen && (
                <div className="px-5 pb-5 space-y-4" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>

                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-4">
                    <div>
                      <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                        Ambient Temp (°F)
                      </label>
                      <input
                        type="number"
                        value={calcAmbient}
                        onChange={e => setCalcAmbient(e.target.value)}
                        placeholder="e.g. 90"
                        className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                        style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                      />
                    </div>
                    <div>
                      <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                        Box Setpoint (°F)
                      </label>
                      <input
                        type="number"
                        value={calcSetpoint}
                        onChange={e => setCalcSetpoint(e.target.value)}
                        placeholder="e.g. 35"
                        className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                        style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                      />
                    </div>
                    <div>
                      <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                        Actual Box Temp (°F)
                      </label>
                      <input
                        type="number"
                        value={calcActualBoxTemp}
                        onChange={e => setCalcActualBoxTemp(e.target.value)}
                        placeholder="e.g. 55"
                        className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                        style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                      />
                    </div>
                    <div>
                      <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                        Refrigerant
                      </label>
                      <select
                        value={calcRefrigerant}
                        onChange={e => setCalcRefrigerant(e.target.value as RefrigerantType)}
                        className="w-full px-3 py-2.5 rounded-lg text-sm text-white"
                        style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                      >
                        <option value="R-404A">R-404A</option>
                        <option value="R-452A">R-452A</option>
                      </select>
                    </div>
                  </div>

                  {isPulldown && (
                    <div className="rounded-lg p-3 flex gap-3 items-start" style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', border: '1px solid #F59E0B50' }}>
                      <span style={{ color: 'var(--hd-warn)', fontSize: 18, lineHeight: 1.2 }}>⚠</span>
                      <div>
                        <p className="text-xs font-bold mb-0.5" style={{ color: 'var(--hd-warn)' }}>PULLDOWN MODE DETECTED</p>
                        <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                          Unit is in pulldown mode — pressures will be higher than steady state. This is normal.
                          Suction target is calculated from actual box temp ({actualBoxTempNum}°F) rather than setpoint.
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col items-center gap-2">
                      <ManifoldGauge
                        accentColor={HD_BLUE}
                        minPsi={-30} maxPsi={150}
                        majorTicks={[-30, 0, 30, 60, 90, 120, 150]}
                        minorTicks={[-20, -10, 10, 20, 40, 50, 70, 80, 100, 110, 130, 140]}
                        normalLow={hasCalcInputs ? suctionLow : null}
                        normalHigh={hasCalcInputs ? suctionHigh : null}
                        actualPsi={hasSuctionActual ? actualSuction : null}
                      />
                      <p className="text-xs font-bold tracking-widest" style={{ color: textTone(HD_BLUE) }}>LOW SIDE SUCTION</p>
                      {hasCalcInputs && (
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                          Target: {suctionLow}–{suctionHigh} PSI
                        </p>
                      )}
                      <input
                        type="number"
                        value={calcActualSuction}
                        onChange={e => setCalcActualSuction(e.target.value)}
                        placeholder="Gauge reading (PSI)"
                        className="w-full px-3 py-2 rounded-lg text-sm text-white text-center placeholder-white/20"
                        style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                      />
                      {hasSuctionActual && hasCalcInputs && (
                        <span className="text-xs font-bold px-3 py-1 rounded-full" style={{
                          background: suctionInRange ? '#22C55E20' : '#EF444420',
                          color: textTone(suctionInRange ? 'var(--hd-positive)'   : 'var(--hd-negative)'),
                          border:     `1px solid ${suctionInRange ? '#22C55E50' : '#EF444450'}`,
                        }}>
                          {suctionInRange ? 'IN RANGE' : actualSuction < suctionLow ? 'LOW' : 'HIGH'}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-col items-center gap-2">
                      <ManifoldGauge
                        accentColor="#EF4444"
                        minPsi={0} maxPsi={500}
                        majorTicks={[0, 100, 200, 300, 400, 500]}
                        minorTicks={[25, 50, 75, 125, 150, 175, 225, 250, 275, 325, 350, 375, 425, 450, 475]}
                        normalLow={hasCalcInputs ? dischargeLow : null}
                        normalHigh={hasCalcInputs ? dischargeHigh : null}
                        actualPsi={hasDischargeActual ? actualDischarge : null}
                      />
                      <p className="text-xs font-bold tracking-widest" style={{ color: 'var(--hd-negative)' }}>HIGH SIDE DISCHARGE</p>
                      {hasCalcInputs && (
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                          Target: {dischargeLow}–{dischargeHigh} PSI
                        </p>
                      )}
                      <input
                        type="number"
                        value={calcActualDischarge}
                        onChange={e => setCalcActualDischarge(e.target.value)}
                        placeholder="Gauge reading (PSI)"
                        className="w-full px-3 py-2 rounded-lg text-sm text-white text-center placeholder-white/20"
                        style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                      />
                      {hasDischargeActual && hasCalcInputs && (
                        <span className="text-xs font-bold px-3 py-1 rounded-full" style={{
                          background: dischargeInRange ? '#22C55E20' : '#EF444420',
                          color: textTone(dischargeInRange ? 'var(--hd-positive)'   : 'var(--hd-negative)'),
                          border:     `1px solid ${dischargeInRange ? '#22C55E50' : '#EF444450'}`,
                        }}>
                          {dischargeInRange ? 'IN RANGE' : actualDischarge < dischargeLow ? 'LOW' : 'HIGH'}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* ── Gauge Diagnostic Engine ── */}
                  {gaugeDiag && (
                    <div className="space-y-3">

                      {/* Danger alert — discharge > 400 PSI */}
                      {gaugeDiag.dangerAlert && (
                        <div className="rounded-lg p-4 flex gap-3 items-start" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '2px solid #EF4444' }}>
                          <span style={{ fontSize: 20, lineHeight: 1.2, flexShrink: 0 }}>⛔</span>
                          <div>
                            <p className="text-sm font-bold mb-1" style={{ color: 'var(--hd-negative)' }}>DANGER — DISCHARGE CRITICALLY HIGH (&gt;400 PSI)</p>
                            <p className="text-xs leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                              Shut unit off immediately. Do not disconnect fittings or open any valves until discharge pressure drops below 250 PSI.
                            </p>
                          </div>
                        </div>
                      )}

                      {/* Pattern result card — diagPattern and diagSev are pre-extracted above */}
                      {diagPattern && diagSev && (
                        <div className="rounded-xl overflow-hidden" style={{ border: `1px solid ${diagSev.border}` }}>

                          {/* Header */}
                          <div className="px-4 pt-4 pb-3" style={{ background: 'var(--hd-inner)' }}>
                            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
                              Pressure Pattern
                            </p>
                            <p className="font-bold text-white text-base leading-tight mb-3">
                              {diagPattern.patternLabel}
                            </p>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold px-3 py-1 rounded-full"
                                style={{ background: tint(diagSev.color, 15), color: textTone(diagSev.color), border: `1px solid ${tint(diagSev.color, 31)}` }}>
                                {diagSev.label.toUpperCase()}
                              </span>
                              {diagPattern.recoveryRequired && (
                                <span className="text-xs px-2.5 py-1 rounded-full"
                                  style={{ background: '#F59E0B18', color: 'var(--hd-warn)', border: '1px solid #F59E0B40' }}>
                                  Recovery Required
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Most likely causes */}
                          <div className="px-4 py-4" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-3" style={{ color: 'var(--hd-text-faint)' }}>
                              Most Likely Causes — Ranked by Probability
                            </p>
                            <ol className="space-y-2">
                              {diagPattern.causes.map((cause, i) => (
                                <li key={i} className="flex gap-3 text-sm leading-snug">
                                  <span className="w-5 h-5 rounded flex items-center justify-center text-xs font-bold flex-shrink-0 mt-0.5"
                                    style={{
                                      background: i === 0 ? HD_ORANGE + '25' : 'var(--hd-border)',
                                      color:      textTone(i === 0 ? HD_ORANGE        : 'rgba(var(--hd-ink-rgb), 0.35)'),
                                    }}>
                                    {i + 1}
                                  </span>
                                  <span style={{ color: textTone(i === 0 ? 'rgba(var(--hd-ink-rgb), 0.9)' : 'var(--hd-text-muted)') }}>
                                    {stripListNumber(cause)}
                                  </span>
                                </li>
                              ))}
                            </ol>
                          </div>

                          {/* Field verification */}
                          <div className="px-4 py-4" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-3" style={{ color: 'var(--hd-text-faint)' }}>
                              Field Verification
                            </p>
                            <ul className="space-y-2">
                              {diagPattern.fieldVerification.map((step, i) => (
                                <li key={i} className="flex gap-2 text-sm leading-snug" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                                  <span className="flex-shrink-0 mt-1.5 w-1.5 h-1.5 rounded-full" style={{ background: HD_BLUE }} />
                                  {step}
                                </li>
                              ))}
                            </ul>
                          </div>

                          {/* Recommended action */}
                          <div className="px-4 py-4" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>
                            <p className="text-xs uppercase tracking-widest mb-3" style={{ color: 'var(--hd-text-faint)' }}>
                              Recommended Action
                            </p>
                            <ol className="space-y-2">
                              {diagPattern.recommendedAction.map((step, i) => (
                                <li key={i} className="flex gap-3 text-sm leading-snug" style={{ color: 'rgba(var(--hd-ink-rgb), 0.82)' }}>
                                  <span className="font-bold flex-shrink-0 mt-0.5" style={{ color: 'var(--hd-accent-text)', minWidth: '1.1rem' }}>{i + 1}.</span>
                                  {stripListNumber(step)}
                                </li>
                              ))}
                            </ol>
                          </div>

                          {/* Refrigerant note */}
                          {(diagPattern.refrigerantNote || calcRefrigerant === 'R-452A') && (
                            <div className="px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-positive) 14%, var(--hd-card))', borderTop: '1px solid var(--hd-border)' }}>
                              {diagPattern.refrigerantNote && (
                                <p className="text-xs leading-relaxed mb-1.5" style={{ color: 'var(--hd-text-muted)' }}>
                                  <span className="font-bold" style={{ color: 'var(--hd-positive)' }}>Refrigerant Note: </span>
                                  {diagPattern.refrigerantNote}
                                </p>
                              )}
                              {calcRefrigerant === 'R-452A' && (
                                <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                                  <span className="font-bold" style={{ color: 'var(--hd-warn)' }}>R-452A: </span>
                                  Never top off after a leak — fractionation changes the blend ratio. Full recovery and recharge to nameplate weight required.
                                </p>
                              )}
                            </div>
                          )}

                          {/* Labor estimate */}
                          <div className="px-4 py-3 flex items-center gap-2" style={{ background: 'var(--hd-inner)', borderTop: '1px solid var(--hd-border)' }}>
                            <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="rgba(var(--hd-ink-rgb), 0.25)" strokeWidth={1.5} viewBox="0 0 24 24">
                              <circle cx="12" cy="12" r="10" /><path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2" />
                            </svg>
                            <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                              <span className="font-semibold" style={{ color: 'var(--hd-text-muted)' }}>Labor estimate: </span>
                              {diagPattern.laborEstimate}
                            </p>
                          </div>

                        </div>
                      )}

                      <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                        Diagnostic guidance only. Verify all readings with calibrated instruments before performing repairs.
                      </p>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-lg p-3" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}>
                      <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>Subcooling Target</p>
                      <p className="text-sm font-bold text-white">10–15°F</p>
                    </div>
                    <div className="rounded-lg p-3" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}>
                      <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>Superheat Target</p>
                      <p className="text-sm font-bold text-white">10–20°F</p>
                      <p className="text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>at evaporator outlet</p>
                    </div>
                  </div>

                  <p className="text-xs text-center leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
                    Visual reference only. Always use calibrated manifold gauges for actual pressure readings.
                    All refrigerant work requires EPA 608 certification.
                  </p>

                  <div className="rounded-lg p-3" style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', border: '1px solid #F59E0B30' }}>
                    <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                      <span style={{ color: 'var(--hd-warn)' }}>⚠</span>{' '}
                      Pressure values are reference ranges only. Always verify against unit-specific service documentation.
                      All refrigerant work must be performed by EPA 608 certified technicians only.
                      {calcRefrigerant === 'R-452A' && ' R-452A values are approximate — consult the service manual for your specific unit.'}
                    </p>
                  </div>

                </div>
              )}
            </div>

            {/* ── Guided Diagnostics ── */}
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <div className="px-5 py-3" style={{ background: 'var(--hd-sunken)', borderBottom: '1px solid var(--hd-border)' }}>
                <p className="text-xs uppercase tracking-widest font-bold" style={{ color: 'var(--hd-text-faint)' }}>
                  Guided Diagnostics
                </p>
              </div>
              <div className="p-3" style={{ background: 'var(--hd-card)' }}>
                <a
                  href="/hd/quickwrench/guided?alarm=25"
                  className="flex items-center gap-3 px-4 py-3 rounded-lg text-sm font-semibold transition-colors"
                  style={{
                    background: 'var(--hd-inner)',
                    border:     '1px solid var(--hd-border)',
                    color:      'rgba(var(--hd-ink-rgb), 0.8)',
                    minHeight:  48,
                    textDecoration: 'none',
                  }}
                >
                  <span
                    className="text-xs font-bold px-2 py-0.5 rounded"
                    style={{ background: tint(HD_ORANGE, 13), color: 'var(--hd-accent-text)', fontFamily: 'monospace', border: `1px solid ${tint(HD_ORANGE, 25)}` }}
                  >
                    CODE 25
                  </span>
                  <span>Guided Diagnostic — Alternator Check</span>
                  <svg className="w-4 h-4 ml-auto flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                    <path d="M9 18l6-6-6-6" />
                  </svg>
                </a>
              </div>
            </div>

            {/* ── Reefer query form ── */}
            <form onSubmit={handleSubmit} className="rounded-xl p-6 space-y-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>

              {/* The reefer unit, identified the way HD identifies it: unit number or
                  serial. Picking a unit above fills these. Editing either one unlinks
                  the picked unit, so a typed machine is never filed under another. */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Unit Number <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={unitNumber}
                    onChange={e => { setUnitNumber(e.target.value); if (qwUnit) setQwUnit(null) }}
                    placeholder="e.g. 53132"
                    data-testid="qw-unit-number"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Serial Number <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={serialNumber}
                    onChange={e => { setSerialNumber(e.target.value); if (qwUnit) setQwUnit(null) }}
                    onBlur={lookupUnit}
                    placeholder="Unit serial number"
                    data-testid="qw-unit-serial"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Manufacturer
                  </label>
                  <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
                    {(['Thermo King', 'Carrier Transicold'] as Manufacturer[]).map(m => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => { setManufacturer(m); setModel(''); setIdentifiedModel(null); setIdentifiedRefrigerant(null) }}
                        className="flex-1 text-xs font-semibold transition-colors"
                        style={{
                          background: manufacturer === m ? HD_ORANGE : 'var(--hd-inner)',
                          color:      manufacturer === m ? ON_FILL : textTone('var(--hd-text-faint)'),
                          minHeight: 44,
                        }}
                      >
                        {m === 'Thermo King' ? 'Thermo King' : 'Carrier'}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Unit Type
                  </label>
                  <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
                    {(['truck', 'trailer'] as UnitType[]).map(t => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => { setUnitType(t); setModel('') }}
                        className="flex-1 text-xs font-semibold transition-colors capitalize"
                        style={{
                          background: unitType === t ? HD_BLUE : 'var(--hd-inner)',
                          color:      unitType === t ? ON_FILL : textTone('var(--hd-text-faint)'),
                          minHeight: 44,
                        }}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Model
                </label>
                <select
                  value={model}
                  onChange={e => setModel(e.target.value)}
                  required
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                >
                  <option value="">— Select model —</option>
                  {model && !modelInGroups && (
                    <option value={model}>{model} (identified)</option>
                  )}
                  {modelGroups.map(g => (
                    <optgroup key={g.group} label={g.group}>
                      {g.models.map(m => <option key={m} value={m}>{m}</option>)}
                    </optgroup>
                  ))}
                </select>
              </div>

              {/* ── Unit identification (optional) — BM (TK) / Model number (Carrier) ── */}
              {manufacturer === 'Thermo King' ? (
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    BM Number <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={bmNumber}
                    onChange={e => setBmNumber(e.target.value)}
                    onBlur={lookupUnit}
                    placeholder="e.g. 953xxx — identifies the unit model"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Model Number <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={modelNumber}
                    onChange={e => setModelNumber(e.target.value)}
                    onBlur={lookupUnit}
                    placeholder="Build / model number — identifies the unit model"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
              )}

              {/* Green "unit identified" banner, sourced from the global BM map */}
              {identifiedModel && (
                <div className="rounded-lg px-4 py-3 flex items-center gap-2" style={{ background: 'color-mix(in srgb, var(--hd-positive) 14%, var(--hd-card))', border: '1px solid #1c5c34' }}>
                  <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: '#34D399' }} />
                  <p className="text-sm font-medium" style={{ color: 'var(--hd-positive)' }}>
                    Unit identified — {identifiedModel}{identifiedRefrigerant ? `, ${identifiedRefrigerant}` : ''}
                  </p>
                </div>
              )}
              {unitLookupLoading && (
                <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>Looking up unit…</p>
              )}

              {/* Engine hours + notes (optional) — saved to the tech's private profile */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Engine Hours <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    value={engineHours}
                    onChange={e => setEngineHours(e.target.value)}
                    placeholder="Hour meter today"
                    aria-label="Engine hours on this job"
                    data-testid="qw-engine-hours"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                  {/* The unit's LAST readings, each labelled with where it came from - never
                      in the box. Use it puts one there on purpose. */}
                  {!engineHours.trim() && qwUnit && Number(qwUnit.total_hours) > 0 && (
                    <span className="block text-[11px] mt-1" style={{ color: 'var(--hd-text-muted)' }} data-testid="qw-engine-hours-unit-record">
                      {`Unit record's last reading: ${formatUnitHours(Number(qwUnit.total_hours))} h (not this job's). `}
                      <button type="button" onClick={() => setEngineHours(String(Number(qwUnit.total_hours)))}
                        className="underline font-semibold" style={{ color: 'var(--hd-text)', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                        Use it
                      </button>
                    </span>
                  )}
                  {!engineHours.trim() && profileLastHours && (
                    <span className="block text-[11px] mt-1" style={{ color: 'var(--hd-text-muted)' }} data-testid="qw-engine-hours-last-known">
                      {`Unit profile's last reading: ${formatUnitHours(profileLastHours.hours)} h${profileLastHours.savedAt ? `, saved ${new Date(profileLastHours.savedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''} (not this job's). `}
                      <button type="button" onClick={() => setEngineHours(String(profileLastHours.hours))}
                        className="underline font-semibold" style={{ color: 'var(--hd-text)', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                        Use it
                      </button>
                    </span>
                  )}
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    Unit Notes <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={profileNotes}
                    onChange={e => setProfileNotes(e.target.value)}
                    placeholder="Private notes for this unit"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
              </div>

              {/* The truck or trailer the reefer sits on - a different machine from the
                  reefer unit, so its own secondary block. All optional; carried to the
                  quote's truck fields only when filled. */}
              <details className="rounded-lg" style={{ border: '1px solid var(--hd-border)' }} data-testid="qw-reefer-truck">
                <summary className="px-4 py-3 text-xs uppercase tracking-widest font-semibold cursor-pointer" style={{ color: 'var(--hd-text-faint)' }}>
                  Truck / Trailer <span className="font-normal">(optional)</span>
                </summary>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 px-4 pb-4">
                  <input type="text" value={reeferTruckMake} onChange={e => setReeferTruckMake(e.target.value)} placeholder="Make" aria-label="Truck make"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                  <input type="text" value={reeferTruckModel} onChange={e => setReeferTruckModel(e.target.value)} placeholder="Model" aria-label="Truck model"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                  <input type="text" inputMode="numeric" value={reeferTruckYear} onChange={e => setReeferTruckYear(e.target.value)} placeholder="Year" aria-label="Truck year"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                  <input type="text" value={reeferTruckVin} onChange={e => setReeferTruckVin(e.target.value)} placeholder="VIN" aria-label="Truck VIN"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
                </div>
              </details>

              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Alarm Code
                </label>
                <input
                  type="text"
                  value={alarmCode}
                  onChange={e => setAlarmCode(e.target.value)}
                  placeholder="e.g. 10 or HP or P1E"
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
              </div>

              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Unit Display Message
                </label>
                <input
                  type="text"
                  value={displayMessage}
                  onChange={e => setDisplayMessage(e.target.value)}
                  placeholder="Enter exactly what your unit display shows"
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
              </div>

              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Additional Alarm Codes <span style={{ color: 'var(--hd-text-faint)' }}>(optional)</span>
                </label>
                <input
                  type="text"
                  value={additionalAlarmInput}
                  onChange={e => setAdditionalAlarmInput(e.target.value)}
                  placeholder="e.g. 42, 48"
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
                <p className="text-xs mt-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Enter multiple codes separated by commas — example: 10, 42, 48
                </p>
              </div>

              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Symptom / Question
                </label>
                <textarea
                  value={symptom}
                  onChange={e => setSymptom(e.target.value)}
                  rows={3}
                  placeholder="Describe what the unit is doing, or ask a technical question…"
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20 resize-none"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
              </div>

              <button
                type="submit"
                disabled={loading || !model || (!alarmCode && !symptom)}
                className="w-full py-3 rounded-xl font-bold text-on-accent text-sm transition-opacity"
                style={{
                  background: HD_ORANGE,
                  opacity:    loading || !model || (!alarmCode && !symptom) ? 0.5 : 1,
                }}
              >
                {loading ? (
                  <span className="flex items-center justify-center gap-2">
                    <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    {loadingMessage}
                  </span>
                ) : 'Run HD QuickWrench'}
              </button>
            </form>

            {error && (
              <div className="rounded-xl p-4" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #7f1d1d' }}>
                <p className="text-sm text-red-400">{error}</p>
              </div>
            )}

            {analysis !== null && (
              <AnalysisCard
                parsedSections={parsedSections}
                analysis={analysis}
                disclaimer={disclaimer}
                primaryTkSource={primaryTkSource}
                alarmPattern={alarmPattern}
                tkSources={tkSources}
                codeStatus={codeStatus}
                partVendor={manufacturer === 'Thermo King' ? 'tk' : 'carrier'}
                laborRate={laborRate}
              />
            )}

            {analysis !== null && !loading && qwSnapMeta.reefer && (
              <SaveDiagnosticToDocument tool="reefer" analysis={analysis} meta={qwSnapMeta.reefer} />
            )}

            {analysis !== null && <VisualReference buttons={reeferVisualButtons} />}

            {analysis !== null && (
              <PartsManager
                loading={partsLoading}
                error={partsError}
                result={partsResult}
                onRun={runReeferPartsManager}
                onClear={clearParts}
                vendor={manufacturer === 'Thermo King' ? 'tk' : 'carrier'}
              />
            )}

            {analysis !== null && (
              <button
                type="button"
                onClick={() => setShowDelivery(true)}
                className="w-full py-3 rounded-lg text-sm font-semibold text-on-fill flex items-center justify-center gap-2"
                style={{ background: '#2969B0', minHeight: 48 }}
              >
                <span>🚚</span> Get Parts Delivered
              </button>
            )}

            {analysis !== null && (
              <RepairLaborGuide items={repairItems} category={guessRepairCategory(analysis)} />
            )}

            {analysis !== null && (
              <SuggestedRepairs
                loading={repairLoading}
                items={repairItems}
                selectedIds={selectedRepairIds}
                onToggle={toggleRepair}
              />
            )}

            {analysis !== null && (
              <div className="space-y-2.5">
                <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--hd-text-muted)' }}>
                  <input
                    type="checkbox"
                    checked={includeDiagFee}
                    onChange={e => setIncludeDiagFee(e.target.checked)}
                    className="w-3.5 h-3.5"
                    style={{ accentColor: '#FF6600' }}
                  />
                  Include Diagnostic Fee
                </label>
                <WorkflowActions onPush={pushReeferTo} />
              </div>
            )}

            <TypedJobsPanel
              equipment="reefer"
              context={[manufacturer, model, unitType ? `(${unitType})` : '', serialNumber.trim() ? `serial ${serialNumber.trim()}` : ''].filter(Boolean).join(' ')}
              blocked={model ? null : 'Pick the unit model above first - the job is answered for that unit.'}
                jobs={typedJobs}
                laborRate={laborRate}
                onAdd={job => addTypedJob('reefer', job)}
                onRemove={removeTypedJob}
                onRetry={retryTypedJob}
                onHours={setTypedHours}
                onCreateQuote={() => pushReeferTo('quote')}
            />
          </>
        )}

        {/* ══════════════════════════════════════════════════════════════════════
            TRUCK ENGINE TAB
        ══════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'truck' && (
          <>
            {/* ── FMI Reference Guide ── */}
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <button
                type="button"
                onClick={() => setFmiGuideOpen(o => !o)}
                className="w-full px-5 py-4 flex items-center gap-3 text-left"
                style={{ background: 'var(--hd-card)' }}
              >
                <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke={HD_BLUE} strokeWidth={1.8} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                <div className="flex-1">
                  <p className="text-xs uppercase tracking-widest mb-0.5" style={{ color: 'var(--hd-text-faint)' }}>SAE J1939 Standard</p>
                  <p className="font-condensed font-bold text-white text-lg tracking-wide">FMI Reference Guide</p>
                </div>
                <svg
                  className="w-4 h-4 flex-shrink-0 transition-transform duration-200"
                  style={{ color: 'var(--hd-text-faint)', transform: fmiGuideOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
                  fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
              </button>

              {fmiGuideOpen && (
                <div className="px-5 pb-5 pt-4 space-y-1" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>
                  <p className="text-xs mb-3" style={{ color: 'var(--hd-text-faint)' }}>
                    Failure Mode Identifier — defines how a parameter has failed, independent of which parameter (SPN) is faulting.
                  </p>
                  {FMI_CODES.map(({ fmi: f, desc }) => (
                    <div key={f} className="flex gap-3 py-1.5 items-baseline" style={{ borderBottom: '1px solid var(--hd-border)50' }}>
                      <span
                        className="text-xs font-bold font-mono flex-shrink-0 w-8 text-right"
                        style={{ color: textTone(HD_BLUE) }}
                      >
                        {f}
                      </span>
                      <span className="text-xs" style={{ color: 'rgba(var(--hd-ink-rgb), 0.65)' }}>{desc}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* ── Truck engine form ── */}
            <form onSubmit={handleTruckSubmit} className="rounded-xl p-6 space-y-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>

              {/* VIN decode (optional) — auto-populates year/make/model/engine */}
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  VIN <span style={{ color: 'var(--hd-text-faint)' }}>(optional — auto-decodes vehicle info)</span>
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={vin}
                    onChange={e => { setVin(e.target.value.toUpperCase()); setVinError(null) }}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); decodeVin() } }}
                    maxLength={17}
                    placeholder="17-character VIN"
                    className="flex-1 min-w-0 px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20 font-mono tracking-widest uppercase"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                  <button
                    type="button"
                    onClick={decodeVin}
                    disabled={vinLoading || vin.trim().length !== 17}
                    className="px-4 py-2.5 rounded-lg text-sm font-bold text-on-fill whitespace-nowrap transition-opacity"
                    style={{ background: HD_BLUE, opacity: vinLoading || vin.trim().length !== 17 ? 0.5 : 1 }}
                  >
                    {vinLoading ? 'Decoding…' : 'Decode'}
                  </button>
                </div>
                {vinError && (
                  <p className="text-xs mt-1.5" style={{ color: 'var(--hd-warn)' }}>{vinError}</p>
                )}
                {vinDecoded && !vinError && (
                  <p className="text-xs mt-1.5" style={{ color: 'var(--hd-positive)' }}>✓ {vinDecoded} — confirm or edit below before running.</p>
                )}
                {/* The odometer at this service, beside the VIN it belongs to. Carried to the
                    quote or invoice and printed there - the warranty record. */}
                <label className="block text-xs uppercase tracking-widest mt-3 mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Odometer <span style={{ color: 'var(--hd-text-faint)' }}>(optional — miles, carries to the quote and invoice)</span>
                </label>
                <input
                  type="text" inputMode="numeric" value={odometer} onChange={e => setOdometer(e.target.value)}
                  placeholder="e.g. 123000" data-testid="qw-odometer"
                  className="w-full sm:w-56 px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
              </div>

              {/* Vehicle — Year / Make / Model / Engine (editable; override decoded values) */}
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Vehicle <span style={{ color: 'var(--hd-text-faint)' }}>(year, make, model — for vehicle-specific results)</span>
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <input
                    type="text"
                    value={vehicleYear}
                    onChange={e => setVehicleYear(e.target.value)}
                    placeholder="Year — e.g. 2020"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                  <input
                    type="text"
                    value={vehicleMake}
                    onChange={e => setVehicleMake(e.target.value)}
                    placeholder="Make — e.g. Freightliner"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                  <input
                    type="text"
                    value={vehicleModel}
                    onChange={e => setVehicleModel(e.target.value)}
                    placeholder="Model — e.g. Cascadia"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                  <input
                    type="text"
                    value={vehicleEngine}
                    onChange={e => setVehicleEngine(e.target.value)}
                    placeholder="Engine — e.g. 12.8L"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
              </div>

              {/* Engine Brand */}
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Engine Brand
                </label>
                <div className="grid grid-cols-3 rounded-lg overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
                  {(Object.keys(ENGINE_MODELS) as EngineBrand[]).map(b => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => { setTruckBrand(b); setEngineModel('') }}
                      className="text-xs font-semibold transition-colors px-1 leading-tight"
                      style={{
                        background: truckBrand === b ? HD_ORANGE : 'var(--hd-inner)',
                        color:      truckBrand === b ? ON_FILL : textTone('var(--hd-text-faint)'),
                        minHeight: 44,
                      }}
                    >
                      {b}
                    </button>
                  ))}
                </div>
              </div>

              {/* Engine Model */}
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Engine Model
                </label>
                <select
                  value={engineModel}
                  onChange={e => setEngineModel(e.target.value)}
                  required
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                >
                  <option value="">— Select model —</option>
                  {truckModelOptions.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>

              {/* SPN + FMI */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    SPN <span style={{ color: 'var(--hd-text-faint)' }}>(Suspect Parameter Number)</span>
                  </label>
                  <input
                    type="number"
                    value={spn}
                    onChange={e => setSpn(e.target.value)}
                    placeholder="e.g. 3031"
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
                <div>
                  <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                    FMI <span style={{ color: 'var(--hd-text-faint)' }}>(Failure Mode Identifier)</span>
                  </label>
                  <input
                    type="number"
                    value={fmi}
                    onChange={e => setFmi(e.target.value)}
                    placeholder={`${FMI_MIN}–${FMI_MAX}`}
                    min={FMI_MIN}
                    max={FMI_MAX}
                    className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20"
                    style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                  />
                </div>
              </div>

              {/* Symptom */}
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  Symptom / Question
                </label>
                <textarea
                  value={truckSymptom}
                  onChange={e => setTruckSymptom(e.target.value)}
                  rows={3}
                  placeholder="Describe the fault condition, symptoms, or ask a technical question…"
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20 resize-none"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
              </div>

              <button
                type="submit"
                disabled={truckLoading || !engineModel || (!spn && !fmi && !truckSymptom)}
                className="w-full py-3 rounded-xl font-bold text-on-accent text-sm transition-opacity"
                style={{
                  background: HD_ORANGE,
                  opacity:    truckLoading || !engineModel || (!spn && !fmi && !truckSymptom) ? 0.5 : 1,
                }}
              >
                {truckLoading ? (
                  <span className="flex items-center justify-center gap-2">
                    <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    {truckLoadingMsg}
                  </span>
                ) : 'Run HD QuickWrench'}
              </button>
            </form>

            {truckError && (
              <div className="rounded-xl p-4" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #7f1d1d' }}>
                <p className="text-sm text-red-400">{truckError}</p>
              </div>
            )}

            {truckAnalysis !== null && (
              <AnalysisCard
                parsedSections={truckParsedSections}
                analysis={truckAnalysis}
                disclaimer={truckDisclaimer}
                primaryTkSource={null}
                alarmPattern={null}
                tkSources={[]}
                laborRate={laborRate}
              />
            )}

            {truckAnalysis !== null && !truckLoading && qwSnapMeta.truck && (
              <SaveDiagnosticToDocument tool="truck" analysis={truckAnalysis} meta={qwSnapMeta.truck} />
            )}

            {truckAnalysis !== null && <VisualReference buttons={truckVisualButtons} />}

            {truckAnalysis !== null && (
              <PartsManager
                loading={partsLoading}
                error={partsError}
                result={partsResult}
                onRun={runTruckPartsManager}
                onClear={clearParts}
              />
            )}

            {truckAnalysis !== null && (
              <button
                type="button"
                onClick={() => setShowDelivery(true)}
                className="w-full py-3 rounded-lg text-sm font-semibold text-on-fill flex items-center justify-center gap-2"
                style={{ background: '#2969B0', minHeight: 48 }}
              >
                <span>🚚</span> Get Parts Delivered
              </button>
            )}

            {truckAnalysis !== null && (
              <RepairLaborGuide items={repairItems} category="engine" />
            )}

            {truckAnalysis !== null && (
              <SuggestedRepairs
                loading={repairLoading}
                items={repairItems}
                selectedIds={selectedRepairIds}
                onToggle={toggleRepair}
              />
            )}

            {truckAnalysis !== null && (
              <div className="space-y-2.5">
                <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--hd-text-muted)' }}>
                  <input
                    type="checkbox"
                    checked={includeDiagFee}
                    onChange={e => setIncludeDiagFee(e.target.checked)}
                    className="w-3.5 h-3.5"
                    style={{ accentColor: '#FF6600' }}
                  />
                  Include Diagnostic Fee
                </label>
                <WorkflowActions onPush={pushTruckTo} />
              </div>
            )}

            <TypedJobsPanel
              equipment="truck"
              context={[[vehicleYear, vehicleMake, vehicleModel].map(v => v.trim()).filter(Boolean).join(' '), engineModel ? `${truckBrand} ${engineModel}` : ''].filter(Boolean).join(', ')}
              blocked={[vehicleYear, vehicleMake, vehicleModel].some(v => v.trim()) || engineModel ? null : 'Enter the truck (year, make, model) or pick the engine above first - the job is answered for that truck.'}
                jobs={typedJobs}
                laborRate={laborRate}
                onAdd={job => addTypedJob('truck', job)}
                onRemove={removeTypedJob}
                onRetry={retryTypedJob}
                onHours={setTypedHours}
                onCreateQuote={() => pushTruckTo('quote')}
            />

            {truckAnalysis !== null && (
              <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
                <div className="px-5 py-3" style={{ background: 'var(--hd-sunken)', borderBottom: '1px solid var(--hd-border)' }}>
                  <p className="text-xs uppercase tracking-widest font-bold" style={{ color: 'var(--hd-text-faint)' }}>
                    OEM Service Resources
                  </p>
                </div>
                <div className="p-4 space-y-2" style={{ background: 'var(--hd-card)' }}>
                  {(truckBrand === 'Cummins' ? [
                    { name: 'Cummins QuickServe Online',     url: 'https://quickserve.cummins.com',    note: 'Free fault code lookup and service manuals' },
                    { name: 'FMCSA 49 CFR Part 396',         url: 'https://www.ecfr.gov/current/title-49/subtitle-B/chapter-III/subchapter-B/part-396', note: 'Federal inspection requirements' },
                  ] : truckBrand === 'Detroit Diesel' ? [
                    { name: 'Detroit Diesel DiagnosticLink', url: 'https://dda.detroit-diesel.com',    note: 'DD13 / DD15 / DD16 service information' },
                    { name: 'FMCSA 49 CFR Part 396',         url: 'https://www.ecfr.gov/current/title-49/subtitle-B/chapter-III/subchapter-B/part-396', note: 'Federal inspection requirements' },
                  ] : [
                    { name: 'Mercedes-Benz Trucks Service',  url: 'https://www.mercedes-benz-trucks.com/en_GB/brand/actions-and-events/truckstore/service.html', note: 'MBE 4000 / OM 926 LA service portal' },
                    { name: 'FMCSA 49 CFR Part 396',         url: 'https://www.ecfr.gov/current/title-49/subtitle-B/chapter-III/subchapter-B/part-396', note: 'Federal inspection requirements' },
                  ]).map(link => (
                    <a
                      key={link.url}
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors"
                      style={{ border: '1px solid var(--hd-border)' }}
                      onMouseEnter={e => (e.currentTarget.style.background = 'var(--hd-inner)')}
                      onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                    >
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-white">{link.name}</p>
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{link.note}</p>
                      </div>
                      <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" style={{ color: 'var(--hd-text-faint)' }}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                      </svg>
                    </a>
                  ))}
                  <a
                    href="/hd/resources"
                    className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition-colors"
                    style={{ color: 'var(--hd-accent-text)', border: `1px solid ${tint(HD_ORANGE, 19)}` }}
                    onMouseEnter={e => (e.currentTarget.style.background = `${HD_ORANGE}10`)}
                    onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  >
                    View all OEM resources →
                  </a>
                </div>
              </div>
            )}
          </>
        )}

        {/* ══════════════════════════════════════════════════════════════════════
            ELECTRICAL SYSTEMS TAB
        ══════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'electrical' && (
          <>
            {/* Topic selector */}
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <div className="px-5 py-3" style={{ background: 'var(--hd-sunken)', borderBottom: '1px solid var(--hd-border)' }}>
                <p className="text-xs uppercase tracking-widest font-bold" style={{ color: 'var(--hd-text-faint)' }}>
                  Select Topic
                </p>
              </div>
              <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-2" style={{ background: 'var(--hd-card)' }}>
                {ELECTRICAL_TOPICS.map(t => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => setElecTopic(t.key)}
                    className="text-left px-4 py-3 rounded-lg transition-colors"
                    style={elecTopic === t.key
                      ? { background: `${tint(HD_ORANGE, 13)}`, border: `1px solid ${tint(HD_ORANGE, 38)}`, minHeight: 44 }
                      : { background: 'var(--hd-sunken)',         border: '1px solid var(--hd-border)',         minHeight: 44 }
                    }
                  >
                    <p
                      className="text-sm font-semibold leading-tight"
                      style={{ color: textTone(elecTopic === t.key ? HD_ORANGE : 'rgba(var(--hd-ink-rgb), 0.75)') }}
                    >
                      {t.key}
                    </p>
                    <p className="text-xs mt-0.5 leading-snug" style={{ color: 'var(--hd-text-faint)' }}>
                      {t.desc}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            {/* Question form */}
            <form
              onSubmit={handleElecSubmit}
              className="rounded-xl p-6 space-y-5"
              style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
            >
              <div>
                <label className="block text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                  {elecTopic === 'Component Library'  && 'Which component do you need to understand or test?'}
                  {elecTopic === 'Schematic Reading'  && 'What do you need help reading or understanding?'}
                  {elecTopic === 'Fault Tracing'      && 'Describe the fault — what is not working and what you have checked so far'}
                  {elecTopic === 'Multimeter Guide'   && 'What do you need to test and what meter function are you unsure about?'}
                  {elecTopic === 'Wire Repair'        && 'Describe the wire or connector damage that needs repair'}
                </label>
                <textarea
                  value={elecQuestion}
                  onChange={e => setElecQuestion(e.target.value)}
                  rows={4}
                  placeholder={
                    elecTopic === 'Component Library' ? 'e.g. How does a relay work and how do I test one with a multimeter?' :
                    elecTopic === 'Schematic Reading' ? 'e.g. How do I trace the power feed for a circuit from the fuse panel to the load?' :
                    elecTopic === 'Fault Tracing'     ? 'e.g. ABS light on, sensor resistance checks good, but fault code keeps coming back when I wiggle the harness...' :
                    elecTopic === 'Multimeter Guide'  ? 'e.g. How do I perform a voltage drop test on a ground strap?' :
                    'e.g. Wire chafed through at a grommet — what is the proper way to repair it?'
                  }
                  className="w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder-white/20 resize-none"
                  style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}
                />
              </div>

              <button
                type="submit"
                disabled={elecLoading || !elecQuestion.trim()}
                className="w-full py-3 rounded-xl font-bold text-on-accent text-sm transition-opacity"
                style={{ background: HD_ORANGE, opacity: elecLoading || !elecQuestion.trim() ? 0.5 : 1 }}
              >
                {elecLoading ? (
                  <span className="flex items-center justify-center gap-2">
                    <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    {elecLoadingMsg}
                  </span>
                ) : `Ask HD QuickWrench — ${elecTopic}`}
              </button>
            </form>

            {elecError && (
              <div className="rounded-xl p-4" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #7f1d1d' }}>
                <p className="text-sm text-red-400">{elecError}</p>
              </div>
            )}

            {elecAnalysis !== null && (
              <AnalysisCard
                parsedSections={elecParsedSections}
                analysis={elecAnalysis}
                disclaimer={null}
                primaryTkSource={null}
                alarmPattern={null}
                tkSources={[]}
                laborRate={laborRate}
              />
            )}

            {elecAnalysis !== null && !elecLoading && qwSnapMeta.electrical && (
              <SaveDiagnosticToDocument tool="electrical" analysis={elecAnalysis} meta={qwSnapMeta.electrical} />
            )}
          </>
        )}

        {/* ══════════════════════════════════════════════════════════════════════
            PROCEDURES TAB
        ══════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'procedures' && (
          <ProceduresPanel />
        )}

        {activeTab === 'parts' && (
          <PartsReferencePanel
            onOpenTrailer={q => { setTrailerQuery(q); setActiveTab('trailer') }}
          />
        )}

        {/* ══════════════════════════════════════════════════════════════════════
            TRAILER SYSTEMS TAB
        ══════════════════════════════════════════════════════════════════════ */}
        {activeTab === 'trailer' && (
          <div className="space-y-5">
          {/* The typed-job box FIRST (Dec 19, 2026): below the full reference library it
              landed thousands of pixels under the fold. */}
          <TypedJobsPanel
            equipment="trailer"
            context={['TRAILER', [trailerYear, trailerMake, trailerModel].map(v => v.trim()).filter(Boolean).join(' '), trailerVin.trim() ? `VIN ${trailerVin.trim().toUpperCase()}` : ''].filter(Boolean).join(', ')}
            blocked={null}
              jobs={typedJobs}
              laborRate={laborRate}
              onAdd={job => addTypedJob('trailer', job)}
              onRemove={removeTypedJob}
              onRetry={retryTypedJob}
              onHours={setTypedHours}
              onCreateQuote={() => pushTrailerTo('quote')}
          >
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-2">
                <input aria-label="Trailer year" value={trailerYear} onChange={e => setTrailerYear(e.target.value)} placeholder="Year" inputMode="numeric" maxLength={4}
                  className="rounded-lg px-3 py-2 text-sm" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text)' }} />
                <input aria-label="Trailer make" value={trailerMake} onChange={e => setTrailerMake(e.target.value)} placeholder="Make (e.g. Utility)"
                  className="rounded-lg px-3 py-2 text-sm" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text)' }} />
                <input aria-label="Trailer model" value={trailerModel} onChange={e => setTrailerModel(e.target.value)} placeholder="Model (e.g. 3000R)"
                  className="rounded-lg px-3 py-2 text-sm" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text)' }} />
                <input aria-label="Trailer VIN" value={trailerVin} onChange={e => setTrailerVin(e.target.value)} placeholder="VIN" maxLength={17}
                  className="rounded-lg px-3 py-2 text-sm" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)', color: 'var(--hd-text)' }} />
            </div>
          </TypedJobsPanel>
          <TrailerSystemsPanel initialQuery={trailerQuery} />
          </div>
        )}

        {/* ══════════════════════════════════════════════════════════════════════
            TRAILER ABS TAB
        ══════════════════════════════════════════════════════════════════════ */}
        {/* TAPS & DRILLS - static sheet, no model call (components/hd/ThreadReferencePanel). */}
        {activeTab === 'threads' && <ThreadReferencePanel />}

        {activeTab === 'abs' && (
          <TrailerABSPanel
            laborRate={laborRate}
            history={absHistory}
            onHistory={setAbsHistory}
            onPush={pushAbsTo}
            onOpenTrailerReference={q => { setTrailerQuery(q); setActiveTab('trailer') }}
          />
        )}

      </div>

      {showDelivery && (
        <PartsOnTheWay
          suite="hd"
          parts={extractHDParts(partsResult)}
          vehicleInfo={activeTab === 'truck'
            // Truck-engine tab: send the truck VIN + engine brand/model (and vehicle
            // year/make/model) so the parts counter can pull the right components.
            // No unitManufacturer → routes to auto-parts stores, not reefer dealers.
            ? {
                year:   vehicleYear  || undefined,
                make:   vehicleMake  || undefined,
                model:  vehicleModel || undefined,
                engine: [truckBrand, engineModel].filter(Boolean).join(' ') || undefined,
                vin:    vin.trim()   || undefined,
              }
            // Reefer/electrical tabs are TK/Carrier units → route to reefer dealers.
            : {
                unitManufacturer: manufacturer,
                unitModel:        model,
              }
          }
          techPhone=""
          onClose={() => setShowDelivery(false)}
          onDeliveryDispatched={() => { /* tech sees tracking in-modal */ }}
        />
      )}
    </main>
  )
}

// ─── Procedures Panel ─────────────────────────────────────────────────────────

const PROCEDURE_CARDS = [
  {
    id: 'pump-down',
    name: 'Compressor Pump Down',
    category: 'Refrigeration',
    appliesTo: 'TK and Carrier — reciprocating compressors only',
    labor: '0.50 hr',
    safetyWarnings: [
      'NEVER run a scroll compressor with the suction service valve front seated — this WILL damage the scroll compressor.',
      'ALWAYS fully recover all refrigerant before opening a system with a scroll compressor.',
      'Disconnect HPCO to prevent remote start. Battery stays connected for testing.',
      'Set temperature setpoint to 0°F before beginning.',
    ],
    prerequisites: 'Set setpoint to 0°F. Verify refrigerant level is adequate before starting — a low system gives inaccurate results.',
    steps: [
      'Attach gauges.',
      'Run unit minimum 20 minutes to boil all refrigerant out of compressor oil.',
      'Disconnect both unloader valves at top of both compressor heads.',
      'With unit RUNNING fully front seat LOW SIDE (SUCTION) service valve ONLY. DO NOT front seat HIGH SIDE (DISCHARGE) service valve while unit is running.',
      'Once low side pulls into slight vacuum shut unit down.',
      'Fully front seat discharge side to isolate compressor from rest of unit.',
      'Open both valves — residual gas from high side brings low side out of vacuum and keeps non-condensables from being sucked into system.',
      'Always recover any residual into approved vessel before opening system to atmosphere.',
    ],
    notes: 'Run and check unit. Perform full pre-trip. Confirm no active codes. Return unit to service.',
  },
  {
    id: 'low-side-pump-down',
    name: 'Low Side Pump Down',
    category: 'Refrigeration',
    appliesTo: 'TK and Carrier — all systems',
    labor: '0.50 hr',
    safetyWarnings: [
      'NEVER run a scroll compressor with the suction service valve front seated.',
      'ALWAYS fully recover all refrigerant before opening a scroll system.',
      'Disconnect HPCO to prevent remote start.',
      'A 4-port manifold gauge set is essential for this procedure.',
      'Set temperature setpoint to 0°F before beginning.',
    ],
    prerequisites: 'Set setpoint to 0°F. Check and record static pressure and ambient temperature. Verify system has adequate refrigerant charge.',
    steps: [
      'Attach manifold gauges. Run unit minimum 20 minutes to boil all refrigerant from compressor oil.',
      'Remove service cap — TK at receiver tank, Carrier at king valve. Attach hose from that port to manifold gauge set.',
      'With unit still running, front seat receiver tank service valve (TK) or king valve (Carrier) and pump low side into vacuum. Target: 0 to -30 on suction gauge.',
      'Shut unit off when pumped down.',
      'Fully front seat high side (discharge) to isolate system from low side.',
      'Watch suction gauge for 2 minutes. Holds vacuum = no leak. Rises to 0 = low side leak. Rises ABOVE 0 = high-to-low side leak — valve plates or reed valves.',
      'To confirm: open discharge side while suction still seated, restart unit, pump suction back to vacuum, shut off, seat discharge. If it climbs again — confirmed internal leak.',
      'Once confirmed holding vacuum — open discharge to suction and equalize pressures.',
      'Recover any pressure above 0 into approved vessel. Keep all refrigerants out of atmosphere.',
      'RETURN TO SERVICE — back seat discharge valve 3 to 1/4 turns — open both service valves to running position.',
      'Back seat receiver tank valve. Remove yellow hose, attach to manifold gauge body. Open discharge and suction manifold knobs to pull discharge gas to low side to reduce refrigerant loss. Back seat suction side. Remove all hoses.',
    ],
    notes: 'What you can do during low side pump down — expansion valve replacement, evaporator, pan heater bar, solenoids or valves on the low side that do NOT tap into discharge side. Run and check unit. Perform full pre-trip. Confirm no active codes. Return unit to service.',
  },
  {
    id: 'refrigerant-level',
    name: 'Quick Refrigerant Level Check',
    category: 'Refrigeration',
    appliesTo: 'TK and Carrier — all systems',
    labor: '0.75 hr',
    safetyWarnings: [
      'Disconnect HPCO to prevent remote start.',
      'All refrigerant work must be performed by EPA 608 certified technicians only.',
      'Never use liquid leak detection spray — use electronic leak detector or UV dye only.',
      'Running undercharged OR overcharged system causes damage.',
      'Set temperature setpoint to 0°F before beginning.',
    ],
    prerequisites: 'Identify refrigerant type before hooking up. 2022+ TK or Carrier = almost certainly R-452A. Pre-2022 = likely R-404A. Older truck = R-134A. Very old = R-22 (reclaimed only). Use correct PT chart for YOUR refrigerant.',
    steps: [
      'Attach manifold gauges to unit service valves — suction side and discharge side.',
      'Check and record static pressure — suction and discharge equalized (unit off).',
      'Start unit and run High Speed Cool for minimum 20 minutes to stabilize. Low ambient: cover condenser to replicate 100°F ambient. Use refrigerant PT chart for target pressures.',
      'Suction pressure should be near appropriate pressure for 0°F box temperature per PT chart.',
      'Sight glass check — refrigerant should be clear. Ball should float at top of sight glass. Continuous bubbling = low charge. Empty sight glass = significantly low or empty system.',
      'If low, add slowly to suction side only. Add no more than 30 PSI above actual running suction pressure at a time. Stop when ball floats and sight glass clears.',
      'Always check refrigerant level before returning any unit to service after any refrigeration repair.',
    ],
    notes: 'PT Reference: R-404A suction ~18-22 PSI / discharge ~225-275 PSI at 95°F. R-452A suction ~16-20 PSI / discharge ~210-260 PSI. R-134A suction ~10-15 PSI / discharge ~150-200 PSI. R-22 suction ~18-22 PSI / discharge ~200-250 PSI. Always use manufacturer PT chart for exact specs.',
  },
  {
    id: 'capacity-test',
    name: 'Compressor Capacity Test',
    category: 'Refrigeration',
    appliesTo: 'TK and Carrier — reciprocating compressors only',
    labor: '0.25 hr',
    safetyWarnings: [
      'Disconnect HPCO to prevent remote start.',
      'All refrigerant work must be performed by EPA 608 certified technicians only.',
      'NEVER run a scroll compressor with suction service valve front seated.',
      'Set temperature setpoint to 0°F before beginning.',
    ],
    prerequisites: 'Three prerequisites MUST be confirmed first: (1) Engine RPMs dialed in — wrong RPM gives wrong results. (2) Refrigerant level confirmed full — run Quick Refrigerant Level Check first. (3) Low Side Pump Down completed — confirm no internal leaks before capacity test.',
    steps: [
      'Attach manifold gauges to suction and discharge service valves.',
      'Start unit in High Speed Cool. Cover condenser and build discharge to target — R-404A and R-452A: 350 PSI, R-134A: 250 PSI. Cover condenser to replicate 100°F ambient if needed.',
      'With condenser still covered and discharge holding at target, front seat low side (suction) service valve to begin pumping down.',
      'Pump compressor down to -10 inches of vacuum on suction side.',
      'Record discharge pressure at the moment suction hits -10 vacuum.',
      'Read results — R-134A should read 250 PSI discharge at -10 suction. R-404A and R-452A should read 200-250 PSI or higher discharge at -10 suction. Below spec = failed or failing compressor.',
      'Back seat suction service valve. Follow Low Side Pump Down gauge removal steps to properly remove gauges and minimize refrigerant loss.',
    ],
    notes: 'A failing compressor may still cool but takes significantly longer and will eventually fail completely. Express repairs with urgency. DOCUMENT TEST RESULTS ON THE INVOICE — record discharge pressure at -10 vacuum and note against spec. This is your proof of condition and protects you legally if customer declines repair and unit fails later. Run and check unit. Perform full pre-trip. Confirm no active codes. Return unit to service.',
  },
]

function ProceduresPanel() {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = PROCEDURE_CARDS.find(p => p.id === selectedId) ?? null

  if (selected) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => setSelectedId(null)}
          className="flex items-center gap-2 text-sm font-semibold"
          style={{ color: 'var(--hd-text-muted)' }}
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
          </svg>
          Back to Procedures
        </button>

        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
          <div className="px-5 py-4" style={{ background: 'var(--hd-inner)' }}>
            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
              {selected.category} · {selected.appliesTo}
            </p>
            <h2 className="font-condensed font-bold text-xl text-white tracking-wide">{selected.name}</h2>
            <p className="text-xs mt-1" style={{ color: 'var(--hd-text-faint)' }}>Labor: {selected.labor}</p>
          </div>

          <div className="p-5 space-y-5" style={{ background: 'var(--hd-card)' }}>
            {/* Safety warnings */}
            <div className="rounded-lg p-4" style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', border: '1px solid #F59E0B40' }}>
              <p className="text-xs font-bold uppercase tracking-widest mb-2" style={{ color: 'var(--hd-warn)' }}>⚠ Safety Requirements</p>
              <ul className="space-y-1.5">
                {selected.safetyWarnings.map((w, i) => (
                  <li key={i} className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                    • {w}
                  </li>
                ))}
              </ul>
            </div>

            {/* Prerequisites */}
            <div>
              <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-accent-text)' }}>Prerequisites</p>
              <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.8)' }}>{selected.prerequisites}</p>
            </div>

            {/* Steps */}
            <div>
              <p className="text-xs uppercase tracking-widest mb-3" style={{ color: textTone(HD_BLUE) }}>Steps</p>
              <ol className="space-y-3">
                {selected.steps.map((step, i) => (
                  <li key={i} className="flex gap-3">
                    <span
                      className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 mt-0.5"
                      style={{ background: 'var(--hd-border)', color: textTone(HD_BLUE) }}
                    >
                      {i + 1}
                    </span>
                    <p className="text-sm leading-relaxed pt-0.5" style={{ color: 'rgba(var(--hd-ink-rgb), 0.85)' }}>{stripListNumber(step)}</p>
                  </li>
                ))}
              </ol>
            </div>

            {/* Notes */}
            {selected.notes && (
              <div className="rounded-lg p-4" style={{ background: 'var(--hd-inner)' }}>
                <p className="text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-positive)' }}>Field Notes / Closeout</p>
                <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>{selected.notes}</p>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
          Field-Verified · 17-Year Reefer Tech
        </p>
        <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
          Standard refrigeration procedures. Tap any card for full step-by-step walkthrough.
        </p>
      </div>


      <div className="space-y-3">
        {PROCEDURE_CARDS.map(proc => (
          <button
            key={proc.id}
            type="button"
            onClick={() => setSelectedId(proc.id)}
            className="w-full rounded-xl p-4 text-left transition-opacity active:opacity-70"
            style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
          >
            <div className="flex items-start gap-3">
              <div
                className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0"
                style={{ background: 'var(--hd-inner)' }}
              >
                <svg className="w-5 h-5" fill="none" stroke={HD_BLUE} strokeWidth={1.8} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-condensed font-bold text-white text-base leading-tight">{proc.name}</p>
                <p className="text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>
                  {proc.category} · {proc.appliesTo} · {proc.labor}
                </p>
                <p className="text-xs mt-1.5 font-medium" style={{ color: 'var(--hd-warn)' }}>
                  {proc.steps.length} steps
                </p>
              </div>
              <svg className="w-5 h-5 flex-shrink-0 mt-0.5" fill="none" stroke="rgba(var(--hd-ink-rgb), 0.25)" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </div>
          </button>
        ))}
      </div>

      <p className="text-xs text-center" style={{ color: 'var(--hd-text-faint)' }}>
        Field-verified procedures · EPA 608 certification required for all refrigerant work
      </p>
    </div>
  )
}

// ─── Parts Reference Panel ────────────────────────────────────────────────────

interface PartsRefEntry {
  id:              string
  manufacturer:    string
  unit_family:     string | null
  part_category:   string
  part_function:   string
  oem_part_number: string | null
  baldwin:         string | null
  napa_gold:       string | null
  luber_finer:     string | null
  donaldson:       string | null
  fleetguard:      string | null
  wix:             string | null
  dayco:           string | null
  continental:     string | null
  gates:           string | null
  notes:           string | null
}

type PartsFilter = 'all' | 'Filter' | 'Belt' | 'Thermostat' | 'Note' | 'TK' | 'Carrier'

const CHIP_CONFIG: Record<string, { label: string; bg: string; color: string }> = {
  baldwin:     { label: 'Baldwin',     bg: '#1A6BAF25', color: 'var(--hd-info)' },
  napa_gold:   { label: 'NAPA Gold',   bg: '#F59E0B25', color: 'var(--hd-warn)' },
  luber_finer: { label: 'Luber-finer', bg: '#22C55E25', color: 'var(--hd-positive)' },
  donaldson:   { label: 'Donaldson',   bg: '#E85D2425', color: '#FB923C' },
  fleetguard:  { label: 'Fleetguard',  bg: '#EF444425', color: 'var(--hd-negative)' },
  wix:         { label: 'WIX',         bg: '#8B5CF625', color: '#A78BFA' },
  dayco:       { label: 'Dayco',       bg: '#0EA5E925', color: 'var(--hd-info)' },
  continental: { label: 'Continental', bg: '#6B728025', color: 'var(--hd-text-faint)' },
  gates:       { label: 'Gates',       bg: '#1D4ED825', color: 'var(--hd-info)' },
}

// Aftermarket cross-reference columns, in counter-preference order. Drives both the
// chip row on each card and the part-number lookup below.
const XREF_KEYS = [
  'baldwin', 'napa_gold', 'luber_finer', 'donaldson',
  'fleetguard', 'wix', 'dayco', 'continental', 'gates',
] as const

// unit_family values that mean "fits everything from this manufacturer" rather than
// naming a model. See matchesUnitModel for why they are never filtered out.
const UNIVERSAL_FAMILIES = new Set(['ALL', 'ALL-TK', 'ALL-CARRIER'])

// The table is ~960 rows. Even a broad filter chip on its own can return several
// hundred, which is unreadable on a phone at a parts counter and slow to paint, so
// the card list is capped and the mechanic is told to narrow instead.
const RESULT_LIMIT = 120

// Mechanics type the same unit three different ways: "S-600", "s600", "s 600".
// Fold case and strip separators so all of them collapse to one comparable key.
// Applied to BOTH sides of every model comparison.
function normalizeModel(value: string): string {
  return value.toLowerCase().replace(/[\s\-._/]+/g, '')
}

function isUniversalFamily(unitFamily: string | null): boolean {
  return !!unitFamily && UNIVERSAL_FAMILIES.has(unitFamily.trim().toUpperCase())
}

// unit_family holds a comma-separated fits-list — 'Precedent S-600,S-600M,S-610DE'
// or 'X4 7300,X4 7500' — so the typed model is matched against each entry
// individually rather than against the whole string.
//
// ALL / ALL-TK / ALL-Carrier rows are universal parts. "Applies to every unit"
// includes the unit being searched, so they deliberately PASS a model search
// instead of being dropped for not naming the model. They cannot be narrowed by
// model at all — the manufacturer chips (TK / Carrier) are what separates
// ALL-TK from ALL-Carrier — so they are sorted below the named-model hits by
// modelSpecificity, keeping the exact fits first.
function matchesUnitModel(unitFamily: string | null, needle: string): boolean {
  if (!needle) return true

  // THE CATCH-ALL RULE. A universal row used to PASS a model search, on the reasoning
  // that "fits every unit" includes this one. That reasoning is what made a Carrier
  // Supra 660 return twelve parts when the right answer was three: eleven of the twelve
  // named no model at all, and six were Thermo King parts offered for a Carrier unit.
  //
  // "Fits everything" is not an answer to "what fits THIS unit". These rows are real
  // parts and they are still shown - but only when no model is being searched, which is
  // where a mechanic browsing by part type will find them.
  if (isUniversalFamily(unitFamily)) return false

  if (!unitFamily) return false

  // Still a SUBSTRING match per entry, unlike the new /api/parts/search which is exact.
  // Deliberate, because this table's entries embed a prefix - "Precedent S-600,S-600M"
  // - so a typed "S-600" has to match inside an entry or correct answers are lost.
  // part_fitment has one model per row, which is why it can afford to be exact.
  const n = normalizeModel(needle)
  return unitFamily.split(',').some(entry => normalizeModel(entry).includes(n))
}

// 0 = this row names the model, 1 = it is a universal row riding along.
function modelSpecificity(unitFamily: string | null): number {
  return isUniversalFamily(unitFamily) ? 1 : 0
}

// Does this row's make match the one being searched? "Both" matches either.
//
// A Carrier unit must never return a Thermo King part. The chips already filter by
// make, but a typed model with no chip selected used to return both makes - so a Supra
// search offered TK filters. This is applied whenever a model is typed, using the make
// the model itself implies, so the mechanic does not have to remember to press a chip.
function manufacturerAllows(rowMfr: string, wanted: 'TK' | 'Carrier' | null): boolean {
  if (!wanted) return true
  if (rowMfr === 'Both') return true
  return rowMfr === wanted
}

// Which make a typed model belongs to, when it is unambiguous. Returns null rather than
// guessing - a model this does not recognise constrains nothing.
const CARRIER_MODEL = /^(supra|vector|ultra|ultima|solara|maxima|xtc|genx|phoenix|extra|tm1000|2100a|2500a|7300|7500)/i
const TK_MODEL = /^(sb|slx|spectrum|precedent|super|sentry|magnum|tripac|smx|rd|td|md|kd|bkd|t-?[0-9]|ts-|v-[0-9]|c-600|s-600|s-610|s-700|a500|shz|xmt|nwd)/i

function makeFromModel(model: string): 'TK' | 'Carrier' | null {
  const m = model.trim()
  if (!m) return null
  if (CARRIER_MODEL.test(m)) return 'Carrier'
  if (TK_MODEL.test(m)) return 'TK'
  return null
}

// The Part / Function box searches part_function — that is what "belt" means to a
// mechanic. The old single box also searched notes and every cross-ref column, so
// "belt" matched any row whose notes merely mentioned one.
//
// The one exception: text containing a digit is almost certainly a part number in
// hand ("781968", "50-00162-25"), never a description, so those also match the OEM
// and aftermarket number columns. That keeps the counter workflow — number in hand,
// find the cross-reference — without letting plain words leak back into number fields.
function matchesPartQuery(part: PartsRefEntry, needle: string): boolean {
  if (!needle) return true
  if (part.part_function.toLowerCase().includes(needle)) return true
  if (!/\d/.test(needle)) return false
  const asNumber = normalizeModel(needle)
  return [part.oem_part_number, ...XREF_KEYS.map(k => part[k])]
    .some(v => v && normalizeModel(v).includes(asNumber))
}

// Notes carry supersession guidance ("Superseded by 781968", "STOCK THIS instead
// of 50-00162-25") which is the single most useful line on the card — flag those
// so they read as an instruction rather than as fine print.
function isSupersessionNote(note: string): boolean {
  return /supersed|instead of|stock this|replaced by|use\s+\d/i.test(note)
}

// 'ALL-TK' is a database value, not something to show a mechanic.
function fitsLabel(part: PartsRefEntry): string | null {
  if (!part.unit_family) return null
  const fam = part.unit_family.trim().toUpperCase()
  if (fam === 'ALL')         return 'Fits all units'
  if (fam === 'ALL-TK')      return 'Fits all Thermo King units'
  if (fam === 'ALL-CARRIER') return 'Fits all Carrier units'
  return part.unit_family
}

function PartsReferencePanel({ onOpenTrailer }: { onOpenTrailer: (query: string) => void }) {
  const [parts,     setParts]     = useState<PartsRefEntry[]>([])
  const [loading,   setLoading]   = useState(true)
  const [error,     setError]     = useState<string | null>(null)
  const [modelText, setModelText] = useState('')
  const [partText,  setPartText]  = useState('')
  const [filter,    setFilter]    = useState<PartsFilter>('all')

  useEffect(() => {
    fetch('/api/hd/parts-reference')
      .then(r => r.json())
      .then(data => { setParts(data.parts ?? []); setLoading(false) })
      .catch(() => { setError('Failed to load parts reference data.'); setLoading(false) })
  }, [])

  const modelQ = modelText.trim()
  const partQ  = partText.trim().toLowerCase()
  const hasQuery = modelQ.length > 0 || partQ.length > 0

  // ── Cross-surface: trailer specs for a parts-counter search ──
  // "brake chamber", "slack adjuster", "7-way plug" and "torque spec" are trailer
  // reference entries, not reefer parts, so the Parts Ref table has nothing for
  // them. Rather than change how parts are searched, the trailer library is read
  // alongside it and matches are offered as their own section. Silent when the
  // trailer table is empty, still loading, or unreachable.
  const trailer = useTrailerReference()

  // Two characters would match nearly every row; three is where a typed word starts
  // meaning something ("abs", "air", "cam").
  const trailerHits = useMemo(
    () => (partQ.length >= 3 ? trailer.rows.filter(r => matchesTrailerQuery(r, partQ)) : []),
    [trailer.rows, partQ],
  )

  const matches = useMemo(() => {
    const byFilter = parts.filter(p => {
      if (filter === 'Filter')     return p.part_category === 'Filter'
      if (filter === 'Belt')       return p.part_category === 'Belt' || p.part_category === 'Stocking Note'
      if (filter === 'Thermostat') return p.part_category === 'Thermostat'
      if (filter === 'Note')       return p.part_category === 'Stocking Note' || p.part_category === 'Hardware'
      if (filter === 'TK')         return p.manufacturer === 'TK' || p.manufacturer === 'Both'
      if (filter === 'Carrier')    return p.manufacturer === 'Carrier' || p.manufacturer === 'Both'
      return true
    })

    // MANUFACTURER CONSTRAINS ABSOLUTELY once a model is typed. A chip overrides it,
    // because that is an explicit choice; otherwise the make is taken from the model
    // itself. A Carrier Supra must never return a Thermo King part, and relying on the
    // mechanic to press a chip first is how six TK parts came back for a Supra 660.
    const chipMake: 'TK' | 'Carrier' | null =
      filter === 'TK' ? 'TK' : filter === 'Carrier' ? 'Carrier' : null
    const impliedMake = chipMake ?? (modelQ ? makeFromModel(modelQ) : null)

    // Model AND function: both boxes are optional, either alone still searches, and
    // together they intersect - "S-600" + "belt" returns S-600 belts, nothing else.
    const found = byFilter.filter(p =>
      manufacturerAllows(p.manufacturer, impliedMake) &&
      matchesUnitModel(p.unit_family, modelQ) &&
      matchesPartQuery(p, partQ))

    // Named-model rows above universal ones, then alphabetically by what the
    // mechanic reads first. Sort a copy — filter already returned a new array.
    return found.sort((a, b) =>
      modelSpecificity(a.unit_family) - modelSpecificity(b.unit_family) ||
      a.part_function.localeCompare(b.part_function)
    )
  }, [parts, filter, modelQ, partQ])

  // Stocking notes are their own category (a handful of rows) and always ride at the
  // top of whatever matched. Hardware is NOT lumped in with them any more: it grew
  // from a few rows to ~173 real parts with OEM numbers, so it renders as normal
  // cards where its part numbers and cross-references are visible.
  const stockingNotes = matches.filter(p => p.part_category === 'Stocking Note')
  const regularParts  = matches.filter(p => p.part_category !== 'Stocking Note')

  // With nothing typed and no chip picked, dumping every row is useless — prompt
  // instead, and show the stocking notes, which are worth reading unprompted.
  const idle    = !hasQuery && filter === 'all'
  const visible = idle ? [] : regularParts.slice(0, RESULT_LIMIT)

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <svg className="w-6 h-6 animate-spin mx-auto mb-3" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke={HD_ORANGE} strokeWidth="4" />
            <path className="opacity-75" fill={HD_ORANGE} d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>Loading parts reference...</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="rounded-xl p-4" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #7f1d1d' }}>
        <p className="text-sm text-red-400">{error}</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">

      <div>
        <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
          Field-Verified Cross-Reference
        </p>
        <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
          Search by unit model and what the part does — then buy it from whatever supplier is nearby.
        </p>
      </div>

      {/* Two-field search: unit model AND part function */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label
            htmlFor="parts-model"
            className="block text-xs uppercase tracking-widest mb-1.5"
            style={{ color: 'var(--hd-text-faint)' }}
          >
            Unit Model
          </label>
          <input
            id="parts-model"
            type="text"
            value={modelText}
            onChange={e => setModelText(e.target.value)}
            placeholder="S-600, X4 7300, Supra 950…"
            autoComplete="off"
            className="w-full px-4 py-3 rounded-xl text-sm text-white placeholder-white/20"
            style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
          />
        </div>
        <div>
          <label
            htmlFor="parts-function"
            className="block text-xs uppercase tracking-widest mb-1.5"
            style={{ color: 'var(--hd-text-faint)' }}
          >
            Part / Function
          </label>
          <input
            id="parts-function"
            type="text"
            value={partText}
            onChange={e => setPartText(e.target.value)}
            placeholder="11-9959 or 30-60143-01"
            autoComplete="off"
            className="w-full px-4 py-3 rounded-xl text-sm text-white placeholder-white/20"
            style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
          />
        </div>
      </div>

      {/* Filter buttons */}
      <div className="flex flex-wrap gap-2">
        {([
          { key: 'all',        label: 'All'         },
          { key: 'Filter',     label: 'Filters'     },
          { key: 'Belt',       label: 'Belts'       },
          { key: 'Thermostat', label: 'Thermostats' },
          { key: 'Note',       label: 'Notes'       },
          { key: 'TK',         label: 'TK'          },
          { key: 'Carrier',    label: 'Carrier'     },
        ] as { key: PartsFilter; label: string }[]).map(f => (
          <button
            key={f.key}
            type="button"
            onClick={() => setFilter(f.key)}
            className="px-4 py-2 rounded-lg text-xs font-semibold transition-colors"
            style={filter === f.key
              ? { background: HD_ORANGE, color: 'var(--hd-text)' }
              : { background: 'var(--hd-card)', color: 'var(--hd-text-muted)', border: '1px solid var(--hd-border)' }
            }
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Result count / clear */}
      {!idle && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
            {regularParts.length === 0
              ? 'No matching parts'
              : `${regularParts.length} part${regularParts.length === 1 ? '' : 's'}${
                  regularParts.length > RESULT_LIMIT ? ` — showing the first ${RESULT_LIMIT}` : ''
                }`}
          </p>
          {hasQuery && (
            <button
              type="button"
              onClick={() => { setModelText(''); setPartText('') }}
              className="text-xs font-semibold flex-shrink-0"
              style={{ color: 'var(--hd-accent-text)' }}
            >
              Clear search
            </button>
          )}
        </div>
      )}

      {/* Stocking notes — always ride at the top of whatever matched */}
      {stockingNotes.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-accent-text)' }}>
            Stocking Notes
          </p>
          {stockingNotes.map(note => (
            <div
              key={note.id}
              className="rounded-xl p-4"
              style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', border: `1px solid ${tint(HD_ORANGE, 25)}` }}
            >
              <div className="flex items-start gap-2 mb-2">
                <span style={{ color: 'var(--hd-accent-text)', fontSize: 15, lineHeight: '1.3', flexShrink: 0 }}>⚑</span>
                <p className="font-semibold text-sm leading-snug" style={{ color: 'var(--hd-accent-text)' }}>
                  {note.part_function}
                </p>
              </div>
              {note.notes && (
                <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                  {note.notes}
                </p>
              )}
              <div className="flex gap-2 mt-2 flex-wrap">
                <span className="text-xs px-2 py-0.5 rounded" style={{ background: 'var(--hd-inner)', color: 'var(--hd-text-faint)' }}>
                  {note.manufacturer === 'Both' ? 'TK + Carrier' : note.manufacturer}
                </span>
                {fitsLabel(note) && (
                  <span className="text-xs px-2 py-0.5 rounded" style={{ background: 'var(--hd-inner)', color: 'var(--hd-text-faint)' }}>
                    {fitsLabel(note)}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Trailer cross-surface — the query matched the trailer reference library */}
      {trailerHits.length > 0 && (
        <div className="rounded-xl overflow-hidden" style={{ border: `1px solid ${tint(HD_BLUE, 33)}` }}>
          <div
            className="px-4 py-2.5 flex items-center justify-between gap-3"
            style={{ background: 'var(--hd-inner)' }}
          >
            <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-info)' }}>
              Also in Trailer Systems · {trailerHits.length}
            </p>
            <button
              type="button"
              onClick={() => onOpenTrailer(partText.trim())}
              className="text-xs font-semibold flex-shrink-0"
              style={{ color: 'var(--hd-accent-text)' }}
            >
              Open Trailer Systems →
            </button>
          </div>
          <div style={{ background: 'var(--hd-card)' }}>
            {trailerHits.slice(0, 4).map(row => (
              <div
                key={row.id}
                className="px-4 py-2.5 flex items-start justify-between gap-3"
                style={{ borderTop: '1px solid var(--hd-border)' }}
              >
                <div className="min-w-0">
                  <p className="text-sm text-white leading-snug">{row.component}</p>
                  <p className="text-xs mt-0.5 leading-snug" style={{ color: 'var(--hd-text-faint)' }}>
                    {row.system} · {row.description}
                  </p>
                </div>
                {row.value && (
                  <span
                    className="text-sm font-bold flex-shrink-0 font-mono"
                    style={{ color: 'var(--hd-accent-text)' }}
                  >
                    {formatSpec(row)}
                  </span>
                )}
              </div>
            ))}
            {trailerHits.length > 4 && (
              <p
                className="px-4 py-2 text-xs"
                style={{ borderTop: '1px solid var(--hd-border)', color: 'var(--hd-text-faint)' }}
              >
                {trailerHits.length - 4} more trailer {trailerHits.length - 4 === 1 ? 'spec' : 'specs'} match this search.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Idle prompt — no query, no chip: say what is searchable instead of dumping it */}
      {idle && (
        <div className="rounded-xl p-5 text-center" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="text-sm font-semibold mb-1.5 text-white">
            {parts.length.toLocaleString()} parts searchable
          </p>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
            Type a unit model, a part description, or both — &ldquo;S-600&rdquo; + &ldquo;belt&rdquo;.
            Either box works on its own. A part number in the Part / Function box finds
            its cross-references. Or pick a category below.
          </p>
        </div>
      )}

      {/* Trailer hits count as results — "No results" beside a list of them would be a lie */}
      {/* The old text here told the mechanic to type LESS of the model. That was a
          workaround for the catch-all leak above, and it taught people to defeat the
          filter that makes the answer correct. An empty result now says what it means. */}
      {!idle && regularParts.length === 0 && stockingNotes.length === 0 && trailerHits.length === 0 && (
        <div className="text-center py-8">
          <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
            Nothing is recorded for that.
          </p>
          <p className="text-xs mt-2" style={{ color: 'var(--hd-text-faint)' }}>
            That means nobody has recorded a part for it yet - not that no part exists.
          </p>
          <Link href="/parts/find" className="inline-block mt-3 text-xs underline" style={{ color: 'var(--hd-accent-text)' }}>
            Search the full parts catalog by unit
          </Link>
        </div>
      )}

      {/* Regular parts cards */}
      {visible.length > 0 && (
        <div className="space-y-3">
          {visible.map(part => {
            const chips = XREF_KEYS
              .map(key => ({ key, val: part[key] }))
              .filter((c): c is { key: typeof XREF_KEYS[number]; val: string } => !!c.val)

            const mfgColor =
              part.manufacturer === 'TK'      ? '#60A5FA' :
              part.manufacturer === 'Both'    ? '#9CA3AF' : '#FB923C'
            const mfgBg =
              part.manufacturer === 'TK'      ? '#1A6BAF22' :
              part.manufacturer === 'Both'    ? '#6B728022' : '#E85D2422'

            const fits      = fitsLabel(part)
            const universal = isUniversalFamily(part.unit_family)
            const flagNote  = !!part.notes && isSupersessionNote(part.notes)

            return (
              <div
                key={part.id}
                className="rounded-xl overflow-hidden"
                style={{ border: '1px solid var(--hd-border)' }}
              >
                {/* Header */}
                <div className="px-4 pt-3 pb-3" style={{ background: 'var(--hd-inner)' }}>
                  <div className="flex items-start gap-2 justify-between">
                    <div className="flex-1 min-w-0">
                      <p className="text-xs mb-1 leading-snug" style={{ color: 'var(--hd-text-muted)' }}>
                        {part.part_function}
                      </p>
                      {part.oem_part_number ? (
                        <p
                          className="font-bold text-2xl leading-tight"
                          style={{ color: 'var(--hd-accent-text)', fontFamily: 'monospace', wordBreak: 'break-all' }}
                        >
                          {part.oem_part_number}
                        </p>
                      ) : (
                        <p className="text-sm italic" style={{ color: 'var(--hd-text-faint)' }}>
                          No OEM number
                        </p>
                      )}
                    </div>
                    <span
                      className="text-xs font-bold px-2 py-0.5 rounded flex-shrink-0 mt-0.5"
                      style={{ background: mfgBg, color: textTone(mfgColor) }}
                    >
                      {part.manufacturer === 'Both' ? 'TK+CT' : part.manufacturer}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 mt-2">
                    <span className="text-xs px-2 py-0.5 rounded" style={{ background: 'var(--hd-sunken)', color: 'var(--hd-text-muted)' }}>
                      {part.part_category}
                    </span>
                    {fits && (
                      <span
                        className="text-xs px-2 py-0.5 rounded"
                        style={universal
                          ? { background: 'var(--hd-sunken)', color: 'var(--hd-text-muted)', fontStyle: 'italic' }
                          : { background: 'var(--hd-sunken)', color: 'var(--hd-text-muted)' }
                        }
                      >
                        {fits}
                      </span>
                    )}
                  </div>
                </div>

                {/* Cross-reference chips */}
                {chips.length > 0 && (
                  <div className="px-4 py-3" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>
                    <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>
                      Cross-Reference
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {chips.map(c => {
                        const cfg = CHIP_CONFIG[c.key]
                        return (
                          <div
                            key={c.key}
                            className="flex flex-col px-2.5 py-1.5 rounded-lg"
                            style={{ background: cfg.bg, border: `1px solid ${tint(cfg.color, 19)}` }}
                          >
                            <span className="text-xs font-bold leading-none mb-0.5" style={{ color: textTone(cfg.color) }}>
                              {cfg.label}
                            </span>
                            <span className="text-xs font-mono text-white leading-none">{c.val}</span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* Notes — supersession guidance is the whole point of this field, so it
                    gets the orange treatment rather than being greyed out at the bottom */}
                {part.notes && (
                  <div
                    className="px-4 py-3"
                    style={flagNote
                      ? { background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', borderTop: `1px solid ${tint(HD_ORANGE, 25)}` }
                      : { background: 'var(--hd-sunken)', borderTop: '1px solid var(--hd-border)' }
                    }
                  >
                    <div className="flex items-start gap-2">
                      {flagNote && (
                        <span style={{ color: 'var(--hd-accent-text)', fontSize: 14, lineHeight: '1.4', flexShrink: 0 }}>⚑</span>
                      )}
                      <p
                        className="text-sm leading-relaxed"
                        style={{ color: textTone(flagNote ? HD_ORANGE : 'rgba(var(--hd-ink-rgb), 0.6)') }}
                      >
                        {part.notes}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )
          })}

          {regularParts.length > RESULT_LIMIT && (
            <p className="text-xs text-center py-2" style={{ color: 'var(--hd-text-faint)' }}>
              {regularParts.length - RESULT_LIMIT} more matches — add a unit model or part description to narrow.
            </p>
          )}
        </div>
      )}

      {/* Disclaimer */}
      <div className="rounded-lg p-3" style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}>
        <p className="text-xs leading-relaxed text-center" style={{ color: 'var(--hd-text-faint)' }}>
          Part numbers provided for cross-reference and field reference purposes only.
          Always verify fitment for your specific unit model, engine type, and year before ordering.
          National Wrench Index is not responsible for incorrect part selection.
        </p>
      </div>

    </div>
  )
}

// ─── Trailer Systems Panel ────────────────────────────────────────────────────
//
// Reads hd_trailer_reference (migration 124) through /api/hd/trailer-reference.
// The table is small — a few hundred spec rows — so it follows the Parts Ref
// idiom: download it once, then filter every keystroke in TypeScript with no
// round trip. The route's own q= / system= filters exist for API callers; this
// panel deliberately does not use them, so no user text reaches the query.

interface TrailerRefEntry {
  id:           string
  system:       TrailerSystem
  component:    string
  description:  string
  value:        string | null
  units:        string | null
  notes:        string | null
  manufacturer: string
}

// Display order for the filter chips and the grouped result list. Typed as
// TrailerSystem[] so it cannot drift from the shared contract.
const TRAILER_SYSTEM_ORDER: TrailerSystem[] = [
  'Air Brakes',
  'Brake Chambers',
  'Slack Adjusters',
  'Brake Shoes & Drums',
  'ABS',
  'Electrical',
  'Torque Specs',
]

// Full names are too long for a chip row on a phone.
const TRAILER_SYSTEM_LABEL: Record<TrailerSystem, string> = {
  'Air Brakes':          'Air Brakes',
  'Brake Chambers':      'Chambers',
  'Slack Adjusters':     'Slacks',
  'Brake Shoes & Drums': 'Shoes/Drums',
  'ABS':                 'ABS',
  'Electrical':          'Electrical',
  'Torque Specs':        'Torque',
}

const TRAILER_SYSTEM_COLOR: Record<TrailerSystem, string> = {
  'Air Brakes':          '#38BDF8',
  'Brake Chambers':      '#FB923C',
  'Slack Adjusters':     '#A78BFA',
  'Brake Shoes & Drums': '#F87171',
  'ABS':                 '#4ADE80',
  'Electrical':          '#F59E0B',
  'Torque Specs':        '#60A5FA',
}

function trailerSystemColor(system: string): string {
  return TRAILER_SYSTEM_COLOR[system as TrailerSystem] ?? 'var(--hd-text-muted)'
}

// '450-500' + 'PSI' → '450-500 PSI'. A value with no units renders bare; a row
// with no value at all (a procedure, or an ABS code meaning) renders nothing.
function formatSpec(row: TrailerRefEntry): string {
  if (!row.value) return ''
  return row.units ? `${row.value} ${row.units}` : row.value
}

// system is part of the searchable text so "abs" or "torque" finds the whole system
// even when the row itself never repeats the word. value/units/notes are in as well,
// so a figure in hand ("0.020") finds the row it belongs to.
function trailerHaystack(row: TrailerRefEntry): string {
  return [row.system, row.component, row.description, row.value, row.units, row.notes]
    .filter(Boolean).join(' ').toLowerCase()
}

// Single characters match everything; they are noise, not search terms.
function trailerTokens(needle: string): string[] {
  return needle.split(/\s+/).filter(t => t.length > 1)
}

// Strict: every word must appear somewhere in the row. Token AND is what makes the
// two-word searches work — "brake chamber" must not match every row that merely says
// "brake", and "torque spec" finds the Torque Specs system through its name.
function matchesTrailerQuery(row: TrailerRefEntry, needle: string): boolean {
  if (!needle) return true
  const tokens = trailerTokens(needle)
  if (tokens.length === 0) return true
  const hay = trailerHaystack(row)
  return tokens.every(token => hay.includes(token))
}

// Strict token-AND, with one fallback: a multi-word query that matches nothing exactly
// falls back to the rows matching the most of its words, best first. A tech types
// "7-way plug" for a connector the book calls a "7-Way RV Blade Connector" — token AND
// alone answers that with a blank screen while the row he wants is right there. The
// fallback is deliberately NOT used by the Parts Ref cross-surface, where it would
// pull trailer rows into an unrelated reefer-parts search ("water pump" → every row
// that says "pump"). Here the tech has already asked for trailer data.
function searchTrailerRows(
  rows: TrailerRefEntry[],
  needle: string,
): { rows: TrailerRefEntry[]; relaxed: boolean } {
  const tokens = needle ? trailerTokens(needle) : []
  if (tokens.length === 0) return { rows, relaxed: false }

  const scored = rows.map(row => {
    const hay = trailerHaystack(row)
    return { row, hits: tokens.filter(t => hay.includes(t)).length }
  })

  const strict = scored.filter(s => s.hits === tokens.length)
  if (strict.length > 0 || tokens.length < 2) {
    return { rows: strict.map(s => s.row), relaxed: false }
  }

  const partial = scored.filter(s => s.hits > 0).sort((a, b) => b.hits - a.hits)
  return { rows: partial.map(s => s.row), relaxed: partial.length > 0 }
}

interface TrailerReferenceState {
  rows:      TrailerRefEntry[]
  loading:   boolean
  error:     string | null
  /** false when migration 124 has not been run — an empty state, not a failure. */
  available: boolean
}

// Shared by the Trailer Systems panel and by the Parts Ref panel's cross-surface
// section, so both read the same library from one place.
function useTrailerReference(): TrailerReferenceState {
  const [rows,      setRows]      = useState<TrailerRefEntry[]>([])
  const [loading,   setLoading]   = useState(true)
  const [error,     setError]     = useState<string | null>(null)
  const [available, setAvailable] = useState(true)

  useEffect(() => {
    let cancelled = false
    fetch('/api/hd/trailer-reference')
      .then(r => r.json())
      .then((data: { trailer?: TrailerRefEntry[]; available?: boolean; error?: string }) => {
        if (cancelled) return
        if (data.error) { setError(data.error); setLoading(false); return }
        setRows(data.trailer ?? [])
        setAvailable(data.available !== false)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setError('Failed to load trailer reference data.')
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [])

  return { rows, loading, error, available }
}

function TrailerSystemsPanel({ initialQuery }: { initialQuery: string }) {
  const { rows, loading, error, available } = useTrailerReference()

  // Seeded from the Parts Ref hand-off; plain local state after that. The panel
  // unmounts when the tab changes, so each arrival starts from the current hand-off.
  const [searchText, setSearchText] = useState(initialQuery)
  const [system,     setSystem]     = useState<TrailerSystem | 'all'>('all')

  const needle = searchText.trim().toLowerCase()

  const { matches, relaxed } = useMemo(() => {
    const scoped = system === 'all' ? rows : rows.filter(r => r.system === system)
    const found  = searchTrailerRows(scoped, needle)
    // Grouping by system is worth more to a tech than raw relevance order, so the
    // relaxed ranking is only used to decide WHICH rows show, not where they sit.
    const sorted = [...found.rows].sort((a, b) =>
      TRAILER_SYSTEM_ORDER.indexOf(a.system) - TRAILER_SYSTEM_ORDER.indexOf(b.system) ||
      a.component.localeCompare(b.component)
    )
    return { matches: sorted, relaxed: found.relaxed }
  }, [rows, system, needle])

  const visible = matches.slice(0, RESULT_LIMIT)

  // Grouped under system headings so a broad search still reads as a reference
  // book rather than one long undifferentiated list.
  const groups = useMemo(() => {
    const bySystem = new Map<string, TrailerRefEntry[]>()
    for (const row of visible) {
      const list = bySystem.get(row.system)
      if (list) list.push(row)
      else bySystem.set(row.system, [row])
    }
    return [...bySystem.entries()].map(([name, list]) => ({ name, list }))
  }, [visible])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <svg className="w-6 h-6 animate-spin mx-auto mb-3" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke={HD_ORANGE} strokeWidth="4" />
            <path className="opacity-75" fill={HD_ORANGE} d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>Loading trailer reference...</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="rounded-xl p-4" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))', border: '1px solid #7f1d1d' }}>
        <p className="text-sm text-red-400">{error}</p>
      </div>
    )
  }

  // Nothing published yet — the table is missing, or exists with no rows. This is
  // the state the panel ships in, before migration 124 is run and the library is
  // seeded, so it has to read as "not here yet", not as a broken screen.
  if (rows.length === 0) {
    return (
      <div className="rounded-xl p-6 text-center" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
        <p className="text-sm font-semibold mb-1.5 text-white">Trailer reference not loaded yet</p>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
          {available
            ? 'The trailer systems library is published but has no entries yet. Air brakes, brake chambers, slack adjusters, shoes and drums, ABS, electrical and torque specs will appear here as soon as it is loaded.'
            : 'The trailer systems library has not been published to this account yet. Everything else in QuickWrench works normally.'}
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-4">

      <div>
        <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
          Trailer Systems Reference
        </p>
        <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
          Air brakes, chambers, slack adjusters, shoes and drums, ABS, electrical and torque specs.
        </p>
      </div>

      {/* Search */}
      <div>
        <label
          htmlFor="trailer-search"
          className="block text-xs uppercase tracking-widest mb-1.5"
          style={{ color: 'var(--hd-text-faint)' }}
        >
          Component / Spec
        </label>
        <input
          id="trailer-search"
          type="text"
          value={searchText}
          onChange={e => setSearchText(e.target.value)}
          placeholder="brake chamber, slack adjuster, ABS code, 7-way plug…"
          autoComplete="off"
          className="w-full px-4 py-3 rounded-xl text-sm text-white placeholder-white/20"
          style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
        />
      </div>

      {/* System filter */}
      <div className="flex flex-wrap gap-2">
        {([
          { key: 'all' as const, label: 'All' },
          ...TRAILER_SYSTEM_ORDER.map(s => ({ key: s, label: TRAILER_SYSTEM_LABEL[s] })),
        ]).map(f => (
          <button
            key={f.key}
            type="button"
            onClick={() => setSystem(f.key)}
            className="px-4 py-2 rounded-lg text-xs font-semibold transition-colors"
            style={system === f.key
              ? { background: HD_ORANGE, color: 'var(--hd-text)' }
              : { background: 'var(--hd-card)', color: 'var(--hd-text-muted)', border: '1px solid var(--hd-border)' }
            }
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Result count / clear */}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
          {matches.length === 0
            ? 'No matching entries'
            : `${relaxed ? 'No exact match — closest: ' : ''}${matches.length} ${
                matches.length === 1 ? 'entry' : 'entries'
              }${matches.length > RESULT_LIMIT ? ` — showing the first ${RESULT_LIMIT}` : ''}`}
        </p>
        {(needle.length > 0 || system !== 'all') && (
          <button
            type="button"
            onClick={() => { setSearchText(''); setSystem('all') }}
            className="text-xs font-semibold flex-shrink-0"
            style={{ color: 'var(--hd-accent-text)' }}
          >
            Clear search
          </button>
        )}
      </div>

      {matches.length === 0 && (
        <p className="text-sm text-center py-8" style={{ color: 'var(--hd-text-faint)' }}>
          No entries match. Try a single word (&ldquo;chamber&rdquo; rather than &ldquo;type 30 brake chamber&rdquo;)
          or pick a system above.
        </p>
      )}

      {/* Grouped results */}
      {groups.map(group => (
        <div key={group.name} className="space-y-3">
          <p className="text-xs uppercase tracking-widest" style={{ color: textTone(trailerSystemColor(group.name)) }}>
            {group.name}
          </p>

          {group.list.map(row => {
            const spec  = formatSpec(row)
            const color = trailerSystemColor(row.system)

            return (
              <div key={row.id} className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>

                {/* Header — component, the spec value with its units, system badge */}
                <div className="px-4 pt-3 pb-3" style={{ background: 'var(--hd-inner)' }}>
                  <div className="flex items-start gap-2 justify-between">
                    <div className="flex-1 min-w-0">
                      <p className="font-semibold text-sm text-white leading-snug">
                        {row.component}
                      </p>
                      {spec && (
                        <p
                          className="font-bold text-2xl leading-tight mt-1"
                          style={{ color: 'var(--hd-accent-text)', fontFamily: 'monospace', wordBreak: 'break-word' }}
                        >
                          {spec}
                        </p>
                      )}
                    </div>
                    <span
                      className="text-xs font-bold px-2 py-0.5 rounded flex-shrink-0 mt-0.5"
                      style={{ background: `${tint(color, 13)}`, color }}
                    >
                      {TRAILER_SYSTEM_LABEL[row.system] ?? row.system}
                    </span>
                  </div>
                  {row.manufacturer && row.manufacturer !== 'Trailer' && (
                    <div className="flex flex-wrap items-center gap-2 mt-2">
                      <span
                        className="text-xs px-2 py-0.5 rounded"
                        style={{ background: 'var(--hd-sunken)', color: 'var(--hd-text-muted)' }}
                      >
                        {row.manufacturer}
                      </span>
                    </div>
                  )}
                </div>

                {/* Description */}
                <div className="px-4 py-3" style={{ background: 'var(--hd-card)', borderTop: '1px solid var(--hd-border)' }}>
                  <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                    {row.description}
                  </p>
                </div>

                {/* Notes — procedure detail, cautions, diagnosis steps */}
                {row.notes && (
                  <div className="px-4 py-3" style={{ background: 'var(--hd-sunken)', borderTop: '1px solid var(--hd-border)' }}>
                    <p className="text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>
                      Notes
                    </p>
                    <p className="text-sm leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                      {row.notes}
                    </p>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ))}

      {matches.length > RESULT_LIMIT && (
        <p className="text-xs text-center py-2" style={{ color: 'var(--hd-text-faint)' }}>
          {matches.length - RESULT_LIMIT} more entries — narrow the search or pick a system.
        </p>
      )}

      {/* Disclaimer */}
      <div className="rounded-lg p-3" style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}>
        <p className="text-xs leading-relaxed text-center" style={{ color: 'var(--hd-text-faint)' }}>
          Trailer specifications provided for field reference only. Always verify against the axle,
          brake, and ABS manufacturer service literature for the specific trailer, and follow FMCSA
          brake adjustment limits. National Wrench Index is not responsible for out-of-adjustment
          or out-of-service findings.
        </p>
      </div>

    </div>
  )
}

// ─── Trailer ABS Diagnostic Panel ─────────────────────────────────────────────
//
// AI blink-code diagnosis for trailer ABS, POSTed to /api/hd/trailer-abs-diagnostic.
// The Trailer Systems tab next door is a static reference library that works with no
// model call; this one is a live generation, so every state it can land in — slow,
// failed, ambiguous, or with nothing to suggest — is handled on its own terms. When
// the call fails the tech is handed to the static ABS rows in Trailer Systems, which
// are real content that needs no model to read.

type ABSManufacturer = 'wabco' | 'bendix' | 'haldex'

interface ABSBrand {
  key:      ABSManufacturer
  /** Typographic wordmark. No brand logo art is shipped or invented here. */
  wordmark: string
  /** What a quote, work order, or invoice should call the unit. */
  label:    string
  systems:  string
}

const ABS_BRANDS: ABSBrand[] = [
  { key: 'wabco',  wordmark: 'WABCO',  label: 'Meritor WABCO', systems: 'Easy-Stop / TCS trailer ABS' },
  { key: 'bendix', wordmark: 'BENDIX', label: 'Bendix',        systems: 'EC-30 / EC-60 trailer ABS'   },
  { key: 'haldex', wordmark: 'HALDEX', label: 'Haldex',        systems: 'TABS-6 / PLC trailer ABS'    },
]

function absBrand(key: ABSManufacturer): ABSBrand {
  return ABS_BRANDS.find(b => b.key === key) ?? ABS_BRANDS[0]
}

interface ABSSpec { measure: string; where: string; passFail: string }
interface ABSPart { name: string; partNumber: string; note: string }
interface ABSLabor { low: number | null; high: number | null; description: string }

/** The route's payload, normalised into exactly what this panel renders. */
interface ABSResult {
  faultDescription:      string
  steps:                 string[]
  specs:                 ABSSpec[]
  tools:                 string[]
  clarificationNeeded:   boolean
  clarificationQuestion: string
  parts:                 ABSPart[]
  labor:                 ABSLabor | null
}

function absText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function absField(row: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const t = absText(row[k])
    if (t) return t
  }
  return ''
}

function absNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

// The generated arrays arrive as plain strings or as small objects depending on the
// field and on what the model produced. Both are read, so a shape the panel did not
// expect degrades into readable text rather than a section that renders empty.
function absStrings(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.map(item => {
    if (typeof item === 'string' || typeof item === 'number') return absText(item)
    if (item && typeof item === 'object') {
      const row  = item as Record<string, unknown>
      const head = absField(row, ['step', 'action', 'text', 'description', 'name', 'tool', 'title'])
      const tail = absField(row, ['detail', 'details', 'note', 'notes', 'why'])
      return [head, tail].filter(Boolean).join(' — ')
    }
    return ''
  }).filter(Boolean)
}

// specs_to_check ships as plain strings ("Sensor air gap: 0.010-0.030 in"). Splitting
// on a colon, or on a spaced em dash, recovers the measurement/value split the table
// wants. Numeric ranges use unspaced dashes, so a range is never mistaken for a split.
function splitSpecString(t: string): ABSSpec {
  const m = t.match(/^([^:]{2,60}):\s*(.+)$/) ?? t.match(/^(.{2,60}?)\s+—\s+(.+)$/)
  return m
    ? { measure: m[1].trim(), where: '', passFail: m[2].trim() }
    : { measure: t, where: '', passFail: '' }
}

function absSpecs(v: unknown): ABSSpec[] {
  if (!Array.isArray(v)) return []
  const out: ABSSpec[] = []
  for (const item of v) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) out.push(splitSpecString(t))
      continue
    }
    if (!item || typeof item !== 'object') continue
    const row      = item as Record<string, unknown>
    const measure  = absField(row, ['measure', 'measurement', 'spec', 'what', 'check', 'component', 'name'])
    const where    = absField(row, ['where', 'location', 'point', 'test_point', 'at'])
    const passFail = absField(row, ['pass_fail', 'passFail', 'expected', 'spec_value', 'value', 'range', 'result'])
    if (measure || where || passFail) out.push({ measure, where, passFail })
  }
  return out
}

function absParts(v: unknown): ABSPart[] {
  if (!Array.isArray(v)) return []
  const out: ABSPart[] = []
  for (const item of v) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) out.push({ name: t, partNumber: '', note: '' })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const row        = item as Record<string, unknown>
    const name       = absField(row, ['part_function', 'name', 'description', 'part', 'component', 'title'])
    const partNumber = absField(row, ['oem_part_number', 'part_number', 'partNumber', 'oem', 'sku'])
    // part_category arrives as a slug — 'wheel_speed_sensor' reads badly on a card.
    const category   = absField(row, ['part_category']).replace(/_/g, ' ')
    const note = [
      absField(row, ['manufacturer']),
      category,
      absField(row, ['note', 'notes', 'reason', 'detail']),
    ].filter(Boolean).join(' · ')
    if (name || partNumber) out.push({ name, partNumber, note })
  }
  return out
}

function absLabor(v: unknown): ABSLabor | null {
  if (!v || typeof v !== 'object') return null
  const row         = v as Record<string, unknown>
  const low         = absNumber(row.low_hours)
  const high        = absNumber(row.high_hours)
  const description = absField(row, ['description', 'note', 'notes', 'basis'])
  if (low === null && high === null && !description) return null
  return { low, high, description }
}

function normalizeABSResult(raw: Record<string, unknown>): ABSResult {
  return {
    faultDescription:      absField(raw, ['fault_description', 'description', 'summary']),
    steps:                 absStrings(raw.diagnostic_steps),
    specs:                 absSpecs(raw.specs_to_check),
    tools:                 absStrings(raw.tools_needed),
    clarificationNeeded:   raw.clarification_needed === true,
    clarificationQuestion: absField(raw, ['clarification_question']),
    parts:                 absParts(raw.parts_suggestions),
    labor:                 absLabor(raw.labor_estimate),
  }
}

/** One diagnosis the tech ran this session. Held by the page, not by this panel. */
interface ABSHistoryEntry {
  id:           string
  manufacturer: ABSManufacturer
  ecu:          string
  blink:        string
  symptoms:     string
  /** The clarifying question that was answered, when the loop was used. */
  question:     string
  answer:       string
  result:       ABSResult
  at:           number
}

const ABS_HISTORY_LIMIT = 5

/** The half of the workflow prefill this panel owns; the page adds the shared fields. */
interface ABSPrefill {
  complaint:         string
  diagnosis:         string
  notes:             string
  unit_manufacturer: string
  unit_model:        string
  lineItems: Array<{
    id: string
    type: 'labor'
    description: string
    book_hours: number; book_hours_max: number
    mobile_hours: number; mobile_hours_max: number
    requires_refrigeration: boolean
    recharge_added: boolean
    part_number: string; quantity: number; unit_cost: number
    amount: number; amount_max: number
  }>
}

function absHours(n: number): string {
  return Number.isInteger(n) ? `${n}` : n.toFixed(1)
}

function absMoney(n: number): string {
  return money(n)
}

function absAgo(ts: number): string {
  const mins = Math.floor((Date.now() - ts) / 60000)
  if (mins < 1)  return 'just now'
  if (mins < 60) return `${mins}m ago`
  return `${Math.floor(mins / 60)}h ago`
}

interface TrailerABSPanelProps {
  /** NULL until Settings answers, or when no HD labor rate is set. */
  laborRate:              number | null
  history:                ABSHistoryEntry[]
  onHistory:              (next: ABSHistoryEntry[]) => void
  onPush:                 (payload: ABSPrefill, dest: WorkflowDest) => void
  onOpenTrailerReference: (query: string) => void
}

function TrailerABSPanel({
  laborRate, history, onHistory, onPush, onOpenTrailerReference,
}: TrailerABSPanelProps) {

  // Coming back to the tab reopens the most recent diagnosis rather than a blank
  // form — the panel unmounts on every tab change, the history does not.
  const seed = history[0] ?? null

  const [manufacturer, setManufacturer] = useState<ABSManufacturer | null>(seed?.manufacturer ?? null)
  const [ecu,          setEcu]          = useState(seed?.ecu      ?? '')
  const [blink,        setBlink]        = useState(seed?.blink    ?? '')
  const [symptoms,     setSymptoms]     = useState(seed?.symptoms ?? '')

  const [activeId, setActiveId] = useState<string | null>(seed?.id     ?? null)
  const [result,   setResult]   = useState<ABSResult | null>(seed?.result ?? null)

  const [answer,   setAnswer]   = useState('')
  const [loading,  setLoading]  = useState(false)
  const [refining, setRefining] = useState(false)
  const [elapsed,  setElapsed]  = useState(0)
  const [error,    setError]    = useState<string | null>(null)
  const startRef = useRef(0)

  // A visible second counter, not just a spinner. The generation runs for tens of
  // seconds and a bare spinner at 40s reads as a hung screen.
  useEffect(() => {
    if (!loading) return
    setElapsed(0)
    const t = setInterval(() => {
      setElapsed(Math.round((Date.now() - startRef.current) / 1000))
    }, 1000)
    return () => clearInterval(t)
  }, [loading])

  const brand = manufacturer ? absBrand(manufacturer) : null
  const code  = blink.trim()
  const ready = manufacturer !== null && code.length > 0

  const loadingMessage =
    refining      ? 'Refining with your answer...'                        :
    elapsed < 5   ? 'Reading the blink code...'                           :
    elapsed < 12  ? `Checking ${brand ? brand.wordmark : 'ECU'} fault tables...` :
    elapsed < 22  ? 'Building the diagnostic procedure...'                :
                    'Still working — a full ABS procedure takes a moment...'

  async function runDiagnostic(clarificationAnswer: string) {
    if (!manufacturer || !code) return
    const isRefine = clarificationAnswer.length > 0
    const asked    = isRefine ? (result?.clarificationQuestion ?? '') : ''

    startRef.current = Date.now()
    setLoading(true)
    setRefining(isRefine)
    setError(null)
    if (!isRefine) setResult(null)

    try {
      const res = await fetch('/api/hd/trailer-abs-diagnostic', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          manufacturer,
          ecu_generation: ecu.trim(),
          blink_code:     code,
          ...(symptoms.trim()   ? { symptoms:             symptoms.trim()     } : {}),
          ...(clarificationAnswer ? { clarification_answer: clarificationAnswer } : {}),
        }),
      })
      const json = await res.json().catch(() => ({})) as Record<string, unknown>
      if (!res.ok) throw new Error(absText(json.error) || `ABS diagnostic failed (${res.status})`)

      const next = normalizeABSResult(json)
      setResult(next)

      // A refinement replaces the entry it came from and moves it to the front; a
      // fresh diagnosis pushes a new one. Either way the list is capped at five.
      const id: string = isRefine && activeId ? activeId : crypto.randomUUID()
      const entry: ABSHistoryEntry = {
        id,
        manufacturer,
        ecu:      ecu.trim(),
        blink:    code,
        symptoms: symptoms.trim(),
        question: asked,
        answer:   clarificationAnswer,
        result:   next,
        at:       Date.now(),
      }
      setActiveId(id)
      onHistory([entry, ...history.filter(h => h.id !== id)].slice(0, ABS_HISTORY_LIMIT))
      setAnswer('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The ABS diagnostic could not be reached.')
    } finally {
      setLoading(false)
      setRefining(false)
    }
  }

  function restore(entry: ABSHistoryEntry) {
    setManufacturer(entry.manufacturer)
    setEcu(entry.ecu)
    setBlink(entry.blink)
    setSymptoms(entry.symptoms)
    setResult(entry.result)
    setActiveId(entry.id)
    setAnswer('')
    setError(null)
  }

  // Built for the shared hd_guided_diagnostic_prefill hand-off. The destination forms
  // only accept labor line items, so matched parts ride along in the notes field where
  // they stay visible to whoever prices the job.
  function buildPrefill(): ABSPrefill | null {
    if (!result || !brand) return null

    const low  = result.labor?.low ?? 1.0
    const high = Math.max(low, result.labor?.high ?? 1.5)
    // The range bills its MIDPOINT in tenths, as every labor range does (it billed the
    // low end). The table's own range stays in the notes' "Labor basis".
    const billed = tenthsMidpoint(low, high)
    const fault = result.faultDescription
    const partLines = result.parts.map(p => [p.partNumber, p.name].filter(Boolean).join(' ')).filter(Boolean)

    return {
      complaint: `Trailer ABS — ${brand.label}${ecu.trim() ? ` ${ecu.trim()}` : ''} blink code ${code}`,
      diagnosis: fault,
      notes: [
        `Blink code ${code}`,
        ecu.trim()               ? `ECU: ${ecu.trim()}`                        : null,
        symptoms.trim()          ? `Symptom: ${symptoms.trim()}`               : null,
        result.labor?.description ? `Labor basis: ${result.labor.description}` : null,
        partLines.length         ? `Suggested parts: ${partLines.join('; ')}`  : null,
      ].filter(Boolean).join(' | '),
      unit_manufacturer: brand.label,
      unit_model:        ecu.trim(),
      lineItems: [{
        id:                     crypto.randomUUID(),
        type:                   'labor' as const,
        description:            `Trailer ABS Diagnosis & Repair — ${brand.label} blink code ${code}${fault ? ` (${fault.slice(0, 70)})` : ''}`,
        book_hours:             billed, book_hours_max:   billed,
        mobile_hours:           billed, mobile_hours_max: billed,
        requires_refrigeration: false,
        recharge_added:         false,
        part_number: '', quantity: 1, unit_cost: 0,
        // The destination form re-prices these from the hours at its own rate.
        amount:     parseFloat((billed * (laborRate ?? 0)).toFixed(2)),
        amount_max: parseFloat((billed * (laborRate ?? 0)).toFixed(2)),
      }],
    }
  }

  const showClarify = result !== null && result.clarificationNeeded && result.clarificationQuestion.length > 0

  // A clarification-first response carries safe steps but no diagnosis — the route
  // blanks fault_description when it is asking rather than answering. Parts, labor and
  // the workflow hand-off only mean something once there is a fault to bill against.
  const hasDiagnosis = result !== null
    && (result.faultDescription.length > 0 || (!result.clarificationNeeded && result.steps.length > 0))

  // Which spec columns the payload actually populates.
  const specHasWhere = result?.specs.some(s => s.where !== '')    ?? false
  const specHasValue = result?.specs.some(s => s.passFail !== '') ?? false

  return (
    <div className="space-y-4">

      <div>
        <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>
          Trailer ABS Diagnostic
        </p>
        <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
          Blink-code diagnosis for WABCO, Bendix and Haldex trailer ABS — fault meaning,
          test procedure, specs and labor.
        </p>
      </div>

      {/* ── Session history ── */}
      {history.length > 0 && (
        <div>
          <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>
            This session
          </p>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {history.map(h => {
              const on = h.id === activeId
              return (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => restore(h)}
                  className="px-3 py-2 rounded-lg text-left flex-shrink-0"
                  style={on
                    ? { background: 'var(--hd-inner)', border: `1px solid ${HD_ORANGE}` }
                    : { background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
                >
                  <span
                    className="block text-sm font-bold leading-tight"
                    style={{ color: textTone(on ? 'var(--hd-accent-text)' : '#fff'), fontFamily: 'monospace' }}
                  >
                    {h.blink}
                  </span>
                  <span className="block text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>
                    {absBrand(h.manufacturer).wordmark} · {absAgo(h.at)}
                  </span>
                </button>
              )
            })}
          </div>
          <p className="text-xs mt-1" style={{ color: 'var(--hd-text-faint)' }}>
            Last {ABS_HISTORY_LIMIT} diagnoses, held in memory for this session only — a reload clears them.
          </p>
        </div>
      )}

      {/* ── 1. Manufacturer ── */}
      <div>
        <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>
          ABS Manufacturer
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {ABS_BRANDS.map(b => {
            const on = manufacturer === b.key
            return (
              <button
                key={b.key}
                type="button"
                onClick={() => setManufacturer(b.key)}
                className="rounded-xl px-4 py-5 text-center transition-colors"
                style={on
                  ? { background: 'var(--hd-inner)', border: `1px solid ${HD_ORANGE}`, minHeight: 104 }
                  : { background: 'var(--hd-card)', border: '1px solid var(--hd-border)',      minHeight: 104 }}
              >
                <span
                  className="block font-condensed font-bold text-2xl"
                  style={{ color: textTone(on ? HD_ORANGE : 'rgba(var(--hd-ink-rgb), 0.75)'), letterSpacing: '0.18em' }}
                >
                  {b.wordmark}
                </span>
                <span className="block text-xs mt-2" style={{ color: 'var(--hd-text-faint)' }}>
                  {b.label}
                </span>
                <span className="block text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>
                  {b.systems}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* ── 2-5. Everything downstream of a manufacturer ── */}
      {manufacturer !== null && (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
          <div className="px-4 py-3" style={{ background: 'var(--hd-inner)' }}>
            <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
              Fault Detail
            </p>
          </div>

          <div className="px-4 py-4 space-y-4" style={{ background: 'var(--hd-card)' }}>

            {/* ECU generation */}
            <div>
              <label
                htmlFor="abs-ecu"
                className="block text-xs uppercase tracking-widest mb-1.5"
                style={{ color: 'var(--hd-text-faint)' }}
              >
                ECU Generation <span style={{ color: 'var(--hd-text-faint)' }}>· optional</span>
              </label>
              <input
                id="abs-ecu"
                type="text"
                value={ecu}
                onChange={e => setEcu(e.target.value)}
                placeholder="Check the label on the ECU housing — e.g. EC-60, Gen 4, TABS-6 Advanced"
                autoComplete="off"
                className="w-full px-4 py-3 rounded-xl text-sm text-white placeholder-white/20"
                style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}
              />
            </div>

            {/* Blink code */}
            <div>
              <label
                htmlFor="abs-blink"
                className="block text-xs uppercase tracking-widest mb-1.5"
                style={{ color: 'var(--hd-text-faint)' }}
              >
                Blink Code
              </label>
              <input
                id="abs-blink"
                type="text"
                value={blink}
                onChange={e => setBlink(e.target.value)}
                placeholder="2-1"
                autoComplete="off"
                inputMode="text"
                className="w-full px-4 py-3 rounded-xl text-xl font-bold text-white placeholder-white/20"
                style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)', fontFamily: 'monospace' }}
              />
              <p className="text-xs mt-1.5 leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
                Count the flashes: primary flashes — pause — secondary flashes. Enter as 2-1
              </p>
            </div>

            {/* Symptoms */}
            <div>
              <label
                htmlFor="abs-symptoms"
                className="block text-xs uppercase tracking-widest mb-1.5"
                style={{ color: 'var(--hd-text-faint)' }}
              >
                Symptoms <span style={{ color: 'var(--hd-text-faint)' }}>· optional</span>
              </label>
              <textarea
                id="abs-symptoms"
                value={symptoms}
                onChange={e => setSymptoms(e.target.value)}
                rows={3}
                placeholder="Describe what the trailer is doing — dragging brakes, ABS light on, pulling to one side"
                className="w-full px-4 py-3 rounded-xl text-sm text-white placeholder-white/20 resize-none"
                style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}
              />
            </div>

            {/* Diagnose */}
            <div>
              <button
                type="button"
                onClick={() => runDiagnostic('')}
                disabled={!ready || loading}
                className="w-full rounded-xl font-condensed font-bold text-lg tracking-wide transition-colors"
                style={ready && !loading
                  ? { background: HD_ORANGE, color: 'var(--hd-text)', minHeight: 56 }
                  : { background: 'var(--hd-inner)', color: 'var(--hd-text-faint)', border: '1px solid var(--hd-border)', minHeight: 56 }}
              >
                {loading ? 'DIAGNOSING...' : 'DIAGNOSE'}
              </button>
              {!ready && (
                <p className="text-xs mt-1.5 text-center" style={{ color: 'var(--hd-text-faint)' }}>
                  Pick a manufacturer and enter a blink code to run the diagnostic.
                </p>
              )}
            </div>

          </div>
        </div>
      )}

      {/* ── 8. Loading skeleton ── */}
      {loading && (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
          <div className="px-4 py-3 flex items-center gap-3" style={{ background: 'var(--hd-inner)' }}>
            <svg className="w-4 h-4 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke={HD_ORANGE} strokeWidth="4" />
              <path className="opacity-75" fill={HD_ORANGE} d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            <p className="text-sm font-semibold text-white flex-1">{loadingMessage}</p>
            <span
              className="text-xs flex-shrink-0"
              style={{ color: 'var(--hd-text-faint)', fontFamily: 'monospace' }}
            >
              {elapsed}s
            </span>
          </div>
          <div className="px-4 py-4 space-y-3" style={{ background: 'var(--hd-card)' }}>
            {['70%', '100%', '92%', '55%', '84%', '40%'].map((w, i) => (
              <div
                key={i}
                className="rounded animate-pulse"
                style={{ background: 'var(--hd-inner)', height: i === 0 ? 18 : 12, width: w }}
              />
            ))}
            <p className="text-xs pt-1 leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
              The procedure is written for this specific fault, which takes longer than a table
              lookup. Leave this open — the results land here.
            </p>
          </div>
        </div>
      )}

      {/* ── 9. Error, with the static reference as the way forward ── */}
      {error !== null && !loading && (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid #7f1d1d' }}>
          <div className="px-4 py-3" style={{ background: 'color-mix(in srgb, var(--hd-negative) 14%, var(--hd-card))' }}>
            <p className="text-sm font-semibold text-red-400">ABS diagnostic unavailable</p>
            <p className="text-xs mt-1" style={{ color: 'var(--hd-text-muted)' }}>{error}</p>
          </div>
          <div className="px-4 py-4 space-y-3" style={{ background: 'var(--hd-card)' }}>
            <p className="text-sm leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
              The Trailer Systems tab holds the ABS reference entries — code meanings, sensor
              and modulator specs, wiring and torque values. That library is stored data, so it
              works whether or not this diagnostic does.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onOpenTrailerReference('ABS')}
                className="py-3 rounded-lg text-sm font-semibold"
                style={{ background: HD_BLUE, color: 'var(--hd-text)', minHeight: 48 }}
              >
                Open ABS reference
              </button>
              <button
                type="button"
                onClick={() => runDiagnostic('')}
                disabled={!ready}
                className="py-3 rounded-lg text-sm font-semibold"
                style={{ background: 'var(--hd-inner)', color: 'rgba(var(--hd-ink-rgb), 0.75)', border: '1px solid var(--hd-border)', minHeight: 48 }}
              >
                Try again
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Results ── */}
      {result !== null && !loading && (
        <div className="space-y-4">

          {/* 7. Clarification — the safety path. Sits above everything and does not
              look like the rest of the result, because answering it changes the answer. */}
          {showClarify && (
            <div className="rounded-xl overflow-hidden" style={{ border: '2px solid #F59E0B' }}>
              <div className="px-4 py-3 flex items-center gap-2" style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))' }}>
                <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke="#F59E0B" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <p className="text-sm font-bold" style={{ color: 'var(--hd-warn)' }}>
                  One thing needs confirming first
                </p>
              </div>
              <div className="px-4 py-4 space-y-3" style={{ background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))' }}>
                <p className="text-base font-semibold leading-snug text-white">
                  {result.clarificationQuestion}
                </p>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                  The same blink code means different things depending on this. Everything below
                  is preliminary until it is answered — answer it and the procedure is rewritten
                  for your case.
                </p>
                <input
                  type="text"
                  value={answer}
                  onChange={e => setAnswer(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && answer.trim()) runDiagnostic(answer.trim()) }}
                  placeholder="Your answer"
                  autoComplete="off"
                  className="w-full px-4 py-3 rounded-xl text-sm text-white placeholder-white/20"
                  style={{ background: 'var(--hd-sunken)', border: '1px solid #78500c' }}
                />
                <button
                  type="button"
                  onClick={() => runDiagnostic(answer.trim())}
                  disabled={answer.trim().length === 0}
                  className="w-full py-3 rounded-lg text-sm font-bold"
                  style={answer.trim().length > 0
                    ? { background: '#F59E0B', color: '#1a1204', minHeight: 48 }
                    : { background: 'color-mix(in srgb, var(--hd-warn) 14%, var(--hd-card))', color: 'var(--hd-text-faint)', border: '1px solid #78500c', minHeight: 48 }}
                >
                  Answer &amp; refine diagnosis
                </button>
              </div>
            </div>
          )}

          {/* 6a. Fault description */}
          {result.faultDescription && (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <div className="px-4 py-3 flex items-center gap-2" style={{ background: 'var(--hd-inner)' }}>
                <span
                  className="text-lg font-bold"
                  style={{ color: 'var(--hd-accent-text)', fontFamily: 'monospace' }}
                >
                  {code}
                </span>
                <span className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                  {brand?.wordmark}{ecu.trim() ? ` · ${ecu.trim()}` : ''}
                </span>
                {showClarify && (
                  <span
                    className="ml-auto text-xs font-bold px-2 py-0.5 rounded flex-shrink-0"
                    style={{ background: 'rgba(245,158,11,0.15)', color: 'var(--hd-warn)' }}
                  >
                    Preliminary
                  </span>
                )}
              </div>
              <div className="px-4 py-4" style={{ background: 'var(--hd-card)' }}>
                <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.8)' }}>
                  {result.faultDescription}
                </p>
              </div>
            </div>
          )}

          {/* 6b. Numbered diagnostic steps */}
          {result.steps.length > 0 && (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <div className="px-4 py-3" style={{ background: 'var(--hd-inner)' }}>
                <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
                  Diagnostic Steps
                </p>
              </div>
              <ol className="px-4 py-4 space-y-3" style={{ background: 'var(--hd-card)' }}>
                {result.steps.map((step, i) => (
                  <li key={i} className="flex gap-3">
                    <span
                      className="flex-shrink-0 flex items-center justify-center rounded-full text-xs font-bold"
                      style={{ background: HD_ORANGE, color: 'var(--hd-text)', width: 24, height: 24 }}
                    >
                      {i + 1}
                    </span>
                    <span className="text-sm leading-relaxed pt-0.5" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                      {step}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {/* 6c. Specs table */}
          {result.specs.length > 0 && (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <div className="px-4 py-3" style={{ background: 'var(--hd-inner)' }}>
                <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
                  Specs To Check
                </p>
              </div>
              {/* Columns follow the data. A spec line that never carries a location
                  would otherwise render a Where column of nothing but dashes, and a
                  set with no values at all is a list, not a table. */}
              {specHasValue ? (
                <div className="overflow-x-auto" style={{ background: 'var(--hd-card)' }}>
                  <table className="w-full text-sm" style={{ minWidth: specHasWhere ? 480 : 360, borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ background: 'var(--hd-sunken)' }}>
                        {['Measure', ...(specHasWhere ? ['Where'] : []), 'Pass / Fail'].map(h => (
                          <th
                            key={h}
                            className="text-left px-4 py-2 text-xs uppercase tracking-widest font-semibold"
                            style={{ color: 'var(--hd-text-faint)', borderBottom: '1px solid var(--hd-border)' }}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.specs.map((s, i) => (
                        <tr key={i} style={{ borderBottom: '1px solid var(--hd-border)' }}>
                          <td className="px-4 py-3 align-top text-white">{s.measure || '—'}</td>
                          {specHasWhere && (
                            <td className="px-4 py-3 align-top" style={{ color: 'var(--hd-text-muted)' }}>
                              {s.where || '—'}
                            </td>
                          )}
                          <td
                            className="px-4 py-3 align-top font-semibold"
                            style={{ color: 'var(--hd-accent-text)', fontFamily: 'monospace' }}
                          >
                            {s.passFail || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <ul className="px-4 py-4 space-y-2" style={{ background: 'var(--hd-card)' }}>
                  {result.specs.map((s, i) => (
                    <li key={i} className="flex gap-2.5 items-start">
                      <span
                        className="flex-shrink-0 rounded-full"
                        style={{ background: HD_ORANGE, width: 6, height: 6, marginTop: 7 }}
                      />
                      <span className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.75)' }}>
                        {s.measure}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 6d. Tools */}
          {result.tools.length > 0 && (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
              <div className="px-4 py-3" style={{ background: 'var(--hd-inner)' }}>
                <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
                  Tools Needed
                </p>
              </div>
              <div className="px-4 py-4" style={{ background: 'var(--hd-card)' }}>
                <ul className="space-y-2">
                  {result.tools.map((t, i) => (
                    <li key={i} className="flex gap-2.5 items-start">
                      <span
                        className="flex-shrink-0 rounded-full"
                        style={{ background: HD_BLUE, width: 6, height: 6, marginTop: 7 }}
                      />
                      <span className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.7)' }}>
                        {t}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {/* 11. Parts. The ABS parts catalogue is not loaded yet, so no match is the
              ordinary case — this is a plain note, deliberately not a warning. */}
          {hasDiagnosis && (
          <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
            <div className="px-4 py-3" style={{ background: 'var(--hd-inner)' }}>
              <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
                Parts
              </p>
            </div>
            <div className="px-4 py-4" style={{ background: 'var(--hd-card)' }}>
              {result.parts.length === 0 ? (
                <p className="text-sm leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                  No stocked parts match this fault. Order ABS components against the part number
                  on the ECU housing label or the component itself.
                </p>
              ) : (
                <ul className="space-y-3">
                  {result.parts.map((p, i) => (
                    <li key={i}>
                      <div className="flex items-baseline gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-white">{p.name || p.partNumber}</span>
                        {p.partNumber && p.name && (
                          <span className="text-xs" style={{ color: 'var(--hd-accent-text)', fontFamily: 'monospace' }}>
                            {p.partNumber}
                          </span>
                        )}
                      </div>
                      {p.note && (
                        <p className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
                          {p.note}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          )}

          {/* 12. Labor estimate */}
          {hasDiagnosis && (
          <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--hd-border)' }}>
            <div className="px-4 py-3" style={{ background: 'var(--hd-inner)' }}>
              <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
                Labor Estimate
              </p>
            </div>
            <div className="px-4 py-4" style={{ background: 'var(--hd-card)' }}>
              {result.labor === null || (result.labor.low === null && result.labor.high === null) ? (
                <p className="text-sm leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                  {result.labor?.description
                    || 'No labor estimate for this fault — price it from your own book time.'}
                </p>
              ) : (
                <>
                  <p className="font-bold text-3xl leading-tight" style={{ color: 'var(--hd-accent-text)' }}>
                    {result.labor.low !== null && result.labor.high !== null && result.labor.low !== result.labor.high
                      ? `${absHours(result.labor.low)}–${absHours(result.labor.high)} hrs`
                      : `${absHours((result.labor.low ?? result.labor.high) as number)} hrs`}
                  </p>
                  <p className="text-sm mt-1" style={{ color: 'var(--hd-text-muted)' }}>
                    {laborRate == null ? 'Set your HD labor rate in Settings to price this.' : <>
                    {absMoney((result.labor.low ?? result.labor.high ?? 0) * laborRate)}
                    {result.labor.high !== null && result.labor.low !== null && result.labor.high !== result.labor.low
                      ? ` – ${absMoney(result.labor.high * laborRate)}`
                      : ''}
                    {' '}at your {absMoney(laborRate)}/hr HD rate
                    </>}
                  </p>
                  {result.labor.description && (
                    <p className="text-sm mt-2 leading-relaxed" style={{ color: 'var(--hd-text-muted)' }}>
                      {result.labor.description}
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
          )}

          {/* 13. Hand-off — the same hd_guided_diagnostic_prefill path the reefer and
              truck tabs use, so a quote, work order and invoice all stay available. */}
          {hasDiagnosis && (
          <div className="space-y-2">
            <WorkflowActions
              onPush={dest => {
                const payload = buildPrefill()
                if (payload) onPush(payload, dest)
              }}
            />
            <p className="text-xs text-center leading-relaxed" style={{ color: 'var(--hd-text-faint)' }}>
              Pre-filled with the fault, the estimated hours at your {laborRate != null ? `${absMoney(laborRate)}/hr` : 'Settings'} HD rate,
              and any matched parts.
            </p>
          </div>
          )}

          {/* Disclaimer */}
          <div className="rounded-lg p-3" style={{ background: 'var(--hd-sunken)', border: '1px solid var(--hd-border)' }}>
            <p className="text-xs leading-relaxed text-center" style={{ color: 'var(--hd-text-faint)' }}>
              AI-assisted diagnosis for field reference only. Confirm the blink code and every
              specification against the ABS manufacturer service literature for the specific ECU
              before replacing components, and follow FMCSA brake requirements. National Wrench
              Index is not responsible for out-of-service findings or misdiagnosis.
            </p>
          </div>

        </div>
      )}

    </div>
  )
}
