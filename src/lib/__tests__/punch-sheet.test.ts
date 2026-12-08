import { describe, it, expect } from 'vitest'
import { guessWeeklyOff, offDayNeedsCheck, offDayPaidByDivisor, toShiftRule, dayNotes, parsePunchLogs, resolveDay, suggestEmployee, guessShiftStart, buildDays, type ShiftRule } from '../punch-sheet'

const rule = (shiftStart: string, standardHours: number, overtimeAfter = 30): ShiftRule =>
  ({ shiftStart, standardHours, overtimeAfter, lateGrace: 30 })

const header = (duration: string, printed: string, days: number) => [
  ['List of Logs'], [], ['Duration:', '', duration, 'Printed :', '', printed],
  Array.from({ length: days }, (_, i) => String(i + 1)),
]
const person = (no: string, name: string) => ['No:', '', no, '', '', '', '', '', 'Name:', '', name, '', '', '', '', '', '', '', 'Dept:']

describe('parsePunchLogs', () => {
  it('reads people, dates and punches', () => {
    const r = parsePunchLogs([
      ...header('2026/11/01 ~ 11/03', '2026/12/01', 3),
      person('1', 'ANIL'), [],
      person('4', 'abhishek'), ['08:11\n19:57\n', '', '08:09\n'],
    ])
    expect(r).toMatchObject({ from: '2026-11-01', to: '2026-11-03', printed: '2026-12-01' })
    expect(r.people).toEqual([
      { no: '1', name: 'ANIL', punches: {} },
      { no: '4', name: 'abhishek', punches: { '2026-11-01': ['08:11', '19:57'], '2026-11-03': ['08:09'] } },
    ])
  })

  it('does not mistake the next person for a punch row', () => {
    const r = parsePunchLogs([...header('2026/11/01 ~ 11/01', '2026/12/01', 1), person('1', 'a'), person('2', 'b'), ['09:00\n18:00']])
    expect(r.people.map(p => Object.keys(p.punches).length)).toEqual([0, 1])
  })

  it('rejects other layouts', () => {
    expect(() => parsePunchLogs([['Name', 'Date']])).toThrow(/Logs/)
  })
})

describe('resolveDay', () => {
  it.each([
    ['late within grace', ['09:26', '19:29'], rule('09:00', 9), '09:00', '19:00'],
    ['overtime rounds down', ['08:17', '21:22'], rule('08:00', 12), '08:00', '21:00'],
    ['late beyond grace', ['09:54', '18:13'], rule('09:00', 9), '10:00', '18:00'],
    ['just beyond grace', ['08:34', '21:08'], rule('08:00', 12), '08:30', '21:00'],
    ['under the overtime minimum', ['09:02', '18:17'], rule('09:00', 9), '09:00', '18:00'],
    ['half an hour of overtime', ['09:04', '18:32'], rule('09:00', 9), '09:00', '18:30'],
    ['early arrival is not overtime', ['08:21', '17:47'], rule('09:00', 9), '09:00', '18:00'],
    ['left early', ['09:08', '16:05'], rule('09:00', 8), '09:00', '16:00'],
    ['higher overtime minimum, not reached', ['09:06', '17:58'], rule('09:00', 8, 60), '09:00', '17:00'],
    ['higher overtime minimum, reached', ['09:20', '20:19'], rule('09:00', 8, 60), '09:00', '20:00'],
  ])('%s', (_n, punches, r, start, end) => {
    expect(resolveDay(punches as string[], r as ShiftRule)).toEqual({ start, end, issue: null })
  })

  it('flags a missing out punch and suggests the shift end', () => {
    expect(resolveDay(['08:16'], rule('08:00', 12))).toEqual({ start: '08:00', end: '20:00', issue: 'missing-out' })
  })
  it('flags a missing in punch and suggests the shift start', () => {
    expect(resolveDay(['18:10'], rule('09:00', 9))).toEqual({ start: '09:00', end: '18:00', issue: 'missing-in' })
  })
  it('treats two punches a few minutes apart as one', () => {
    expect(resolveDay(['08:16', '08:18'], rule('08:00', 12)).issue).toBe('missing-out')
  })
  it('flags a mid-day exit', () => {
    expect(resolveDay(['08:16', '10:59', '12:29', '20:03'], rule('08:00', 12))).toEqual({ start: '08:00', end: '20:00', issue: 'left-between' })
  })
  it('flags punches that round to no working time', () => {
    expect(resolveDay(['12:00', '12:12'], rule('08:00', 12)).issue).toBe('check-times')
  })
})

describe('suggestEmployee', () => {
  const emps = [{ id: 'a', full_name: 'Abhishek Lam Operator' }, { id: 'd', full_name: 'Devdatt ' }, { id: 'r1', full_name: 'Rahul Bcs' }, { id: 'r2', full_name: 'Rahul Kumar' }]
  it('matches full name or a unique first name', () => {
    expect(suggestEmployee('abhishek', emps)).toBe('a')
    expect(suggestEmployee('devdatt', emps)).toBe('d')
  })
  it('never guesses between two people or on a partial name', () => {
    expect(suggestEmployee('rahul', emps)).toBeNull()
    expect(suggestEmployee('h', emps)).toBeNull()
  })
})

describe('toShiftRule', () => {
  // Works 09:00-17:00 but normally punches out around 17:30.
  const devdatt = { shiftStart: '09:00', usualOut: '17:30', lateGrace: 30, overtime: true, note: '', paidOff: null }
  it('does not pay the gap between finishing work and punching out', () => {
    for (const out of ['17:19', '17:30', '17:43', '17:58']) {
      expect(resolveDay(['09:06', out], toShiftRule(devdatt, 8)).end).toBe('17:00')
    }
  })
  it('still pays a genuinely long day from the end of the shift', () => {
    expect(resolveDay(['09:20', '20:19'], toShiftRule(devdatt, 8)).end).toBe('20:00')
  })
  it('can switch overtime off', () => {
    expect(resolveDay(['09:20', '20:19'], toShiftRule({ ...devdatt, overtime: false }, 8)).end).toBe('17:00')
  })
})

describe('weekly off', () => {
  it('is paid for divisor 30 or calendar days, not for 26 or daily workers', () => {
    expect(offDayPaidByDivisor({ worker_type: 'salaried', salary_divisor: 30 })).toBe(true)
    expect(offDayPaidByDivisor({ worker_type: 'salaried', salary_divisor: null })).toBe(true)
    expect(offDayPaidByDivisor({ worker_type: 'salaried', salary_divisor: 26 })).toBe(false)
    expect(offDayPaidByDivisor({ worker_type: 'daily', salary_divisor: 30 })).toBe(false)
  })
  it('is guessed from the quiet weekday', () => {
    // November 2026: Fridays 6 (worked), 13, 20, 27; Diwali 8-11.
    const quiet = [8, 9, 10, 11, 13, 20, 27].map(d => `2026-11-${String(d).padStart(2, '0')}`)
    expect(guessWeeklyOff(['2026-11-06', '2026-11-12'], quiet)).toBe(5)
    expect(guessWeeklyOff([], ['2026-11-13'])).toBeNull()
  })
  it('needs a check when others worked or the employee was away on both sides', () => {
    const work = ['2026-11-12', '2026-11-14']
    expect(offDayNeedsCheck('2026-11-13', { '2026-11-12': ['09:00'] }, work)).toBe(false)
    expect(offDayNeedsCheck('2026-11-13', {}, work)).toBe(true)
    expect(offDayNeedsCheck('2026-11-12', { '2026-11-14': ['09:00'] }, work)).toBe(true)
    expect(offDayNeedsCheck('2026-11-13', {}, [])).toBe(false)
  })
})

it('dayNotes describes anything that is not a plain full day', () => {
  const r = rule('09:00', 9)
  expect(dayNotes('09:00', '18:00', r)).toEqual([])
  expect(dayNotes('10:00', '17:30', r)).toEqual(['Late 1h', 'Left early 0.5h'])
  expect(dayNotes('09:00', '19:00', r)).toEqual(['Stayed late 1h'])
})

it('guessShiftStart uses the usual arrival time', () => {
  expect(guessShiftStart([['09:20', '18:00'], ['09:16', '18:00'], ['11:16', '18:00']])).toBe('09:00')
  expect(guessShiftStart([['08:57', '18:00'], ['08:59', '18:00'], ['18:10']])).toBe('09:00')
})

describe('buildDays', () => {
  const sheet = {
    from: '2026-11-01', to: '2026-11-04', printed: '2026-11-04',
    people: ['a', 'b', 'c', 'd', 'e'].map((n, i) => ({
      no: String(i), name: n,
      punches: {
        ...(n !== 'a' ? { '2026-11-01': ['09:00', '18:00'] } : {}),
        ...(n === 'b' ? { '2026-11-02': ['12:07'] } : {}),
        '2026-11-04': ['09:00'],
      } as Record<string, string[]>,
    })),
  }
  it('marks absent only on days the machine was clearly in use, and leaves out the print day', () => {
    const { workDays, quietDays, partialDay } = buildDays(sheet)
    expect(workDays).toEqual(['2026-11-01'])
    expect(quietDays).toEqual(['2026-11-02', '2026-11-03'])
    expect(partialDay).toBe('2026-11-04')
  })
})
