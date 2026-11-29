/** Calendar-day expiry helpers for Europe/Brussels (no extra date libs). */

export const SURPLUS_TZ = "Europe/Brussels";
export const EXPIRING_SOON_DAYS = 30;

const ymdFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: SURPLUS_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** YYYY-MM-DD in Europe/Brussels for an instant. */
export const toBrusselsYmd = (date: Date): string => ymdFormatter.format(date);

/** Last millisecond of the Brussels calendar day that contains `date`. */
export const endOfBrusselsDay = (date: Date): Date => {
  const ymd = toBrusselsYmd(date);
  let lo = Date.parse(`${ymd}T00:00:00.000Z`) - 12 * 3_600_000;
  let hi = Date.parse(`${ymd}T00:00:00.000Z`) + 36 * 3_600_000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (toBrusselsYmd(new Date(mid)) === ymd) lo = mid;
    else hi = mid;
  }
  return new Date(lo);
};

/** True when the product's Brussels calendar day has fully ended. */
export const isPastBrusselsExpiry = (
  expiresAt: Date | null | undefined,
  now = new Date(),
): boolean => {
  if (!expiresAt) return false;
  return now.getTime() > endOfBrusselsDay(expiresAt).getTime();
};

/** Whole calendar days from today (Brussels) to expiry day; 0 = today. */
export const daysUntilBrusselsExpiry = (
  expiresAt: Date | null | undefined,
  now = new Date(),
): number | null => {
  if (!expiresAt) return null;
  const today = toBrusselsYmd(now);
  const target = toBrusselsYmd(expiresAt);
  const [ty, tm, td] = today.split("-").map(Number);
  const [ey, em, ed] = target.split("-").map(Number);
  const start = Date.UTC(ty, tm - 1, td);
  const end = Date.UTC(ey, em - 1, ed);
  return Math.round((end - start) / 86_400_000);
};

export const expiryLabelFor = (daysUntil: number | null): string | null => {
  if (daysUntil === null) return null;
  if (daysUntil < 0) return "Expired";
  if (daysUntil === 0) return "Expires today";
  if (daysUntil === 1) return "Expires in 1 day";
  return `Expires in ${daysUntil} days`;
};

export const isExpiringSoon = (daysUntil: number | null): boolean =>
  daysUntil !== null && daysUntil >= 0 && daysUntil <= EXPIRING_SOON_DAYS;

/**
 * Normalize client expiry to a Date for storage.
 * Date-only strings are treated as noon UTC on that calendar day
 * (stable YMD in Brussels for CET/CEST).
 */
export const parseExpiresAtInput = (value: Date | string): Date => {
  if (value instanceof Date) return value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T12:00:00.000Z`);
  }
  return new Date(value);
};
