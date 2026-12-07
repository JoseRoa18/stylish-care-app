// server/odoo-sync.js
// Keeps Care's list in step with the tickets that live in Odoo ("odoo:<n>").
// Zoho's tickets have tickets-sync.js for that; these have three things to
// follow, and Odoo tells Care about none of them:
//
//   · a customer's answer. It reaches Odoo by email and is filed on the ticket
//     there (Odoo only calls Care about NEW tickets), so Care asks which
//     emails came in after the last one it saw. An answer puts the ticket back
//     in front of the team, as a reply by email does to a Zoho ticket;
//   · a new ticket the webhook never delivered. Odoo's webhook gives up after a
//     second and does not try again, so a recent ticket with no line in
//     odoo_inbound is taken in here as if its webhook had just arrived;
//   · what someone did in Odoo itself: a ticket closed there is closed here,
//     one archived or deleted there leaves the list.
//
// It runs with the inbox's own refresh (maybeSync) while ODOO_DESK is on.

import { supabase } from "./supabase.js";
import * as odooDesk from "./odoo-desk.js";
import * as careDesk from "./desk.js";
import { receiveOdooTicket } from "./odoo.js";
import { upsertTickets, removeTicketRow } from "./tickets-sync.js";

const STATE_KEY = "odoo_sync"; // app_state: { lastMessageId }
const LOOK_BACK_MS = 3 * 24 * 3600_000; // how far back a missed ticket is looked for
const SETTLE_MS = 3 * 60_000; // a ticket this new may still be in the webhook's hands
const RECONCILE_MS = 10 * 60_000;
const WORKING = /^(open|escalated)$/i;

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

/**
 * The emails customers sent to tickets Care lists, since the last one seen.
 * The ticket's row gets the time of the answer, and a ticket that was waiting
 * or closed is opened again — unless something was done to it in Care after
 * the answer came in, which means the team has already seen it.
 */
export async function followAnswers({ db = supabase, od = odooDesk, desk = careDesk } = {}) {
  const cursor = await readCursor(db);
  if (cursor === null) {
    // the first time: what Odoo already holds is not news
    await writeCursor(db, await od.lastOdooMessageId());
    return { answers: 0 };
  }
  const emails = await od.odooEmailsAfter(cursor);
  if (!emails.length) return { answers: 0 };
  const latest = new Map(); // the customer's newest email on each ticket
  for (const m of emails) if (m.incoming) latest.set(m.ticketId, m);
  let answers = 0;
  if (latest.size) {
    // a ticket Care does not list (it has a copy in Zoho, or is not in yet) has no row here
    const rows = check(await db.from("tickets").select("id,status,modified_time").in("id", [...latest.keys()]));
    for (const row of rows || []) {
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
  await writeCursor(db, emails[emails.length - 1].id);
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
    const page = check(await db.from("tickets").select("id,status,modified_time,closed_time,customer_response_time").like("id", "odoo:%").not("status", "ilike", "%closed%").range(from, from + 999));
    rows.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  if (!rows.length) return { active: 0, removed: 0, changed: 0 };
  const known = new Map(rows.map((r) => [r.id, { status: r.status, modifiedTime: r.modified_time, closedTime: r.closed_time, customerResponseTime: r.customer_response_time }]));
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

// ── all three ────────────────────────────────────────────────
// One step failing does not stop the others: each is about different tickets.
let lastReconcile = 0;
export async function syncOdoo() {
  const out = {};
  const steps = [adoptMissed, followAnswers];
  if (Date.now() - lastReconcile > RECONCILE_MS) {
    lastReconcile = Date.now();
    steps.push(reconcileOdoo);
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
