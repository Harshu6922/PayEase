export interface OutstandingAdvance {
  advance_date: string // YYYY-MM-DD
  remaining: number
}

export interface PriorMonthNet {
  month: string // YYYY-MM
  net: number // earnings for that month before advance recovery
  settled: boolean // a payment is recorded for that month
}

/** Months from `start` up to but not including `end` (both YYYY-MM). */
export function monthsBetween(start: string, end: string): string[] {
  const out: string[] = []
  let [y, m] = start.split('-').map(Number)
  while (`${y}-${String(m).padStart(2, '0')}` < end) {
    out.push(`${y}-${String(m).padStart(2, '0')}`)
    m++
    if (m > 12) { m = 1; y++ }
  }
  return out
}

/**
 * How much of an employee's outstanding advances to recover from `month`.
 *
 * An advance is recovered from the month it was given onward, oldest first.
 * Earlier months that are still unpaid absorb what their earnings can cover,
 * so the same advance is never shown against two unpaid months. Earlier months
 * with a payment recorded are skipped: whatever they recovered is already
 * reflected in `remaining`. The target month gets everything left over, even
 * if that exceeds its earnings (shown as recoverable).
 */
export function advanceDueForMonth(
  month: string,
  advances: OutstandingAdvance[],
  priorMonths: PriorMonthNet[]
): number {
  const givenBy = (m: string) =>
    advances.filter(a => a.advance_date.slice(0, 7) <= m).reduce((s, a) => s + Number(a.remaining), 0)

  let absorbed = 0
  for (const p of [...priorMonths].filter(p => p.month < month).sort((a, b) => a.month.localeCompare(b.month))) {
    if (p.settled) continue
    const available = Math.max(0, givenBy(p.month) - absorbed)
    absorbed += Math.min(available, Math.max(0, p.net))
  }

  return Math.round(Math.max(0, givenBy(month) - absorbed) * 100) / 100
}
