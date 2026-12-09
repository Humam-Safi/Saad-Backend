import { z } from 'zod';

// Syria uses UTC+3 all year. Reports group days by the store's local time.
export const STORE_OFFSET_HOURS = Number(process.env.STORE_UTC_OFFSET_HOURS ?? 3);
const offsetStr = () => {
  const sign = STORE_OFFSET_HOURS < 0 ? '-' : '+';
  const abs = Math.abs(STORE_OFFSET_HOURS);
  return `${sign}${String(Math.floor(abs)).padStart(2, '0')}:${String(Math.round((abs % 1) * 60)).padStart(2, '0')}`;
};

/** Today's date (YYYY-MM-DD) in the store's time zone. */
export function storeToday(shiftDays = 0) {
  const d = new Date(Date.now() + STORE_OFFSET_HOURS * 3600_000 + shiftDays * 86400_000);
  return d.toISOString().slice(0, 10);
}

export const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'التاريخ بصيغة YYYY-MM-DD');

/** Converts an inclusive [from, to] date range into UTC instants: [start, endExclusive). */
export function rangeToInstants(from, to) {
  const start = new Date(`${from}T00:00:00${offsetStr()}`);
  const end = new Date(new Date(`${to}T00:00:00${offsetStr()}`).getTime() + 86400_000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('Invalid date range');
  return { start: start.toISOString(), end: end.toISOString() };
}

/** SQL expression turning a timestamptz column into the store-local date. */
export const localDateSql = (col) => `((${col} AT TIME ZONE 'UTC') + interval '${STORE_OFFSET_HOURS} hours')::date`;

/** Default period = current month so far. */
export function resolveRange({ from, to }) {
  const today = storeToday();
  const f = from || `${today.slice(0, 8)}01`;
  const t = to || today;
  return f <= t ? { from: f, to: t } : { from: t, to: f };
}

export function previousRange({ from, to }) {
  const days = Math.round((new Date(to) - new Date(from)) / 86400_000) + 1;
  const prevTo = new Date(new Date(from).getTime() - 86400_000);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * 86400_000);
  return { from: prevFrom.toISOString().slice(0, 10), to: prevTo.toISOString().slice(0, 10) };
}
