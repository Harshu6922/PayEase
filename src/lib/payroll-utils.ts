import { Employee } from "@/types";
import { getDaysInMonth, parse, differenceInMinutes } from "date-fns";

/**
 * Rounds a number to exactly 2 decimal places.
 */
function round2(num: number): number {
  return Math.round(num * 100) / 100;
}

/**
 * Returns the divisor used to convert monthly salary into a daily wage.
 * When the employee has a fixed `salary_divisor` (e.g. 26) it is used as-is;
 * otherwise we fall back to the actual number of days in the month.
 */
export function effectiveDivisor(employee: Employee, month: number, year: number): number {
  return employee.salary_divisor ?? getDaysInMonth(new Date(year, month - 1));
}

/**
 * Calculates standard rates for the employee for a given month and year.
 */
export function calculateRates(employee: Employee, month: number, year: number) {
  // Ensure we use Date considering month is 1-12
  const divisor = effectiveDivisor(employee, month, year);
  const dailyWage = round2(employee.monthly_salary / divisor);
  const hourlyRate = round2(dailyWage / employee.standard_working_hours);

  return { dailyWage, hourlyRate };
}

/**
 * Calculates exact daily payroll details based on times and standard rates.
 */
export function calculateDailyPayroll(
  employee: Employee,
  dateString: string,
  startTimeStr: string,
  endTimeStr: string
) {
  // Extract year and month from YYYY-MM-DD
  const [yearStr, monthStr] = dateString.split("-");
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);

  const { dailyWage, hourlyRate } = calculateRates(employee, month, year);

  // Parse times
  const baseDate = new Date();
  const start = parse(startTimeStr, "HH:mm", baseDate);
  const end = parse(endTimeStr, "HH:mm", baseDate);

  let minutesWorked = differenceInMinutes(end, start);
  if (minutesWorked < 0) {
    // Handling night shift logic across midnight if needed
    minutesWorked += 24 * 60;
  }
  
  const workedHours = round2(minutesWorked / 60);
  const dailyPay = round2(workedHours * hourlyRate);

  let overtimeHours = 0;
  let overtimeAmount = 0;
  let deductionHours = 0;
  let deductionAmount = 0;

  if (workedHours > employee.standard_working_hours) {
    overtimeHours = round2(workedHours - employee.standard_working_hours);
    overtimeAmount = round2(overtimeHours * hourlyRate * overtimeMultiplier(employee.overtime_multiplier));
  } else if (workedHours < employee.standard_working_hours) {
    deductionHours = round2(employee.standard_working_hours - workedHours);
    deductionAmount = round2(deductionHours * hourlyRate);
  }

  return {
    daily_wage: dailyWage,
    hourly_rate: hourlyRate,
    worked_hours: workedHours,
    daily_pay: dailyPay,
    overtime_hours: overtimeHours,
    overtime_amount: overtimeAmount,
    deduction_hours: deductionHours,
    deduction_amount: deductionAmount,
  };
}

function overtimeMultiplier(value: number | null | undefined): number {
  const m = Number(value);
  return m > 0 ? m : 1;
}

/**
 * Pay, overtime and deduction for one attendance day. `daily_pay` never exceeds
 * the daily wage; hours beyond standard are paid separately as overtime at
 * hourly rate × the employee's overtime multiplier (1× when unset).
 * Absent days record nothing: they're already excluded from earnings by
 * per-day × days-worked, so a deduction would double-count the absence.
 */
export function computeDayPay(opts: {
  status: string;
  dailyWage: number;
  standardHours: number;
  workedHours: number;
  overtimeMultiplier?: number | null;
}) {
  const { status, dailyWage, standardHours } = opts;
  if (status === "Absent") {
    return { worked_hours: 0, daily_pay: 0, overtime_hours: 0, overtime_amount: 0, deduction_hours: 0, deduction_amount: 0 };
  }

  const hourlyRate = dailyWage / standardHours;
  if (status === "Half Day") {
    const half = standardHours / 2;
    return {
      worked_hours: half,
      daily_pay: dailyWage / 2,
      overtime_hours: 0,
      overtime_amount: 0,
      deduction_hours: half,
      deduction_amount: dailyWage / 2,
    };
  }

  const worked = opts.workedHours;
  const shortHours = Math.max(0, standardHours - worked);
  const extraHours = Math.max(0, worked - standardHours);
  const dailyPay = dailyWage - shortHours * hourlyRate;
  return {
    worked_hours: worked,
    daily_pay: dailyPay,
    overtime_hours: round2(extraHours),
    overtime_amount: round2(extraHours * hourlyRate * overtimeMultiplier(opts.overtimeMultiplier)),
    deduction_hours: shortHours,
    deduction_amount: dailyWage - dailyPay,
  };
}

/**
 * Pay for working on a weekly off that is already paid: the full day's wage for
 * the off, plus every hour worked. The extra is stored as overtime because a
 * date holds one attendance row and payroll adds overtime on top of the day.
 */
export function computePaidOffWorked(opts: {
  dailyWage: number;
  standardHours: number;
  workedHours: number;
  overtimeMultiplier?: number | null;
}) {
  const { dailyWage, standardHours, workedHours } = opts;
  const normal = Math.min(workedHours, standardHours);
  const extra = workedHours - normal;
  return {
    worked_hours: workedHours,
    daily_pay: dailyWage,
    overtime_hours: round2(workedHours),
    overtime_amount: round2((dailyWage / standardHours) * (normal + extra * overtimeMultiplier(opts.overtimeMultiplier))),
    deduction_hours: 0,
    deduction_amount: 0,
  };
}

/**
 * Formats amount into INR format (e.g. ₹ 1,50,000.00)
 */
export function formatINR(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
  }).format(amount);
}
