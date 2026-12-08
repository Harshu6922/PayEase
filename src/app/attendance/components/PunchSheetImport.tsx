'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { calculateRates, computeDayPay, computePaidOffWorked } from '@/lib/payroll-utils';
import {
  buildDays, dayNotes, guessShiftStart, guessWeeklyOff, offDayNeedsCheck, offDayPaidByDivisor, parsePunchLogs,
  resolveDay, shiftEnd, suggestEmployee, toShiftRule, weekdayOf,
  type DayIssue, type PunchRules, type PunchPerson, type PunchSheet,
} from '@/lib/punch-sheet';
import type { Employee } from '@/types';

interface Props {
  file: File;
  employees: Employee[];
  companyId: string;
  onImportComplete: (earliestDate: string) => void;
  onClose: () => void;
}

interface PersonSettings extends PunchRules { employeeId: string }
type StoredRules = PunchRules & { machine: string; weeklyOff?: number | null };
interface DayEdit { start?: string; end?: string; include?: boolean }
interface DayRow {
  key: string; date: string; status: 'Present' | 'Absent'; punches: string[];
  start: string; end: string; issue: DayIssue | null; notes: string[];
  existing: string | undefined; include: boolean; valid: boolean;
  pay: ReturnType<typeof computeDayPay>;
}

const DEFAULTS = { usualOut: '', lateGrace: 30, overtime: true, note: '', paidOff: null };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ISSUE_LABEL: Record<DayIssue, string> = {
  'missing-in': 'No in punch',
  'missing-out': 'No out punch',
  'left-between': 'Went out in between, time not deducted',
  'check-times': 'Check times',
  'check-off-day': 'Paid weekly off: others worked, or away before and after',
};
const minutes = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const dayLabel = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const personKey = (p: PunchPerson) => `${p.no}|${p.name}`;
const inputCls = 'rounded-lg bg-[#28213e] border border-[#4b455c]/40 px-2 py-1 text-xs text-[#ebe1fe] [color-scheme:dark]';

function loadSaved(storageKey: string): Record<string, PersonSettings> {
  try { return JSON.parse(localStorage.getItem(storageKey) ?? '{}'); } catch { return {}; }
}

export default function PunchSheetImport({ file, employees, companyId, onImportComplete, onClose }: Props) {
  const supabase = createClient() as unknown as any;
  const storageKey = `punch-import:${companyId}`;
  const [sheet, setSheet] = useState<PunchSheet | null>(null);
  const [existing, setExisting] = useState<Map<string, string>>(new Map());
  const [settings, setSettings] = useState<Record<string, PersonSettings>>({});
  const [edits, setEdits] = useState<Record<string, DayEdit>>({});
  const [skippedDays, setSkippedDays] = useState<Set<string>>(new Set());
  const [weeklyOff, setWeeklyOff] = useState<number | null>(null);
  const [replace, setReplace] = useState(false);
  const [openPerson, setOpenPerson] = useState<string | null>(null);
  const [dbRules, setDbRules] = useState<Map<string, StoredRules> | null>(null);
  const [rulesMessage, setRulesMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const XLSX = await import('xlsx');
        const book = XLSX.read(await file.arrayBuffer());
        const logs = book.SheetNames.find(n => n.trim().toLowerCase() === 'logs');
        if (!logs) throw new Error('This Excel file has no "Logs" sheet. Upload the Summary file from the punching machine.');
        const parsed = parsePunchLogs(XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[logs], { header: 1, raw: false, defval: '' }));
        parsed.people = parsed.people.filter(p => Object.keys(p.punches).length > 0);
        if (parsed.people.length === 0) throw new Error('No punches found in this file.');

        const marked = new Map<string, string>();
        const PAGE = 1000;
        for (let from = 0; ; from += PAGE) {
          const { data, error: fetchErr } = await supabase
            .from('attendance_records').select('id, employee_id, date, status')
            .eq('company_id', companyId).gte('date', parsed.from).lte('date', parsed.to)
            .order('id').range(from, from + PAGE - 1);
          if (fetchErr) throw new Error(fetchErr.message);
          (data ?? []).forEach((r: any) => marked.set(`${r.employee_id}|${r.date}`, r.status));
          if ((data ?? []).length < PAGE) break;
        }
        // Null when the punch_rules column has not been added yet; this browser's copy is used instead.
        const rulesRes = await supabase.from('employees').select('id, punch_rules').eq('company_id', companyId);
        const stored: Map<string, StoredRules> | null = rulesRes.error ? null
          : new Map((rulesRes.data ?? []).filter((r: any) => r.punch_rules).map((r: any) => [r.id, r.punch_rules]));
        if (cancelled) return;

        const saved = loadSaved(storageKey);
        const initial: Record<string, PersonSettings> = {};
        parsed.people.forEach(p => {
          const prev = saved[personKey(p)];
          const known = prev && (prev.employeeId === '' || employees.some(e => e.id === prev.employeeId));
          const linked = employees.find(e => stored?.get(e.id)?.machine === personKey(p))?.id;
          const employeeId = linked ?? (known ? prev.employeeId : suggestEmployee(p.name, employees) ?? '');
          const emp = employees.find(e => e.id === employeeId);
          initial[personKey(p)] = {
            ...DEFAULTS,
            shiftStart: emp?.default_start_time?.substring(0, 5) || guessShiftStart(Object.values(p.punches)),
            ...(known && prev.employeeId === employeeId ? prev : {}),
            ...(stored?.get(employeeId) ?? {}),
            employeeId,
          };
        });
        const parsedDays = buildDays(parsed);
        const savedOff = [...Array.from(stored?.values() ?? []), ...(Object.values(saved) as Partial<StoredRules>[])]
          .find(r => r.weeklyOff !== undefined)?.weeklyOff;
        setWeeklyOff(savedOff !== undefined ? savedOff : guessWeeklyOff(parsedDays.workDays, parsedDays.quietDays));
        setDbRules(stored);
        setExisting(marked);
        setSettings(initial);
        setSheet(parsed);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not read this file.');
      }
    }
    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, companyId]);

  const days = useMemo(() => (sheet ? buildDays(sheet) : null), [sheet]);

  const allDays = useMemo(() => (days ? [...days.workDays, ...days.quietDays].sort() : []), [days]);
  const pickedDays = useMemo(() => allDays.filter(d => !skippedDays.has(d)), [allDays, skippedDays]);

  const people = useMemo(() => {
    if (!sheet || !days) return [];
    return sheet.people.map(person => {
      const key = personKey(person);
      const s = settings[key];
      const emp = employees.find(e => e.id === s.employeeId) ?? null;
      const rows: DayRow[] = [];
      if (emp) {
        const standardHours = Number(emp.standard_working_hours) || 8;
        const rule = toShiftRule(s, standardHours);
        for (const date of pickedDays) {
          const punches = person.punches[date] ?? [];
          const isOff = weekdayOf(date) === weeklyOff;
          const getsPaidOff = isOff && (s.paidOff ?? offDayPaidByDivisor(emp));
          const paidOff = getsPaidOff && punches.length === 0;
          if (punches.length === 0 && (date < emp.joining_date || (!isOff && !days.workDays.includes(date)))) continue;

          const rowKey = `${key}|${date}`;
          const edit = edits[rowKey] ?? {};
          const status = punches.length || paidOff ? 'Present' as const : 'Absent' as const;
          const auto = punches.length
            ? resolveDay(punches, rule)
            : paidOff
              ? {
                start: s.shiftStart, end: shiftEnd(s.shiftStart, standardHours),
                issue: offDayNeedsCheck(date, person.punches, days.workDays) ? 'check-off-day' as const : null,
              }
              : { start: '00:00', end: '00:00', issue: null };
          const start = edit.start ?? auto.start;
          const end = edit.end ?? auto.end;
          const valid = status === 'Absent' || (!!start && !!end && minutes(end) > minutes(start));
          const already = existing.get(`${emp.id}|${date}`);
          // A missing punch is weak evidence, so it never replaces a mark made by hand.
          const allowed = already === undefined || (replace && punches.length > 0);
          const [y, m] = date.split('-').map(Number);
          const dailyWage = emp.worker_type === 'daily' ? Number(emp.daily_rate ?? 0) : calculateRates(emp, m, y).dailyWage;
          const workedHours = valid && status === 'Present' ? (minutes(end) - minutes(start)) / 60 : 0;
          rows.push({
            key: rowKey, date, status, punches, start, end, issue: auto.issue, existing: already, valid,
            notes: status === 'Absent' || !valid ? [] : [
              ...dayNotes(start, end, rule),
              ...(paidOff ? [`Paid ${WEEKDAYS[weeklyOff!]}`]
                : isOff ? [`Worked on ${getsPaidOff ? 'paid ' : ''}${WEEKDAYS[weeklyOff!]}${getsPaidOff ? `: ${Math.round(workedHours * 100) / 100}h extra pay` : ''}`]
                  : days.workDays.includes(date) ? [] : ['Hardly anyone else punched']),
            ],
            include: allowed && (edit.include ?? auto.issue === null),
            pay: getsPaidOff && !paidOff
              ? computePaidOffWorked({ dailyWage, standardHours, workedHours, overtimeMultiplier: emp.overtime_multiplier })
              : computeDayPay({ status, dailyWage, standardHours, workedHours, overtimeMultiplier: emp.overtime_multiplier }),
          });
        }
      }
      return { person, key, settings: s, emp, rows };
    });
  }, [sheet, days, pickedDays, weeklyOff, settings, edits, existing, replace, employees]);

  const chosen = people.flatMap(p => p.rows.filter(r => r.include).map(r => ({ emp: p.emp!, row: r })));
  const open = people.flatMap(p => p.rows
    .filter(r => r.status === 'Present' && (r.existing === undefined || (replace && r.punches.length > 0)))
    .map(row => ({ row, emp: p.emp!, note: p.settings.note })));
  const mustCheck = open.filter(o => o.row.issue);
  const worthALook = open.filter(o => !o.row.issue && o.row.punches.length > 0 && o.row.notes.length > 0);
  const alreadyMarked = people.flatMap(p => p.rows.filter(r => r.existing !== undefined)).length;
  const usedIds = people.map(p => p.settings.employeeId).filter(Boolean);
  const duplicate = employees.find(e => usedIds.filter(id => id === e.id).length > 1);
  const invalid = chosen.some(c => !c.row.valid);

  const matchedIds = usedIds.filter(id => employees.some(e => e.id === id));
  const isDone = (date: string) => matchedIds.length > 0 && matchedIds.every(id => existing.has(`${id}|${date}`));
  const pickOnly = (keep: (d: string) => boolean) => setSkippedDays(new Set(allDays.filter(d => !keep(d))));
  const pickRange = (from: string, to: string) => { if (from && to) pickOnly(d => d >= from && d <= to); };
  const quietPicked = days?.quietDays.filter(d => !skippedDays.has(d) && weekdayOf(d) !== weeklyOff) ?? [];

  const patchPerson = (key: string, patch: Partial<PersonSettings>) =>
    setSettings(prev => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  const patchDay = (key: string, patch: DayEdit) =>
    setEdits(prev => ({ ...prev, [key]: { ...prev[key], ...patch } }));

  /** Returns false when the rules could only be kept in this browser. */
  const storeRules = async (): Promise<boolean> => {
    try { localStorage.setItem(storageKey, JSON.stringify({
      ...loadSaved(storageKey),
      ...Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, { ...v, weeklyOff }])),
    })); } catch { /* storage is optional */ }
    if (!dbRules) return false;
    const results = await Promise.all(people.filter(p => p.emp).map(p => {
      const { employeeId, shiftStart, usualOut, lateGrace, overtime, note, paidOff } = p.settings;
      return supabase.from('employees').update({ punch_rules: { shiftStart, usualOut, lateGrace, overtime, note, paidOff, weeklyOff, machine: p.key } })
        .eq('id', employeeId).eq('company_id', companyId).select('id');
    }));
    return results.every((r: any) => !r.error && r.data?.length === 1);
  };

  const saveRules = async () => {
    setRulesMessage('Saving…');
    const ok = await storeRules().catch(() => false);
    setRulesMessage(ok ? 'Rules saved.' : 'Rules saved in this browser only.');
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const payload = chosen.map(({ emp, row }) => {
        const standardHours = Number(emp.standard_working_hours) || 8;
        const [y, m] = row.date.split('-').map(Number);
        const dailyWage = emp.worker_type === 'daily' ? Number(emp.daily_rate ?? 0) : calculateRates(emp, m, y).dailyWage;
        return {
          company_id: companyId, employee_id: emp.id, date: row.date, status: row.status,
          start_time: row.start, end_time: row.end,
          daily_wage: dailyWage, hourly_rate: dailyWage / standardHours, ...row.pay,
        };
      });
      for (let i = 0; i < payload.length; i += 200) {
        const { error: saveErr } = await supabase.from('attendance_records')
          .upsert(payload.slice(i, i + 200), { onConflict: 'employee_id,date', ignoreDuplicates: !replace });
        if (saveErr) throw new Error(`${saveErr.message} (${i} of ${payload.length} days were saved; it is safe to upload the file again)`);
      }
      await storeRules().catch(() => false);
      onImportComplete(payload.reduce((min, r) => (r.date < min ? r.date : min), payload[0].date));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save attendance.');
      setSaving(false);
    }
  };

  const renderDay = (r: DayRow, name?: string, note?: string) => {
    const locked = r.existing !== undefined && !(replace && r.punches.length > 0);
    return (
      <tr key={r.key} className={r.include ? '' : 'opacity-60'}>
        <td className="px-3 py-1.5">
          <input type="checkbox" aria-label={`Save ${name ?? ''} ${r.date}`} checked={r.include} disabled={locked}
            onChange={e => patchDay(r.key, { include: e.target.checked })} />
        </td>
        {name !== undefined && <td className="px-3 py-1.5 font-semibold">{name}{note && <span className="block font-normal text-[#bd9dff]">{note}</span>}</td>}
        <td className="px-3 py-1.5 whitespace-nowrap">{dayLabel(r.date)}</td>
        <td className="px-3 py-1.5 font-mono text-[#afa7c2]">{r.punches.join('  ') || '—'}</td>
        <td className="px-3 py-1.5 whitespace-nowrap">
          {r.status === 'Absent' ? <span className="text-red-400">Absent</span> : (
            <>
              <input type="time" aria-label="Start" className={inputCls} value={r.start} disabled={locked} onChange={e => patchDay(r.key, { start: e.target.value })} />
              {' – '}
              <input type="time" aria-label="End" className={inputCls} value={r.end} disabled={locked} onChange={e => patchDay(r.key, { end: e.target.value })} />
              {!r.valid && <span className="ml-2 text-red-400">End must be after start</span>}
            </>
          )}
        </td>
        <td className="px-3 py-1.5 text-amber-400">
          {r.existing !== undefined ? <span className="text-[#afa7c2]">Already marked {r.existing}{locked ? ', kept' : ''}</span> : [r.issue && ISSUE_LABEL[r.issue], ...r.notes].filter(Boolean).join(' · ')}
        </td>
      </tr>
    );
  };

  const sum = (rows: DayRow[], f: (r: DayRow) => number) => Math.round(rows.filter(r => r.include).reduce((t, r) => t + f(r), 0) * 100) / 100;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-label="Import punching machine file"
        className="w-full max-w-7xl max-h-[90vh] flex flex-col rounded-2xl border border-[#bd9dff]/10 bg-[#161022] text-[#ebe1fe] shadow-xl">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#4b455c]/20">
          <div>
            <h2 className="text-lg font-bold">Import punching machine file</h2>
            {sheet && <p className="text-xs text-[#afa7c2]">{dayLabel(sheet.from)} to {dayLabel(sheet.to)}</p>}
          </div>
          <button onClick={onClose} disabled={saving} aria-label="Close" className="text-xl text-[#afa7c2] hover:text-white">×</button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-6 text-xs">
          {!sheet && !error && <p className="text-sm text-[#afa7c2]">Reading file…</p>}

          {sheet && days && (
            <>
              <div className="space-y-1 text-[#afa7c2]">
                <p>Times go to the nearest half hour and overtime is rounded down, using each employee&apos;s rules below.</p>
                {quietPicked.length > 0 && <p className="text-amber-400">Few or no punches on {quietPicked.map(dayLabel).join(', ')}. Nobody is marked absent on these days; mark them yourself if people worked.</p>}
                {days.partialDay && <p className="text-amber-400">{dayLabel(days.partialDay)} is left out because the file was printed that day, before it ended.</p>}
              </div>

              <section>
                <div className="flex flex-wrap items-center gap-3 mb-2">
                  <h3 className="text-sm font-bold">Days to mark: {pickedDays.length} of {allDays.length}</h3>
                  <label>From <input type="date" aria-label="From day" className={inputCls} min={allDays[0]} max={allDays[allDays.length - 1]} value={pickedDays[0] ?? ''}
                    onChange={e => pickRange(e.target.value, [e.target.value, pickedDays[pickedDays.length - 1] ?? ''].sort()[1])} /></label>
                  <label>To <input type="date" aria-label="To day" className={inputCls} min={allDays[0]} max={allDays[allDays.length - 1]} value={pickedDays[pickedDays.length - 1] ?? ''}
                    onChange={e => e.target.value && pickRange([e.target.value, pickedDays[0] ?? e.target.value].sort()[0], e.target.value)} /></label>
                  <button className="font-bold text-[#bd9dff]" onClick={() => pickOnly(() => true)}>All</button>
                  <button className="font-bold text-[#bd9dff]" onClick={() => pickOnly(() => false)}>None</button>
                  <button className="font-bold text-[#bd9dff]" onClick={() => pickOnly(d => !isDone(d))}>Only days not done</button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {allDays.map(d => {
                    const on = !skippedDays.has(d);
                    return (
                      <button key={d} aria-pressed={on} aria-label={`${dayLabel(d)}${isDone(d) ? ', already marked' : ''}`} title={`${dayLabel(d)}${isDone(d) ? ' (already marked)' : ''}`}
                        onClick={() => setSkippedDays(prev => { const next = new Set(prev); if (on) next.add(d); else next.delete(d); return next; })}
                        className={`w-9 rounded-lg border py-1 font-bold ${on ? 'bg-[#bd9dff] border-[#bd9dff] text-black' : 'border-[#4b455c]/40 text-[#afa7c2]'}`}>
                        {Number(d.slice(8))}{isDone(d) && '✓'}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-[#afa7c2]">Click a day to add or remove it. ✓ means everyone is already marked that day.</p>
              </section>

              {alreadyMarked > 0 && (
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />
                  {alreadyMarked} entries on these days are already marked and will be kept. Tick to replace them with the machine&apos;s times (changes their pay).
                </label>
              )}

              {mustCheck.length > 0 && (
                <section>
                  <h3 className="text-sm font-bold mb-2">Must check: {mustCheck.filter(o => !o.row.include).length} of {mustCheck.length} not ticked</h3>
                  <p className="text-[#afa7c2] mb-2">Something is unclear in the punches. Correct the times if needed, then tick to save. Unticked days stay as they are now.</p>
                  <div className="overflow-x-auto"><table className="w-full"><tbody>{mustCheck.map(o => renderDay(o.row, o.emp.full_name, o.note))}</tbody></table></div>
                </section>
              )}

              {worthALook.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-sm font-bold">Worth a look: {worthALook.length} days that are not a normal full day</summary>
                  <p className="text-[#afa7c2] my-2">Late, left early or stayed late. These are already ticked and will be saved as shown.</p>
                  <div className="overflow-x-auto"><table className="w-full"><tbody>{worthALook.map(o => renderDay(o.row, o.emp.full_name, o.note))}</tbody></table></div>
                </details>
              )}

              <section>
                <div className="flex flex-wrap items-center gap-3 mb-2">
                  <h3 className="text-sm font-bold">Employee rules</h3>
                  <button onClick={saveRules} className="rounded-lg border border-[#bd9dff]/30 px-3 py-1 font-bold text-[#bd9dff]">Save rules</button>
                  {rulesMessage && <span role="status" className="text-[#afa7c2]">{rulesMessage}</span>}
                </div>
                <label className="flex flex-wrap items-center gap-2 mb-2">
                  <span className="font-bold">Weekly off</span>
                  <select aria-label="Weekly off" className={inputCls} value={weeklyOff ?? ''} onChange={e => setWeeklyOff(e.target.value === '' ? null : Number(e.target.value))}>
                    <option value="">None</option>
                    {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                  </select>
                  <span className="text-[#afa7c2]">&quot;Paid off&quot; is ticked for divisor 30: a full day&apos;s pay without a punch, plus the hours worked if they come in. Divisor 26 is marked absent unless they worked.</span>
                </label>
                <p className="text-[#afa7c2] mb-2">If someone finishes work at 17:00 but punches out around 17:30, set &quot;Usually punches out&quot; to 17:30. That half hour is not counted as overtime.</p>
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="text-[10px] uppercase tracking-wider text-[#afa7c2]">
                      <tr>{['Machine name', 'Employee', 'Shift start', 'Work ends', 'Usually punches out', 'Late allowed (min)', 'Overtime', 'Paid off', 'Note', 'Present', 'Absent', 'Short hrs', 'OT hrs', ''].map((h, i) => <th key={i} className="px-3 py-2">{h}</th>)}</tr>
                    </thead>
                    <tbody className="divide-y divide-[#4b455c]/10">
                      {people.map(p => (
                        <Fragment key={p.key}>
                          <tr>
                            <td className="px-3 py-2 font-semibold">{p.person.name || '(no name)'} <span className="text-[#afa7c2]">#{p.person.no}</span></td>
                            <td className="px-3 py-2">
                              <select aria-label={`Employee for ${p.person.name}`} value={p.settings.employeeId}
                                className={`${inputCls} ${p.emp ? '' : 'border-amber-400/60'}`}
                                onChange={e => {
                                  const emp = employees.find(x => x.id === e.target.value);
                                  const { machine: _machine, ...rules } = dbRules?.get(e.target.value) ?? {
                                    ...DEFAULTS,
                                    shiftStart: emp?.default_start_time?.substring(0, 5) || guessShiftStart(Object.values(p.person.punches)),
                                    machine: '',
                                  };
                                  patchPerson(p.key, { ...rules, employeeId: e.target.value });
                                }}>
                                <option value="">Do not import</option>
                                {employees.map(e => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_id})</option>)}
                              </select>
                            </td>
                            <td className="px-3 py-2"><input type="time" aria-label="Shift start" className={inputCls} value={p.settings.shiftStart} onChange={e => e.target.value && patchPerson(p.key, { shiftStart: e.target.value })} /></td>
                            <td className="px-3 py-2">{p.emp ? shiftEnd(p.settings.shiftStart, Number(p.emp.standard_working_hours) || 8) : '—'}</td>
                            <td className="px-3 py-2"><input type="time" aria-label="Usually punches out" className={inputCls} value={p.settings.usualOut || (p.emp ? shiftEnd(p.settings.shiftStart, Number(p.emp.standard_working_hours) || 8) : '')} onChange={e => patchPerson(p.key, { usualOut: e.target.value })} /></td>
                            <td className="px-3 py-2"><input type="number" aria-label="Late allowed in minutes" min={0} step={5} className={`${inputCls} w-16`} value={p.settings.lateGrace} onChange={e => patchPerson(p.key, { lateGrace: Math.max(0, Number(e.target.value) || 0) })} /></td>
                            <td className="px-3 py-2"><input type="checkbox" aria-label="Gets overtime" checked={p.settings.overtime} onChange={e => patchPerson(p.key, { overtime: e.target.checked })} /></td>
                            <td className="px-3 py-2"><input type="checkbox" aria-label="Paid weekly off" disabled={!p.emp || weeklyOff === null} checked={p.emp ? p.settings.paidOff ?? offDayPaidByDivisor(p.emp) : false} onChange={e => patchPerson(p.key, { paidOff: e.target.checked })} /></td>
                            <td className="px-3 py-2"><input type="text" aria-label="Note" maxLength={200} placeholder="Anything to remember" className={`${inputCls} w-40`} value={p.settings.note} onChange={e => patchPerson(p.key, { note: e.target.value })} /></td>
                            <td className="px-3 py-2">{sum(p.rows, r => (r.status === 'Present' ? 1 : 0))}</td>
                            <td className="px-3 py-2">{sum(p.rows, r => (r.status === 'Absent' ? 1 : 0))}</td>
                            <td className="px-3 py-2 text-red-400">{sum(p.rows, r => r.pay.deduction_hours)}</td>
                            <td className="px-3 py-2 text-emerald-400">{sum(p.rows, r => r.pay.overtime_hours)}</td>
                            <td className="px-3 py-2">{p.emp && <button className="text-[#bd9dff] font-bold" onClick={() => setOpenPerson(openPerson === p.key ? null : p.key)}>{openPerson === p.key ? 'Hide days' : 'See days'}</button>}</td>
                          </tr>
                          {openPerson === p.key && <tr><td colSpan={14} className="bg-black/20 p-2"><table className="w-full"><tbody>{p.rows.map(r => renderDay(r))}</tbody></table></td></tr>}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 px-6 py-4 border-t border-[#4b455c]/20 text-sm">
          {error && <p role="alert" className="mr-auto text-red-400">{error}</p>}
          {duplicate && <p className="mr-auto text-red-400">{duplicate.full_name} is selected for two machine names.</p>}
          <button onClick={onClose} disabled={saving} className="px-4 py-2 text-[#afa7c2] hover:text-white">Cancel</button>
          {sheet && (
            <button onClick={save} disabled={saving || chosen.length === 0 || !!duplicate || invalid}
              className="rounded-xl bg-[#bd9dff] px-4 py-2 font-bold text-black disabled:opacity-40">
              {saving ? 'Saving…' : `Save ${chosen.length} entries`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
