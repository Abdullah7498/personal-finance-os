/**
 * Strict Gregorian ISO-8601 calendar date validation (YYYY-MM-DD).
 * Prevents impossible dates (e.g. 2026-02-30, 2025-02-29) from entering SQLite or Postgres.
 */

const ISO_LOCAL_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function isValidIsoLocalDate(date: string): boolean {
  const match = ISO_LOCAL_DATE_REGEX.exec(date);
  if (!match) {
    return false;
  }

  const year = parseInt(match[1]!, 10);
  const month = parseInt(match[2]!, 10);
  const day = parseInt(match[3]!, 10);

  if (month < 1 || month > 12 || day < 1) {
    return false;
  }

  const maxDay = month === 2 && isGregorianLeapYear(year) ? 29 : DAYS_IN_MONTH[month]!;
  return day <= maxDay;
}
