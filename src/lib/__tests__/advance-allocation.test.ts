import { describe, it, expect } from 'vitest'
import { advanceDueForMonth, monthsBetween } from '../advance-allocation'

const adv = (advance_date: string, remaining: number) => ({ advance_date, remaining })

describe('advanceDueForMonth', () => {
  // Rajendar: Oct advances 4000 + 10000, Nov advances 5000 + 3000; nothing paid yet.
  const advances = [adv('2026-10-18', 4000), adv('2026-10-25', 10000), adv('2026-11-14', 5000), adv('2026-11-16', 3000)]

  it('takes only advances given up to the month being viewed', () => {
    expect(advanceDueForMonth('2026-10', advances, [])).toBe(14000)
  })

  it('does not count an advance again that an earlier unpaid month already absorbs', () => {
    // October net 11083.33 absorbs that much of the 14000; November gets the rest + Nov advances.
    const due = advanceDueForMonth('2026-11', advances, [{ month: '2026-10', net: 11083.33, settled: false }])
    expect(due).toBeCloseTo(22000 - 11083.33, 2)
  })

  it('an earlier month cannot absorb more than the advances available to it', () => {
    // October net 20000 but only 14000 was given by then.
    expect(advanceDueForMonth('2026-11', advances, [{ month: '2026-10', net: 20000, settled: false }])).toBe(8000)
  })

  it('skips earlier months that already have a payment recorded', () => {
    // Their recovery is already reflected in the remaining amounts.
    expect(advanceDueForMonth('2026-11', advances, [{ month: '2026-10', net: 11083.33, settled: true }])).toBe(22000)
  })

  it('a negative earlier month absorbs nothing', () => {
    expect(advanceDueForMonth('2026-11', advances, [{ month: '2026-10', net: -50, settled: false }])).toBe(22000)
  })

  it('absorbs across several earlier months in date order', () => {
    const a = [adv('2026-08-05', 5000)]
    const prior = [
      { month: '2026-10', net: 1000, settled: false },
      { month: '2026-08', net: 3000, settled: false },
      { month: '2026-09', net: 500, settled: false },
    ]
    expect(advanceDueForMonth('2026-11', a, prior)).toBe(500)
  })

  it('ignores months on or after the target', () => {
    expect(advanceDueForMonth('2026-10', advances, [{ month: '2026-10', net: 9999, settled: false }, { month: '2026-11', net: 9999, settled: false }])).toBe(14000)
  })
})

describe('monthsBetween', () => {
  it('lists months from start up to but not including end', () => {
    expect(monthsBetween('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01'])
    expect(monthsBetween('2026-11', '2026-11')).toEqual([])
  })
})
