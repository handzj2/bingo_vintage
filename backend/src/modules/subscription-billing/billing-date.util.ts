/**
 * Kampala-aware billing date helpers.
 * Due date of the 12th means the client has until end-of-day Kampala on the 12th.
 * With zero grace, suspension begins immediately after that instant.
 */

import { endOfKampalaDay, startOfKampalaDay, kampalaDateString } from '../../common/utils/kampala-time';
import { SubscriptionFrequency } from './entities/organisation-subscription.entity';

const KAMPALA_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Parse YYYY-MM-DD as a Kampala calendar date (noon UTC to avoid edge cases). */
export function parseDateOnly(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}

export function toDateOnlyString(d: Date): string {
  return kampalaDateString(d);
}

/**
 * Clamp day-of-month to the last valid day of the given year/month (1-based month).
 */
export function clampDayOfMonth(year: number, month1: number, day: number): number {
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  return Math.min(Math.max(1, day), lastDay);
}

/**
 * Build a due date (YYYY-MM-DD) for a given year, month (1-based) and preferred day.
 */
export function dueDateForYearMonth(year: number, month1: number, preferredDay: number): string {
  const day = clampDayOfMonth(year, month1, preferredDay);
  const m = String(month1).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}`;
}

/**
 * Compute the next due date after `fromDate` (exclusive of fromDate itself when matching).
 * Handles monthly/quarterly/semi-annual/annual/custom and month-length clamping.
 */
export function computeNextDueDate(
  fromDateStr: string,
  frequency: SubscriptionFrequency,
  recurringDueDay: number,
  customPeriodDays?: number | null,
): string {
  const from = parseDateOnly(fromDateStr);
  let y = from.getUTCFullYear();
  let m = from.getUTCMonth() + 1; // 1-based

  const addMonths = (months: number) => {
    m += months;
    while (m > 12) {
      m -= 12;
      y += 1;
    }
    while (m < 1) {
      m += 12;
      y -= 1;
    }
  };

  switch (frequency) {
    case 'MONTHLY':
      addMonths(1);
      return dueDateForYearMonth(y, m, recurringDueDay);
    case 'QUARTERLY':
      addMonths(3);
      return dueDateForYearMonth(y, m, recurringDueDay);
    case 'SEMI_ANNUAL':
      addMonths(6);
      return dueDateForYearMonth(y, m, recurringDueDay);
    case 'ANNUAL':
      addMonths(12);
      return dueDateForYearMonth(y, m, recurringDueDay);
    case 'CUSTOM': {
      const days = customPeriodDays && customPeriodDays > 0 ? customPeriodDays : 30;
      const next = new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
      return toDateOnlyString(next);
    }
    default:
      addMonths(1);
      return dueDateForYearMonth(y, m, recurringDueDay);
  }
}

/**
 * End-of-day Kampala instant for a YYYY-MM-DD due date.
 */
export function dueDeadlineInstant(dueDateStr: string): Date {
  return endOfKampalaDay(parseDateOnly(dueDateStr));
}

/**
 * Grace end = end of (due_date + grace_period_days) in Kampala.
 * grace=0 → same as due deadline.
 */
export function graceEndsInstant(dueDateStr: string, gracePeriodDays: number): Date {
  if (!gracePeriodDays || gracePeriodDays <= 0) {
    return dueDeadlineInstant(dueDateStr);
  }
  const due = parseDateOnly(dueDateStr);
  const withGrace = new Date(due.getTime() + gracePeriodDays * 24 * 60 * 60 * 1000);
  return endOfKampalaDay(withGrace);
}

/**
 * Live countdown in whole seconds remaining until grace end (or due if grace=0).
 * Negative means already past.
 */
export function countdownSeconds(graceEndsAt: Date | null | undefined, now: Date = new Date()): number | null {
  if (!graceEndsAt) return null;
  return Math.floor((graceEndsAt.getTime() - now.getTime()) / 1000);
}

/**
 * Human-readable countdown string for UI.
 */
export function formatCountdown(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds <= 0) return 'Overdue';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * Period end date for a given due date and frequency (roughly one period before next).
 */
export function periodBounds(
  dueDateStr: string,
  frequency: SubscriptionFrequency,
  recurringDueDay: number,
  customPeriodDays?: number | null,
): { periodStart: string; periodEnd: string } {
  // period ends on due date; start is previous period's due + 1 day (approx)
  const prevDue = (() => {
    const d = parseDateOnly(dueDateStr);
    let y = d.getUTCFullYear();
    let m = d.getUTCMonth() + 1;
    const subMonths = (n: number) => {
      m -= n;
      while (m < 1) {
        m += 12;
        y -= 1;
      }
    };
    switch (frequency) {
      case 'MONTHLY':
        subMonths(1);
        break;
      case 'QUARTERLY':
        subMonths(3);
        break;
      case 'SEMI_ANNUAL':
        subMonths(6);
        break;
      case 'ANNUAL':
        subMonths(12);
        break;
      case 'CUSTOM': {
        const days = customPeriodDays && customPeriodDays > 0 ? customPeriodDays : 30;
        const prev = new Date(d.getTime() - days * 24 * 60 * 60 * 1000);
        return toDateOnlyString(prev);
      }
      default:
        subMonths(1);
    }
    return dueDateForYearMonth(y, m, recurringDueDay);
  })();

  // period starts day after previous due
  const prev = parseDateOnly(prevDue);
  const start = new Date(prev.getTime() + 24 * 60 * 60 * 1000);
  return {
    periodStart: toDateOnlyString(start),
    periodEnd: dueDateStr,
  };
}
