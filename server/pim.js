// server/pim.js
// What the PIM's EOS ScoreCard (its Operations tab) asks WeCare for: the
// customer-care totals of a week. Totals only — no ticket, subject, name or
// address leaves this app through here.
//
// The rules are the dashboard's (server/dashboard.js), so the PIM shows what
// this app shows:
//   · a ticket counts once its status is a closed one ("Closed", "Closed
//     Wayfair", "Closed Best Buy") and it is not an automated notification;
//   · resolution is creation → closing, in working hours (Monday to Friday,
//     9 to 5 Eastern — shared/business-hours.js; nights and weekends do not
//     count, holidays do);
//   · satisfaction is the share of the survey's answers rating 4 or 5 of 5.
// The PIM names the days itself (its weeks run Sunday to Saturday, Eastern
// time): each range is [from, to) in ISO instants.

import { supabase } from "./supabase.js";
import { businessMs } from "../shared/business-hours.js";

const MAX_RANGES = 30;
const HOUR = 3600000;

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

/** "from_to,from_to" (ISO instants) → [{ from, to }], or an error saying what is wrong. */
export function parseRanges(text) {
  const parts = String(text || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw bad("ranges is required: from_to,from_to (ISO instants)");
  if (parts.length > MAX_RANGES) throw bad(`at most ${MAX_RANGES} ranges`);
  return parts.map((p) => {
    const [a, b] = p.split("_");
    const from = new Date(a);
    const to = new Date(b);
    if (!a || !b || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw bad(`not a range: ${p}`);
    return { from, to };
  });
}

// Every row of a query: the API returns at most 1,000 at a time.
async function all(build) {
  const out = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await build().range(off, off + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/**
 * Per range: the tickets closed in it and their average resolution, and the
 * survey answers given in it. `db` is the Supabase client (the tests pass
 * their own).
 */
export async function scorecardTotals(ranges, db = supabase) {
  if (!db) throw new Error("Supabase is not configured");
  const min = new Date(Math.min(...ranges.map((r) => r.from.getTime()))).toISOString();
  const max = new Date(Math.max(...ranges.map((r) => r.to.getTime()))).toISOString();
  const tickets = await all(() => db
    .from("tickets")
    .select("created_time,closed_time,category")
    .ilike("status", "%closed%")
    .not("closed_time", "is", null)
    .gte("closed_time", min)
    .lt("closed_time", max)
    .order("closed_time")
    .order("id"));
  const answers = await all(() => db
    .from("surveys")
    .select("answered_at,satisfaction")
    .not("answered_at", "is", null)
    .gte("answered_at", min)
    .lt("answered_at", max)
    .order("answered_at")
    .order("token"));
  const inside = (iso, r) => { const t = new Date(iso).getTime(); return t >= r.from.getTime() && t < r.to.getTime(); };
  return ranges.map((r) => {
    const closed = tickets.filter((t) => t.category !== "notification" && inside(t.closed_time, r));
    const hours = closed
      .map((t) => businessMs(t.created_time, t.closed_time))
      .filter((ms) => ms != null)
      .map((ms) => ms / HOUR);
    const rated = answers.filter((a) => a.satisfaction != null && inside(a.answered_at, r));
    const satisfied = rated.filter((a) => a.satisfaction >= 4).length;
    return {
      from: r.from.toISOString(),
      to: r.to.toISOString(),
      ticketsClosed: closed.length,
      avgResolutionHours: hours.length ? Math.round((hours.reduce((s, h) => s + h, 0) / hours.length) * 100) / 100 : null,
      resolvedSample: hours.length,
      surveysAnswered: rated.length,
      satisfied,
      satisfactionRate: rated.length ? Math.round((satisfied / rated.length) * 10000) / 10000 : null,
    };
  });
}
