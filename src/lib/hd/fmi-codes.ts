// SAE J1939 Failure Mode Identifiers, 0-31 - the HD QuickWrench truck tab's FMI
// Reference Guide and the range its FMI box accepts.
//
// FMI is a 5-bit field: 0 through 31. The guide and the box used to stop at 15.
// 0-15 are the page's table as it was. 16-31 are Brock's definitions (Dec 2026), word
// for word; 22-30 are each labelled exactly "Reserved for SAE assignment".

export const FMI_MIN = 0
export const FMI_MAX = 31

export const FMI_CODES: ReadonlyArray<{ fmi: number; desc: string }> = [
  { fmi:  0, desc: 'Data valid but above normal operational range' },
  { fmi:  1, desc: 'Data valid but below normal operational range' },
  { fmi:  2, desc: 'Data erratic, intermittent, or incorrect' },
  { fmi:  3, desc: 'Voltage above normal or shorted to high source' },
  { fmi:  4, desc: 'Voltage below normal or shorted to low source' },
  { fmi:  5, desc: 'Current below normal or open circuit' },
  { fmi:  6, desc: 'Current above normal or grounded circuit' },
  { fmi:  7, desc: 'Mechanical system not responding or out of adjustment' },
  { fmi:  8, desc: 'Abnormal frequency, pulse width, or period' },
  { fmi:  9, desc: 'Abnormal update rate' },
  { fmi: 10, desc: 'Abnormal rate of change' },
  { fmi: 11, desc: 'Root cause not known' },
  { fmi: 12, desc: 'Bad intelligent device or component' },
  { fmi: 13, desc: 'Out of calibration' },
  { fmi: 14, desc: 'Special instructions' },
  { fmi: 15, desc: 'Reserved for future assignment' },
  { fmi: 16, desc: 'Data valid but above normal operating range, moderately severe' },
  { fmi: 17, desc: 'Data valid but below normal operating range, least severe' },
  { fmi: 18, desc: 'Data valid but below normal operating range, moderately severe' },
  { fmi: 19, desc: 'Received network data in error' },
  { fmi: 20, desc: 'Data drifted high' },
  { fmi: 21, desc: 'Data drifted low' },
  ...Array.from({ length: 9 }, (_, i) => ({ fmi: 22 + i, desc: 'Reserved for SAE assignment' })),
  { fmi: 31, desc: 'Condition exists / not available' },
]
