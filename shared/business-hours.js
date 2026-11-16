// shared/business-hours.js
// The working week the service times are measured in: Monday to Friday, 9 am
// to 5 pm at the office (Cambridge, Ontario). A ticket that arrives on Friday
// evening and is answered first thing on Monday took the team minutes, not a
// weekend, so resolution and waiting count only these hours. Holidays are not
// known here: they count as working days.
//
// Imported by the server and by the client (the inbox's live wait timer), so
// the dashboard, the PIM and the inbox cannot disagree about the schedule.

const HOUR = 3600000;
const DAY = 24 * HOUR;

const TIME_ZONE = "America/Toronto";
const OPEN = 9 * HOUR;
const CLOSE = 17 * HOUR;
const WORK_DAYS = 5; // Monday to Friday

/** The schedule in words, for the labels that say what the hours are. */
export const BUSINESS_HOURS_LABEL = "Mon–Fri 9–5 ET";

const clock = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, hourCycle: "h23",
  year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric",
});

// How far the office clock is from UTC, per UTC hour. The clocks only change
// on the hour, so one lookup per hour is exact, and it spares re-formatting
// the same few thousand dates each time a period is aggregated.
const offsets = new Map();
function offsetAt(t) {
  const hour = Math.floor(t / HOUR);
  let off = offsets.get(hour);
  if (off === undefined) {
    const at = hour * HOUR;
    const p = {};
    for (const { type, value } of clock.formatToParts(at)) p[type] = Number(value);
    off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at;
    offsets.set(hour, off);
  }
  return off;
}

// Working ms from a fixed Monday (5 Jan 1970) up to `w`, an instant read on
// the office clock. Counting on that clock is exact because it only changes at
// 2 am on a Sunday, never inside the working day.
function worked(w) {
  const days = Math.floor(w / DAY) - 4; // 1 Jan 1970 was a Thursday
  const weeks = Math.floor(days / 7);
  const dow = days - weeks * 7; // 0 = Monday
  const today = dow < WORK_DAYS ? Math.min(Math.max((w % DAY) - OPEN, 0), CLOSE - OPEN) : 0;
  return (weeks * WORK_DAYS + Math.min(dow, WORK_DAYS)) * (CLOSE - OPEN) + today;
}

/** Working time between two instants, in ms; null when one is missing or they are out of order. */
export function businessMs(from, to) {
  if (from == null || to == null) return null;
  const a = new Date(from).getTime();
  const b = new Date(to).getTime();
  if (!(b >= a)) return null;
  return worked(b + offsetAt(b)) - worked(a + offsetAt(a));
}
