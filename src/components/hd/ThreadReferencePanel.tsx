'use client'

// Taps & Drills: a static reference sheet. No model call, no API, no network - every
// figure comes from src/lib/reference/threads.ts, checked by
// scripts/verify-thread-reference.ts. Built to be read on a phone in a truck.
//
// No torque chart, on purpose: critical fasteners use the manufacturer's specification.

import {
  INCH_THREADS, METRIC_THREADS, NPT_THREADS, BOLT_GRADES, INSERT_SIZES, KNOWN_EXCEPTIONS,
  drillInches, computedInchTapDrill,
} from '@/lib/reference/threads'

const card = { background: 'var(--hd-card)', border: '1px solid var(--hd-border)' } as const
const th = 'px-3 py-2 text-left text-xs font-semibold'
const td = 'px-3 py-2'

function Section({ title, note, children, testid }: { title: string; note?: string; children: React.ReactNode; testid: string }) {
  return (
    <section data-testid={testid} className="rounded-xl overflow-hidden" style={card}>
      <div className="px-4 py-3" style={{ borderBottom: '1px solid var(--hd-border)' }}>
        <h3 className="font-condensed font-bold text-white text-sm tracking-wider uppercase">{title}</h3>
        {note && <p className="text-xs mt-1" style={{ color: 'var(--hd-text-muted)' }}>{note}</p>}
      </div>
      <div className="overflow-x-auto">{children}</div>
    </section>
  )
}

const dec = (n: number) => n.toFixed(4).replace(/^0/, '')

export default function ThreadReferencePanel() {
  return (
    <div className="space-y-5" data-testid="thread-reference">
      <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
        Tap drills for about 75% thread, and bolt clearance holes. A reference sheet: it works offline and asks nothing of the AI.
      </p>

      <Section testid="thread-inch" title="Inch - UNC / UNF" note="Close fit for location; free fit for easy assembly. * the drill every standard chart lists, a few thousandths over the 75% formula.">
        <table className="w-full text-sm min-w-[520px] text-white">
          <thead><tr style={{ color: 'var(--hd-text-faint)' }}>
            <th className={th}>Thread</th><th className={th}>Tap drill</th><th className={th}>Decimal</th><th className={th}>Close fit</th><th className={th}>Free fit</th>
          </tr></thead>
          <tbody>
            {INCH_THREADS.map(t => {
              const exc = KNOWN_EXCEPTIONS.includes(t.size)
              return (
                <tr key={t.size} className="border-t" style={{ borderColor: 'var(--hd-border)' }}>
                  <td className={`${td} font-mono font-bold`}>{t.size} <span className="text-xs font-normal" style={{ color: 'var(--hd-text-faint)' }}>{t.series}</span></td>
                  <td className={`${td} font-mono`}>{t.tapDrill}{exc && <span title={`75% formula gives ${dec(computedInchTapDrill(t))}`}> *</span>}</td>
                  <td className={`${td} font-mono`}>{dec(drillInches(t.tapDrill))}</td>
                  <td className={`${td} font-mono`}>{t.closeFit} <span style={{ color: 'var(--hd-text-faint)' }}>({dec(drillInches(t.closeFit))})</span></td>
                  <td className={`${td} font-mono`}>{t.freeFit} <span style={{ color: 'var(--hd-text-faint)' }}>({dec(drillInches(t.freeFit))})</span></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Section>

      <Section testid="thread-metric" title="Metric - coarse and fine" note="Millimetres. Clearance per ISO 273 (close / medium).">
        <table className="w-full text-sm min-w-[460px] text-white">
          <thead><tr style={{ color: 'var(--hd-text-faint)' }}>
            <th className={th}>Thread</th><th className={th}>Tap drill</th><th className={th}>Close fit</th><th className={th}>Free fit</th>
          </tr></thead>
          <tbody>
            {METRIC_THREADS.map(t => (
              <tr key={t.size} className="border-t" style={{ borderColor: 'var(--hd-border)' }}>
                <td className={`${td} font-mono font-bold`}>{t.size} <span className="text-xs font-normal" style={{ color: 'var(--hd-text-faint)' }}>{t.series}</span></td>
                <td className={`${td} font-mono`}>{String(t.tapDrill)} mm</td>
                <td className={`${td} font-mono`}>{t.closeFit.toFixed(1)} mm</td>
                <td className={`${td} font-mono`}>{t.freeFit.toFixed(1)} mm</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section testid="thread-npt" title="NPT pipe thread" note="Tapered thread - these drills do not follow the straight-thread rule. Use a taper pipe tap.">
        <table className="w-full text-sm min-w-[360px] text-white">
          <thead><tr style={{ color: 'var(--hd-text-faint)' }}>
            <th className={th}>Thread</th><th className={th}>Tap drill</th><th className={th}>Decimal</th>
          </tr></thead>
          <tbody>
            {NPT_THREADS.map(t => (
              <tr key={t.size} className="border-t" style={{ borderColor: 'var(--hd-border)' }}>
                <td className={`${td} font-mono font-bold`}>{t.size}</td>
                <td className={`${td} font-mono`}>{t.tapDrill}</td>
                <td className={`${td} font-mono`}>{t.decimal.toFixed(4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section testid="thread-grades" title="Bolt grade head markings" note="To identify a bolt. Never mix grades on a joint; replace like for like.">
        <table className="w-full text-sm min-w-[360px] text-white">
          <thead><tr style={{ color: 'var(--hd-text-faint)' }}>
            <th className={th}>System</th><th className={th}>Grade</th><th className={th}>Head marking</th>
          </tr></thead>
          <tbody>
            {BOLT_GRADES.map(g => (
              <tr key={g.grade} className="border-t" style={{ borderColor: 'var(--hd-border)' }}>
                <td className={td}>{g.system}</td><td className={`${td} font-bold`}>{g.grade}</td><td className={td}>{g.marking}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section testid="thread-inserts" title="Thread repair inserts" note="Helical insert kits: drill, then the kit's STI tap. Kit makers differ - if the kit lists a different drill, use the kit's.">
        <table className="w-full text-sm min-w-[360px] text-white">
          <thead><tr style={{ color: 'var(--hd-text-faint)' }}>
            <th className={th}>Thread</th><th className={th}>Insert drill</th><th className={th}>Tap</th>
          </tr></thead>
          <tbody>
            {INSERT_SIZES.map(s => (
              <tr key={s.size} className="border-t" style={{ borderColor: 'var(--hd-border)' }}>
                <td className={`${td} font-mono font-bold`}>{s.size}</td>
                <td className={`${td} font-mono`}>{s.unit === 'mm' ? `${s.drill} mm` : `${s.drill} (${dec(drillInches(s.drill))})`}</td>
                <td className={td}>STI {s.size}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <p data-testid="thread-no-torque" className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
        No torque figures here, on purpose. Wheel lug nuts and every critical fastener: use the manufacturer&apos;s specification.
      </p>
    </div>
  )
}
