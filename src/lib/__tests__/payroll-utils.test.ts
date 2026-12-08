import { describe, it, expect } from 'vitest';
import { calculateRates, effectiveDivisor, calculateDailyPayroll, computeDayPay, computePaidOffWorked } from '../payroll-utils';

const base = {
  monthly_salary: 26000,
  standard_working_hours: 8,
} as any;

describe('calculateRates salary divisor', () => {
  it('falls back to actual days in month when salary_divisor is null', () => {
    // June 2026 has 30 days -> 26000 / 30 = 866.67
    expect(calculateRates({ ...base, salary_divisor: null }, 6, 2026).dailyWage).toBeCloseTo(866.67, 2);
  });

  it('falls back to actual days in month when salary_divisor is undefined', () => {
    // February 2026 has 28 days -> 26000 / 28 = 928.57
    expect(calculateRates({ ...base }, 2, 2026).dailyWage).toBeCloseTo(928.57, 2);
  });

  it('uses the fixed divisor when set', () => {
    // 26000 / 26 = 1000 regardless of month length
    expect(calculateRates({ ...base, salary_divisor: 26 }, 6, 2026).dailyWage).toBe(1000);
    expect(calculateRates({ ...base, salary_divisor: 26 }, 2, 2026).dailyWage).toBe(1000);
  });

  it('derives hourly rate from the divisor-based daily wage', () => {
    // dailyWage 1000 / 8h = 125
    expect(calculateRates({ ...base, salary_divisor: 26 }, 6, 2026).hourlyRate).toBe(125);
  });
});

describe('effectiveDivisor', () => {
  it('returns the fixed divisor when set', () => {
    expect(effectiveDivisor({ ...base, salary_divisor: 26 }, 6, 2026)).toBe(26);
  });
  it('returns days in month when null', () => {
    expect(effectiveDivisor({ ...base, salary_divisor: null }, 6, 2026)).toBe(30);
  });
});

describe('calculateDailyPayroll scales with divisor', () => {
  it('a full standard day pays salary/divisor', () => {
    const r = calculateDailyPayroll({ ...base, salary_divisor: 26 }, '2026-06-10', '09:00', '17:00');
    expect(r.daily_pay).toBe(1000);
    expect(r.deduction_amount).toBe(0);
    expect(r.overtime_amount).toBe(0);
  });

  it('a short day deducts at the divisor-based hourly rate', () => {
    // worked 4h of 8h standard -> deduction 4h * 125 = 500
    const r = calculateDailyPayroll({ ...base, salary_divisor: 26 }, '2026-06-10', '09:00', '13:00');
    expect(r.deduction_amount).toBe(500);
  });

  it('applies the employee overtime multiplier to extra hours', () => {
    // 10h of 8h -> 2h OT * 125 * 1.5 = 375
    const r = calculateDailyPayroll({ ...base, salary_divisor: 26, overtime_multiplier: 1.5 }, '2026-06-10', '09:00', '19:00');
    expect(r.overtime_hours).toBe(2);
    expect(r.overtime_amount).toBe(375);
  });
});

describe('computeDayPay', () => {
  const day = { dailyWage: 1000, standardHours: 8 };

  it('pays overtime for hours beyond standard at 1x by default', () => {
    const r = computeDayPay({ ...day, status: 'Present', workedHours: 10 });
    expect(r.daily_pay).toBe(1000);
    expect(r.overtime_hours).toBe(2);
    expect(r.overtime_amount).toBe(250);
    expect(r.deduction_amount).toBe(0);
  });

  it('uses the overtime multiplier', () => {
    const r = computeDayPay({ ...day, status: 'Present', workedHours: 9, overtimeMultiplier: 2 });
    expect(r.overtime_amount).toBe(250);
  });

  it('treats a missing or zero multiplier as 1x', () => {
    expect(computeDayPay({ ...day, status: 'Present', workedHours: 9, overtimeMultiplier: null }).overtime_amount).toBe(125);
    expect(computeDayPay({ ...day, status: 'Present', workedHours: 9, overtimeMultiplier: 0 }).overtime_amount).toBe(125);
  });

  it('deducts short hours and gives no overtime', () => {
    const r = computeDayPay({ ...day, status: 'Present', workedHours: 6 });
    expect(r.daily_pay).toBe(750);
    expect(r.deduction_hours).toBe(2);
    expect(r.deduction_amount).toBe(250);
    expect(r.overtime_amount).toBe(0);
  });

  it('half day pays half and never earns overtime', () => {
    const r = computeDayPay({ ...day, status: 'Half Day', workedHours: 4 });
    expect(r.daily_pay).toBe(500);
    expect(r.deduction_amount).toBe(500);
    expect(r.overtime_amount).toBe(0);
  });

  it('absent records nothing', () => {
    const r = computeDayPay({ ...day, status: 'Absent', workedHours: 0 });
    expect(r).toEqual({ worked_hours: 0, daily_pay: 0, overtime_hours: 0, overtime_amount: 0, deduction_hours: 0, deduction_amount: 0 });
  });
});

describe('computePaidOffWorked', () => {
  const day = { dailyWage: 1000, standardHours: 8, overtimeMultiplier: 2 };
  it('adds a second day of pay for a full day worked', () => {
    expect(computePaidOffWorked({ ...day, workedHours: 8 })).toMatchObject({ daily_pay: 1000, overtime_amount: 1000, deduction_amount: 0 });
  });
  it('pays a short day by the hour, without cutting the paid off', () => {
    expect(computePaidOffWorked({ ...day, workedHours: 4 })).toMatchObject({ daily_pay: 1000, overtime_amount: 500, deduction_amount: 0 });
  });
  it('uses the overtime multiplier only beyond standard hours', () => {
    expect(computePaidOffWorked({ ...day, workedHours: 10 }).overtime_amount).toBe(1500);
  });
});
