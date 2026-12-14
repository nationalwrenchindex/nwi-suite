// PASTE TO IMPORT (Brief F, C4): customers (fleet accounts) and units, pasted straight
// from a spreadsheet or a text list. Paste, parse, review, save - no mapping screen.
//
// HOW COLUMNS ARE FOUND, with no mapping UI:
//   1. A HEADING ROW. If the first row's cells name two or more known fields (or the
//      key field: the customer name, the unit number), those headings place the columns.
//      A heading is matched case-insensitively against the aliases below, exactly - no
//      fuzzy guess, no AI. Headings that name nothing are listed, never silently used.
//   2. NO HEADING ROW: the documented default order (DEFAULT_ORDER), shown on screen.
//
// Cells split on TABS when the paste has any (a spreadsheet copy), else on commas with
// CSV quoting. Nothing is changed in a cell except trimming. Rows with a problem are
// shown with the reason and are not saved.
//
// Pure: no React, no database.

export type PasteKind = 'customers' | 'units'

export interface PasteField {
  key: string
  label: string
  aliases: readonly string[]
  /** The row is refused without it (customers: the name). */
  required?: boolean
}

export const PASTE_FIELDS: Record<PasteKind, readonly PasteField[]> = {
  customers: [
    { key: 'fleet_name',    label: 'Customer / fleet name', required: true, aliases: ['customer', 'customer name', 'fleet', 'fleet name', 'company', 'company name', 'account', 'account name', 'name'] },
    { key: 'contact_name',  label: 'Contact',      aliases: ['contact', 'contact name', 'attn', 'attention'] },
    { key: 'contact_phone', label: 'Phone',        aliases: ['phone', 'phone number', 'contact phone', 'cell', 'mobile', 'tel', 'telephone'] },
    { key: 'contact_email', label: 'Email',        aliases: ['email', 'e-mail', 'email address', 'contact email'] },
    { key: 'address',       label: 'Address',      aliases: ['address', 'street', 'street address', 'location', 'billing address'] },
    { key: 'notes',         label: 'Notes',        aliases: ['notes', 'note', 'comments'] },
  ],
  units: [
    { key: 'unit_number',   label: 'Unit #',       aliases: ['unit', 'unit #', 'unit number', 'unit no', 'unit no.', 'truck #', 'trailer #', 'truck', 'trailer', 'asset', 'asset #'] },
    { key: 'manufacturer',  label: 'Make',         aliases: ['make', 'manufacturer', 'brand', 'mfr'] },
    { key: 'model',         label: 'Model',        aliases: ['model'] },
    { key: 'year',          label: 'Year',         aliases: ['year', 'yr', 'model year'] },
    { key: 'serial_number', label: 'Serial / VIN', aliases: ['vin', 'serial', 'serial number', 'serial #', 'serial no', 'sn', 's/n'] },
    { key: 'total_hours',   label: 'Hours',        aliases: ['hours', 'engine hours', 'unit hours', 'hour meter', 'hrs'] },
    { key: 'fleet_name',    label: 'Customer',     aliases: ['customer', 'customer name', 'fleet', 'fleet name', 'company', 'owner', 'account'] },
    { key: 'unit_type',     label: 'Type',         aliases: ['type', 'unit type', 'equipment type', 'asset type'] },
  ],
}

/** The column order assumed when the paste has no heading row. */
export const DEFAULT_ORDER: Record<PasteKind, readonly string[]> = {
  customers: ['fleet_name', 'contact_name', 'contact_phone', 'contact_email', 'address'],
  units:     ['unit_number', 'manufacturer', 'model', 'year', 'serial_number', 'total_hours', 'fleet_name'],
}

export const MAX_PASTE_ROWS = 1000

/** Split a paste into rows of cells: tabs when there are any, else CSV. Blank lines dropped. */
export function splitPaste(text: string): string[][] {
  const clean = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const lines = clean.split('\n').filter(l => l.trim())
  const tabbed = lines.some(l => l.includes('\t'))
  return lines.map(l => (tabbed ? l.split('\t').map(c => c.trim()) : csvCells(l)))
}

function csvCells(line: string): string[] {
  const cells: string[] = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++ } else inQ = !inQ
    } else if (ch === ',' && !inQ) {
      cells.push(cur.trim()); cur = ''
    } else cur += ch
  }
  cells.push(cur.trim())
  return cells
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

export interface PastedRow {
  /** 1-based line in the paste (the heading row counts). */
  line: number
  values: Record<string, string>
  problems: string[]
}

export interface PasteResult {
  kind: PasteKind
  headerFound: boolean
  /** Which field each used column feeds, in column order. */
  columns: Array<{ index: number; key: string; label: string; heading: string | null }>
  /** Headings in the heading row that name no field - shown, never used. */
  ignoredHeadings: string[]
  rows: PastedRow[]
  /** Rows past MAX_PASTE_ROWS, not read. */
  overflow: number
}

/** Parse a paste for one kind. */
export function parsePaste(text: string, kind: PasteKind): PasteResult {
  const all = splitPaste(text)
  const fields = PASTE_FIELDS[kind]
  const keyField = fields[0]

  // A heading row: two or more cells name fields, or the key field is named.
  const first = all[0] ?? []
  const hits = first.map((cell, index) => ({ index, cell, field: fields.find(f => f.aliases.includes(norm(cell))) }))
  const named = hits.filter(h => h.field)
  const headerFound = named.length >= 2 || named.some(h => h.field?.key === keyField.key)

  const columns: PasteResult['columns'] = []
  const ignoredHeadings: string[] = []
  if (headerFound) {
    const used = new Set<string>()
    for (const h of hits) {
      if (!h.field) { if (h.cell.trim()) ignoredHeadings.push(h.cell.trim()); continue }
      // The first column naming a field wins; a second is ignored, and said.
      if (used.has(h.field.key)) { ignoredHeadings.push(`${h.cell.trim()} (second ${h.field.label} column)`); continue }
      used.add(h.field.key)
      columns.push({ index: h.index, key: h.field.key, label: h.field.label, heading: h.cell.trim() })
    }
  } else {
    DEFAULT_ORDER[kind].forEach((key, index) => {
      const f = fields.find(x => x.key === key)!
      columns.push({ index, key, label: f.label, heading: null })
    })
  }

  const body = headerFound ? all.slice(1) : all
  const offset = headerFound ? 2 : 1
  const read = body.slice(0, MAX_PASTE_ROWS)
  const rows: PastedRow[] = read.map((cells, i) => {
    const values: Record<string, string> = {}
    for (const c of columns) {
      const v = (cells[c.index] ?? '').trim()
      if (v) values[c.key] = v
    }
    return { line: i + offset, values, problems: rowProblems(kind, values) }
  })

  // The same customer twice, or the same unit number / serial twice, in one paste.
  const seen = new Map<string, number>()
  for (const r of rows) {
    for (const k of dupKeys(kind, r.values)) {
      const at = seen.get(k)
      if (at != null) r.problems.push(`same ${k.split(':')[0]} as line ${at}`)
      else seen.set(k, r.line)
    }
  }

  return { kind, headerFound, columns, ignoredHeadings, rows, overflow: Math.max(0, body.length - MAX_PASTE_ROWS) }
}

function rowProblems(kind: PasteKind, v: Record<string, string>): string[] {
  const p: string[] = []
  if (kind === 'customers') {
    if (!v.fleet_name) p.push('no customer name')
    if (v.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.contact_email)) p.push('email is not an email address')
  } else {
    if (!v.unit_number) p.push('no unit number')
    if (v.year && !/^(19|20)\d{2}$/.test(v.year)) p.push('year is not a 4-digit year')
    if (v.total_hours && !Number.isFinite(Number(v.total_hours.replace(/,/g, '')))) p.push('hours is not a number')
  }
  return p
}

function dupKeys(kind: PasteKind, v: Record<string, string>): string[] {
  if (kind === 'customers') return v.fleet_name ? [`customer:${norm(v.fleet_name)}`] : []
  const out: string[] = []
  if (v.unit_number) out.push(`unit number:${norm(v.unit_number)}${v.fleet_name ? `|${norm(v.fleet_name)}` : ''}`)
  if (v.serial_number) out.push(`serial:${v.serial_number.trim().toUpperCase()}`)
  return out
}

/** The rows that will be saved: those with no problem. Hours have their commas removed. */
export function rowsToSave(result: PasteResult): Array<Record<string, string>> {
  return result.rows.filter(r => r.problems.length === 0).map(r => {
    const v = { ...r.values }
    if (v.total_hours) v.total_hours = v.total_hours.replace(/,/g, '')
    return v
  })
}
