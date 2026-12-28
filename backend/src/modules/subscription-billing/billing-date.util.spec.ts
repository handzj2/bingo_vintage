import {
  clampDayOfMonth,
  dueDateForYearMonth,
  computeNextDueDate,
  graceEndsInstant,
  dueDeadlineInstant,
  formatCountdown,
  countdownSeconds,
} from './billing-date.util';

describe('billing-date.util', () => {
  it('clamps day 31 in February (non-leap)', () => {
    expect(clampDayOfMonth(2025, 2, 31)).toBe(28);
  });

  it('clamps day 31 in February (leap)', () => {
    expect(clampDayOfMonth(2024, 2, 31)).toBe(29);
  });

  it('builds due date for month', () => {
    expect(dueDateForYearMonth(2026, 1, 12)).toBe('2026-01-12');
    expect(dueDateForYearMonth(2026, 2, 31)).toBe('2026-02-28');
  });

  it('computes monthly next due', () => {
    expect(computeNextDueDate('2026-01-12', 'MONTHLY', 12)).toBe('2026-02-12');
  });

  it('computes quarterly next due', () => {
    expect(computeNextDueDate('2026-01-12', 'QUARTERLY', 12)).toBe('2026-04-12');
  });

  it('handles month-end transition Jan 31 → Feb', () => {
    expect(computeNextDueDate('2026-01-31', 'MONTHLY', 31)).toBe('2026-02-28');
  });

  it('grace 0 ends at due end-of-day', () => {
    const due = dueDeadlineInstant('2026-01-12');
    const grace = graceEndsInstant('2026-01-12', 0);
    expect(grace.getTime()).toBe(due.getTime());
  });

  it('formatCountdown shows Overdue for past', () => {
    expect(formatCountdown(-10)).toBe('Overdue');
    expect(formatCountdown(null)).toBe('—');
  });

  it('countdownSeconds negative when past', () => {
    const past = new Date(Date.now() - 60_000);
    expect(countdownSeconds(past)!).toBeLessThan(0);
  });
});
