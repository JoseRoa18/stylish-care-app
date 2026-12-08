// server/odoo-sync.js
// What happens in Odoo that Odoo does not tell Care. Its webhook announces a
// NEW ticket and nothing else, so three things are asked for here:
//
//   · an email that came in on a ticket Odoo already had: a customer's answer,
//     or one writing again on their own email. Care asks which emails came in
//     after the last one it saw. On a ticket kept in Odoo ("odoo:<n>") the
//     email is already where Care reads it, so the ticket is only put back in
//     front of the team, as a reply by email does to a Zoho ticket. On a
//     ticket whose copy is in Zoho the email itself is passed on to that copy
//     (odoo.js, receiveOdooEmail) — it would otherwise stay in Odoo unseen;
//   · a new ticket the webhook never delivered. Odoo's webhook gives up after a
//     second and does not try again, so a recent ticket with no line in
//     odoo_inbound is taken in here as if its webhook had just arrived;
//   · what someone did in Odoo itself to a ticket kept there: one closed there
//     is closed here, one archived or deleted there leaves the list.
//
// And one thing goes the other way: where the stage of a ticket in Odoo no
// longer says what Care says of the ticket, Odoo is told (odoo-stages.js).
//
// It runs with the inbox's own refresh (maybeSync) whenever Care can read
// Odoo, whether new tickets are kept there (ODOO_DESK) or still go to Zoho.

import { supabase } from "./supabase.js";
import * as odooDesk from "./odoo-desk.js";
import * as careDesk from "./desk.js";
import { receiveOdooTicket, receiveOdooEmail } from "./odoo.js";
import { upsertTickets, removeTicketRow } from "./tickets-sync.js";
import { matchStages } from "./odoo-stages.js";

const STATE_KEY = "odoo_sync"; // app_state: { lastMessageId }
const LOOK_BACK_MS = 3 * 24 * 3600_000; // how far back a missed ticket is looked for
const SETTLE_MS = 3 * 60_000; // a ticket this new may still be in the webhook's hands
const CLAIM_MS = 3 * 60_000; // an email nobody finished passing on within this long is taken over
const RECONCILE_MS = 10 * 60_000;
const WORKING = /^(open|escalated)$/i;
const isKeptInOdoo = (careTicketId) => /^odoo:\d+$/.test(String(careTicketId || ""));

const at = (t) => (t ? new Date(t).getTime() : 0);
const check = ({ data, error }) => {
  if (error) throw new Error(error.message);
  return data;
};

// ── a customer's answer ──────────────────────────────────────
async function readCursor(db) {
  const row = check(await db.from("app_state").select("value").eq("key", STATE_KEY).maybeSingle());
  const n = row?.value?.lastMessageId;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function writeCursor(db, lastMessageId) {
  check(await db.from("app_state").upsert({ key: STATE_KEY, value: { lastMessageId }, updated_at: new Date().toISOString() }));
}

// One email is passed on once, whichever instance of Care sees it first: a
// line in app_state, taken before the work and marked done after it. A line
// nobody finished belongs to a call that died, and is taken over.
const mailKey = (id) => `odoo_mail:${id}`;

async function claimEmail(db, id, now) {
  const mine = { at: new Date(now).toISOString() };
  const { error } = await db.from("app_state").insert({ key: mailKey(id), value: mine, updated_at: mine.at });
  if (!error) return "mine";
  if (error.code !== "23505") throw new Error(error.message);
  const row = check(await db.from("app_state").select("value").eq("key", mailKey(id)).maybeSingle());
  if (row?.value?.done) return "done";
  if (!row || now - at(row.value?.at) < CLAIM_MS) return "busy";
  // only if it is still exactly as we read it, so two late callers cannot both take it
  const took = check(await db.from("app_state").update({ value: mine, updated_at: mine.at }).eq("key", mailKey(id)).eq("value->>at", String(row.value?.at ?? "")).select("key"));
  return took?.length ? "mine" : "busy";
}

// → "joined" | "gone" (Odoo no longer has the email) | "done" | "busy".
// Throws when it could not be passed on: the claim is given back first, so the
// next look tries again.
async function passOn(m, careTicketId, { db, od, join, now }) {
  const claim = await claimEmail(db, m.id, now);
  if (claim !== "mine") return claim;
  let mail;
  try {
    mail = await od.readOdooEmail(m.id);
    if (mail) await join(mail, careTicketId, { db });
  } catch (e) {
    await db.from("app_state").delete().eq("key", mailKey(m.id));
    throw e;
  }
  const done = { at: new Date(now).toISOString(), done: true, ticket: careTicketId };
  const { error } = await db.from("app_state").update({ value: done, updated_at: done.at }).eq("key", mailKey(m.id));
  if (error) console.error(`[odoo] ticket ${m.odooId}: a later email was passed on, but that could not be recorded (${error.message})`);
  return mail ? "joined" : "gone";
}

/**
 * The emails that came in on tickets Odoo already had, since the last one
 * seen. Where the ticket is kept in Odoo, its row gets the time of the answer,
 * and a ticket that was waiting or closed is opened again — unless something
 * was done to it in Care after the answer came in, which means the team has
 * already seen it. Where the ticket's copy is in Zoho, the email is passed on
 * to that copy. An email that cannot be dealt with yet holds the starting
 * point where it is, so the next look comes back to it.
 */
export async function followAnswers({ db = supabase, od = odooDesk, desk = careDesk, join = receiveOdooEmail, now = Date.now() } = {}) {
  const cursor = await readCursor(db);
  if (cursor === null) {
    // the first time: what Odoo already holds is not news
    await writeCursor(db, await od.lastOdooMessageId());
    return { answers: 0 };
  }
  const emails = await od.odooEmailsAfter(cursor);
  if (!emails.length) return { answers: 0 };
  // the email a ticket was opened with is the ticket itself, not an answer to it
  const incoming = emails.filter((m) => m.incoming && !m.first);
  const latest = new Map(); // the customer's newest email on each ticket
  for (const m of incoming) latest.set(m.ticketId, m);
  let answers = 0;
  const listed = new Set();
  if (latest.size) {
    // a ticket Care does not list (it has a copy in Zoho, or is not in yet) has no row here
    const rows = check(await db.from("tickets").select("id,status,modified_time").in("id", [...latest.keys()]));
    for (const row of rows || []) {
      listed.add(row.id);
      const mail = latest.get(row.id);
      const patch = { customer_response_time: mail.time, synced_at: new Date().toISOString() };
      if (at(mail.time) > at(row.modified_time)) {
        patch.modified_time = mail.time;
        if (!WORKING.test(row.status || "")) {
          try {
            await desk.updateTicketStatus(row.id, "Open");
            Object.assign(patch, { status: "Open", closed_time: null });
          } catch (e) {
            // a ticket that is gone from Odoo is the reconcile's to drop; anything
            // else is tried again next time, since the cursor has not moved
            if (e.status !== 404) throw e;
          }
        }
      }
      check(await db.from("tickets").update(patch).eq("id", row.id));
      answers++;
    }
  }

  // the rest came in on tickets Care does not read in Odoo: passed on, oldest first
  const elsewhere = incoming.filter((m) => !listed.has(m.ticketId));
  let reached = emails[emails.length - 1].id;
  let failed = null;
  if (elsewhere.length) {
    const ledger = check(await db.from("odoo_inbound").select("odoo_ticket_id,care_ticket_id").in("odoo_ticket_id", [...new Set(elsewhere.map((m) => m.odooId))]));
    const copy = new Map((ledger || []).filter((r) => r.care_ticket_id).map((r) => [Number(r.odoo_ticket_id), r.care_ticket_id]));
    for (const m of elsewhere) {
      const careTicketId = copy.get(m.odooId);
      let state;
      if (!careTicketId) {
        // Care has no copy of the ticket: one just made may still be on its way in
        state = now - at(m.time) < SETTLE_MS ? "busy" : "unknown";
        if (state === "unknown") console.error(`[odoo] ticket ${m.odooId}: an email came in on it, but Care has no copy of that ticket to add it to`);
      } else if (isKeptInOdoo(careTicketId)) {
        state = "kept"; // not in the list yet, or gone from it: the email is in Odoo, where the ticket is read
      } else {
        try { state = await passOn(m, careTicketId, { db, od, join, now }); } catch (e) { failed = e; }
      }
      if (failed || state === "busy") { reached = m.id - 1; break; }
      if (state === "joined") answers++;
    }
  }
  await writeCursor(db, reached);
  if (failed) throw failed;
  return { answers };
}

// ── a ticket the webhook never delivered ─────────────────────
export async function adoptMissed({ db = supabase, od = odooDesk, receive = receiveOdooTicket, now = Date.now() } = {}) {
  const recent = await od.odooTicketsSince(new Date(now - LOOK_BACK_MS).toISOString());
  const due = recent.filter((t) => now - at(t.createdTime) > SETTLE_MS);
  if (!due.length) return { adopted: 0 };
  const rows = check(await db.from("odoo_inbound").select("odoo_ticket_id,care_ticket_id,received_at").in("odoo_ticket_id", due.map((t) => t.odooId)));
  // handled, or claimed a moment ago by a call that may still be at work
  const settled = new Set((rows || []).filter((r) => r.care_ticket_id || now - at(r.received_at) < SETTLE_MS).map((r) => Number(r.odoo_ticket_id)));
  let adopted = 0;
  for (const t of due) {
    if (settled.has(t.odooId)) continue;
    try {
      const done = await receive({ _id: t.odooId, _model: "helpdesk.ticket" });
      if (done.action === "created" || done.action === "reply") adopted++;
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: Care was never told about it and could not take it in (${e.message})`);
    }
  }
  return { adopted };
}

// ── what was done in Odoo itself ─────────────────────────────
/**
 * Care's open tickets that live in Odoo, checked against Odoo: the stage
 * decides open or closed (statusFor), and a ticket Odoo no longer shows leaves
 * the list. When Odoo shows NONE of them the answer is not believed — a login
 * that lost its access looks the same — and nothing is removed.
 */
export async function reconcileOdoo({ db = supabase, od = odooDesk, upsert = upsertTickets, remove = removeTicketRow } = {}) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = check(await db.from("tickets").select("id,status,channel,modified_time,closed_time,customer_response_time").like("id", "odoo:%").not("status", "ilike", "%closed%").range(from, from + 999));
    rows.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  if (!rows.length) return { active: 0, removed: 0, changed: 0 };
  const known = new Map(rows.map((r) => [r.id, { status: r.status, channel: r.channel, modifiedTime: r.modified_time, closedTime: r.closed_time, customerResponseTime: r.customer_response_time }]));
  const inOdoo = new Map();
  for (let i = 0; i < rows.length; i += 200) {
    for (const [id, t] of await od.fetchOdooTickets(rows.slice(i, i + 200).map((r) => r.id), known)) inOdoo.set(id, t);
  }
  if (!inOdoo.size && rows.length > 2) throw new Error(`Odoo shows none of Care's ${rows.length} open tickets there: nothing was removed`);
  // Only a ticket whose stage now says otherwise is written: the status of the
  // rest is Care's own, and writing it back could undo what an agent has just set.
  const moved = [];
  let removed = 0;
  for (const r of rows) {
    const t = inOdoo.get(r.id);
    if (!t) { await remove(r.id); removed++; } else if (t.status !== r.status) moved.push(t);
  }
  if (moved.length) await upsert(moved);
  return { active: rows.length, removed, changed: moved.length };
}

// ── what Care says, told to Odoo's stages ────────────────────
// The other direction (odoo-stages.js): where a ticket's stage in Odoo no
// longer says what Care says of it, the stage is moved. It comes after
// reconcileOdoo, which has by then closed here what was closed there.
export async function tellStages({ match = matchStages } = {}) {
  const { moved, failed } = await match();
  for (const m of moved) console.log(`[odoo] ticket ${m.odooId}: stage ${m.from} → ${m.to} (${m.why})`);
  return { stages: moved.length, ...(failed.length ? { stagesFailed: failed.length } : {}) };
}

// ── all of it ────────────────────────────────────────────────
// One step failing does not stop the others: each is about different tickets.
let lastReconcile = 0;
export async function syncOdoo() {
  const out = {};
  const steps = [adoptMissed, followAnswers];
  if (Date.now() - lastReconcile > RECONCILE_MS) {
    lastReconcile = Date.now();
    steps.push(reconcileOdoo, tellStages);
  }
  for (const step of steps) {
    try {
      Object.assign(out, await step());
    } catch (e) {
      console.error(`[odoo] sync: ${e.message}`);
      out.error = e.message;
    }
  }
  return out;
}
