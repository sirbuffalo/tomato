import { formatTime } from '../translog/leaf';

/** `YYYY-MM-DD` (UTC) of a Unix time, with no `Date` (the Clock seam is the only source of time). */
export function isoDate(unixSeconds: number): string {
  return formatTime(unixSeconds).slice(0, 10);
}
