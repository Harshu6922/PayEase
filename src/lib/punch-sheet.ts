/** Reader for the "Logs" sheet of the punching machine's monthly Summary.xls. */

export interface PunchPerson {
  no: string
  name: string
  punches: Record<string, string[]> // YYYY-MM-DD -> sorted HH:mm
}

export interface PunchSheet {
  from: string
  to: string
  printed: string | null
  people: PunchPerson[]
}

export interface ShiftRule {
  shiftStart: string // HH:mm
  standardHours: number
  lateGrace: number // minutes after shift start still counted as on time
  overtimeAfter: number // minutes past shift end before overtime counts
}

export type DayIssue = 'missing-in' | 'missing-out' | 'left-between' | 'check-times' | 'check-off-day'

const STEP = 30
const DOUBLE_TAP = 10
const MIN_TURNOUT = 0.25

const toMin = (t: string) => {
  const [h, m] = t.split(':').map(Number)
  return h * 60 + m
}
const toTime = (min: number) => {
  const m = Math.max(0, Math.min(min, 23 * 60 + 59))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`
}
const nearest = (min: number) => Math.round(min / STEP) * STEP

export const shiftEnd = (shiftStart: string, standardHours: number) => toTime(toMin(shiftStart) + standardHours * 60)

export function parsePunchLogs(rows: unknown[][]): PunchSheet {
  const text = (r: unknown[] | undefined) => (r ?? []).map(v => String(v ?? '').trim())
  const isPerson = (r: string[]) => /^no\s*:?$/i.test(r[0] ?? '')
  const after = (r: string[], label: RegExp) => {
    const i = r.findIndex(v => label.test(v))
    return i < 0 ? '' : r.slice(i + 1).find(v => v !== '') ?? ''
  }

  const grid = rows.map(text)
  const top = grid.findIndex(r => /^duration/i.test(r[0] ?? ''))
  const range = top < 0 ? null : after(grid[top], /^duration/i).match(/(\d{4})\/(\d{2})\/(\d{2})\s*~\s*(\d{2})\/(\d{2})/)
  if (!range) throw new Error('This does not look like the punching machine file: no dates found in its Logs sheet.')
  const [, y, m1, d1, m2, d2] = range
  if (m1 !== m2) throw new Error('This file covers more than one month. Please export one month at a time.')

  const dayRow = grid[top + 1] ?? []
  const people: PunchPerson[] = []
  for (let i = top + 2; i < grid.length; i++) {
    if (!isPerson(grid[i])) continue
    const name = after(grid[i], /^name/i)
    const person: PunchPerson = { no: after(grid[i], /^no/i), name: /^dept/i.test(name) ? '' : name, punches: {} }
    const next = grid[i + 1]
    if (next && !isPerson(next)) {
      dayRow.forEach((d, c) => {
        const times = (next[c] ?? '').match(/\d{2}:\d{2}/g)
        if (/^\d+$/.test(d) && times) person.punches[`${y}-${m1}-${d.padStart(2, '0')}`] = [...times].sort()
      })
    }
    people.push(person)
  }

  const printed = after(grid[top], /^printed/i).match(/^(\d{4})\/(\d{2})\/(\d{2})$/)
  return {
    from: `${y}-${m1}-${d1}`,
    to: `${y}-${m2}-${d2}`,
    printed: printed ? printed.slice(1).join('-') : null,
    people,
  }
}

/**
 * Turns raw punches into the start/end recorded for payroll. Arrival within the
 * grace counts as on time, time before the shift is never paid, and overtime is
 * rounded down. Days with an `issue` hold a suggestion a person should confirm.
 */
export function resolveDay(punches: string[], rule: ShiftRule): { start: string; end: string; issue: DayIssue | null } {
  const from = toMin(rule.shiftStart)
  const to = from + rule.standardHours * 60
  const roundIn = (p: number) => (p <= from + rule.lateGrace ? from : nearest(p))
  const roundOut = (p: number) => {
    if (p >= to + rule.overtimeAfter) return Math.floor(p / STEP) * STEP
    return p >= to ? to : Math.min(to, nearest(p))
  }

  const times: number[] = []
  for (const p of punches.map(toMin)) {
    if (times.length === 0 || p - times[times.length - 1] > DOUBLE_TAP) times.push(p)
  }

  if (times.length === 1) {
    return times[0] < (from + to) / 2
      ? { start: toTime(roundIn(times[0])), end: toTime(to), issue: 'missing-out' }
      : { start: toTime(from), end: toTime(roundOut(times[0])), issue: 'missing-in' }
  }

  const start = roundIn(times[0])
  const end = roundOut(times[times.length - 1])
  return {
    start: toTime(start),
    end: toTime(end),
    issue: end <= start ? 'check-times' : times.length > 2 ? 'left-between' : null,
  }
}

export interface PunchRules {
  shiftStart: string
  usualOut: string // when they normally punch out; '' = at shift end
  lateGrace: number
  overtime: boolean
  note: string
  paidOff: boolean | null // paid for the weekly off; null = decide from the salary divisor
}

const OVERTIME_MIN = 30

/** Someone may finish work at 17:00 but punch out at 17:30: that gap is never overtime. */
export function toShiftRule(rules: PunchRules, standardHours: number): ShiftRule {
  const end = toMin(rules.shiftStart) + standardHours * 60
  const idle = rules.usualOut ? Math.max(0, toMin(rules.usualOut) - end) : 0
  return {
    shiftStart: rules.shiftStart,
    standardHours,
    lateGrace: rules.lateGrace,
    overtimeAfter: rules.overtime ? idle + OVERTIME_MIN : Infinity,
  }
}

/** What makes a day differ from a plain full shift, for the person reviewing it. */
export function dayNotes(start: string, end: string, rule: ShiftRule): string[] {
  const from = toMin(rule.shiftStart)
  const to = from + rule.standardHours * 60
  const hours = (min: number) => `${Math.round((min / 60) * 100) / 100}h`
  const notes: string[] = []
  if (toMin(start) > from) notes.push(`Late ${hours(toMin(start) - from)}`)
  if (toMin(end) < to) notes.push(`Left early ${hours(to - toMin(end))}`)
  if (toMin(end) > to) notes.push(`Stayed late ${hours(toMin(end) - to)}`)
  return notes
}

export const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()

/**
 * A salary split over the whole month (divisor 30, or the month's own length)
 * includes the weekly off; one split over working days (26) does not.
 */
export const offDayPaidByDivisor = (e: { worker_type: string; salary_divisor?: number | null }) =>
  e.worker_type === 'salaried' && (e.salary_divisor ?? 30) >= 28

/** The weekday that is usually quiet in this file, or null when there is no clear pattern. */
export function guessWeeklyOff(workDays: string[], quietDays: string[]): number | null {
  const found = [0, 1, 2, 3, 4, 5, 6].filter(w => {
    const quiet = quietDays.filter(d => weekdayOf(d) === w).length
    return quiet >= 2 && quiet > workDays.filter(d => weekdayOf(d) === w).length
  })
  return found.length === 1 ? found[0] : null
}

/**
 * Whether a paid weekly off needs a person's decision: the others worked that
 * day, or this employee was missing on the working days on both sides of it
 * (long leave, or no longer employed).
 */
export function offDayNeedsCheck(date: string, punches: Record<string, string[]>, workDays: string[]): boolean {
  if (workDays.includes(date)) return true
  const near = [workDays.filter(d => d < date).pop(), workDays.find(d => d > date)].filter((d): d is string => !!d)
  return near.length > 0 && near.every(d => !punches[d])
}

/** Exact name, or first name when only one employee has it. Never a guess. */
export function suggestEmployee(machineName: string, employees: { id: string; full_name: string }[]): string | null {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')
  const name = norm(machineName)
  if (!name) return null
  const exact = employees.filter(e => norm(e.full_name) === name)
  if (exact.length === 1) return exact[0].id
  const first = employees.filter(e => norm(e.full_name).split(' ')[0] === name)
  return exact.length === 0 && first.length === 1 ? first[0].id : null
}

/** Usual arrival (median), as a half-hour shift start; people tend to arrive a little after it. */
export function guessShiftStart(days: string[][]): string {
  const arrivals = days.filter(d => d.length > 1).map(d => toMin(d[0])).sort((a, b) => a - b)
  if (arrivals.length === 0) return '09:00'
  return toTime(Math.floor((arrivals[Math.floor((arrivals.length - 1) / 2)] + 4) / STEP) * STEP)
}

/**
 * Splits the sheet's dates. On quiet days (holiday, power cut, machine off) a
 * missing punch says nothing, so nobody may be marked absent. The day the file
 * was printed is incomplete and is left out.
 */
export function buildDays(sheet: PunchSheet): { workDays: string[]; quietDays: string[]; partialDay: string | null } {
  const active = sheet.people.filter(p => Object.keys(p.punches).length > 0)
  const workDays: string[] = []
  const quietDays: string[] = []
  let partialDay: string | null = null
  for (let d = Number(sheet.from.slice(8)); d <= Number(sheet.to.slice(8)); d++) {
    const date = `${sheet.from.slice(0, 8)}${String(d).padStart(2, '0')}`
    if (sheet.printed && date >= sheet.printed) {
      if (date === sheet.printed) partialDay = date
      continue
    }
    const present = active.filter(p => p.punches[date]).length
    if (present > 0 && present >= active.length * MIN_TURNOUT) workDays.push(date)
    else quietDays.push(date)
  }
  return { workDays, quietDays, partialDay }
}
