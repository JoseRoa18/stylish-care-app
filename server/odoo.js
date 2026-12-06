// server/odoo.js
// Tickets that arrive from Odoo Helpdesk. An Odoo automation ("Send webhook
// notification") posts the ticket to POST /api/odoo/ticket, and it becomes a
// Care ticket the way the Wix chat and the team's own "New ticket" do: opened
// in Zoho Desk, then mirrored into the tickets table.
//
// What Odoo's webhook action is like decides most of this file (Odoo 18,
// base/models/ir_actions.py, _run_action_webhook):
//   · it cannot send headers, so the route takes its token in the URL;
//   · it hangs up after ONE second and never reads the answer or tries again.
//     Opening a ticket in Zoho takes longer than that, so the work carries on
//     after Odoo has gone (Vercel does not cancel a function when the caller
//     leaves) — but a ticket that fails here is not sent a second time;
//   · the same ticket can still arrive twice: a rule that fires on every save,
//     an agent running the action again. odoo_inbound (supabase/odoo.sql) has
//     one row per Odoo ticket id, claimed before anything is created, and its
//     primary key is what makes the second arrival a no-op;
//   · an empty field comes as `false`, and the team as a bare id, an
//     [id, name] pair or an object, depending on how the action reads it;
//   · the partner's name and address BOTH come as an email header:
//     "Wayfair Operations" <WayfairOps1@wayfair.com>.

import { supabase } from "./supabase.js";
import * as zoho from "./zoho.js";
import { upsertTickets } from "./tickets-sync.js";

// Zoho Desk writes "[## 12345 ##]" into the subject of what it sends, so an
// email that still carries it is the customer answering ticket 12345.
const TICKET_TAG = /\[##\s*(\d+)\s*##\]/;

// A claim nobody finished within this long belongs to an attempt that died.
const STALE_MS = 2 * 60_000;

// Zoho's limit on a description is not one we have measured: these stay under
// the 64k that fields of this kind usually stop at.
const MAX_BODY = 60_000;
const MAX_NOTE = 30_000;

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

const str = (v) => (typeof v === "string" ? v.trim() : "");

function teamOf(v) {
  if (Array.isArray(v)) return str(v[1]) || String(v[0] ?? "");
  if (v && typeof v === "object") return str(v.name) || str(v.display_name) || String(v.id ?? "");
  return v ? String(v) : "";
}

const ADDRESS = /[^\s<>"',;]+@[^\s<>"',;]+/;

// One partner field → its two halves. With a <…> the name is what comes before
// it, without its quotes, and the address what is inside; without one the
// value is an address or a plain name, whichever it looks like. Something that
// is not an address is never passed on as one, so a stray value in the email
// field cannot cost the ticket.
function mailbox(v) {
  const s = str(v);
  const m = s.match(/^([^<]*)<([^<>]*)>/);
  const address = (m ? m[2] : s).match(ADDRESS)?.[0] || "";
  const name = (m ? m[1] : address ? "" : s).replace(/\\?"/g, "").trim().replace(/^'(.*)'$/, "$1").trim();
  return { name, address };
}

/** Odoo's JSON → what a ticket needs, or an error saying what is wrong with it. */
export function parseOdooTicket(b) {
  const odooId = Number(b?._id);
  if (!Number.isSafeInteger(odooId) || odooId <= 0) throw bad("_id is required: the Odoo ticket id");
  if (b._model && b._model !== "helpdesk.ticket") throw bad(`not a helpdesk ticket: ${b._model}`);
  const named = mailbox(b.partner_name);
  const from = mailbox(b.partner_email);
  const address = from.address || named.address;
  return {
    odooId,
    subject: (str(b.name) || `Odoo ticket #${str(b.ticket_ref) || odooId}`).slice(0, 255),
    // no name in either field: what the address has before its @
    name: named.name || from.name || address.split("@")[0],
    email: address.toLowerCase(),
    html: str(b.description),
    team: teamOf(b.team_id),
  };
}

// The email's body, safe to store and to show: no scripts, and no inline
// (data:) images — one photo pasted into an email is megabytes of base64. When
// the markup alone is still too long, plain text rather than HTML cut mid-tag.
function safeBody(t) {
  const html = zoho.sanitizeEmailHtml(t.html).replace(/<img[^>]*src=["']?data:[^>]*>/gi, "");
  if (html.length <= MAX_BODY) return html;
  const text = zoho.htmlToText(html);
  const clipped = text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}\n\n[cut here: the whole message is in Odoo ticket #${t.odooId}]` : text;
  return clipped.replace(/</g, "&lt;").replace(/\n/g, "<br>");
}

// Take the Odoo ticket for this call. `mine: false` means another call has it:
// finished (careTicketId says where it went) or still at work.
async function claim(t, db) {
  const { error } = await db.from("odoo_inbound").insert({ odoo_ticket_id: t.odooId, odoo_team: t.team || null });
  if (!error) return { mine: true };
  if (error.code === "PGRST205" || error.code === "42P01") throw new Error("the odoo_inbound table is missing: run supabase/odoo.sql");
  if (error.code !== "23505") throw new Error(error.message);
  const { data, error: e2 } = await db
    .from("odoo_inbound").select("care_ticket_id,received_at").eq("odoo_ticket_id", t.odooId).maybeSingle();
  if (e2) throw new Error(e2.message);
  if (data?.care_ticket_id) return { mine: false, careTicketId: data.care_ticket_id };
  if (data && Date.now() - new Date(data.received_at).getTime() > STALE_MS) {
    // take it over only if it is still exactly as we read it, so two late
    // callers cannot both do so
    const { data: took } = await db
      .from("odoo_inbound").update({ received_at: new Date().toISOString() })
      .eq("odoo_ticket_id", t.odooId).is("care_ticket_id", null).eq("received_at", data.received_at)
      .select("odoo_ticket_id");
    if (took?.length) return { mine: true };
  }
  return { mine: false, careTicketId: null };
}

// The customer answering a ticket we already have: the message joins it. Zoho's
// API cannot add an incoming email to a ticket, so it goes in as an internal
// note (as the Wix chat's follow-ups do — notes show inline in the thread), and
// the ticket is put back in front of the team as a reply by email would.
// Null when there is no such ticket to join: the caller opens a new one, so the
// message is never dropped.
async function joinTicket(t, { db, desk }) {
  const number = t.subject.match(TICKET_TAG)?.[1];
  if (!number) return null;
  const { data, error } = await db.from("tickets").select("id,number,status").eq("number", number).limit(1);
  if (error) throw new Error(error.message);
  const ticket = data?.[0];
  if (!ticket || /^[a-z]+:/i.test(ticket.id)) return null; // not a Zoho ticket ("bb:" threads)
  const who = [t.name, t.email && `<${t.email}>`].filter(Boolean).join(" ") || "customer";
  const text = zoho.htmlToText(t.html).slice(0, MAX_NOTE) || "(empty message)";
  try {
    await desk.addTicketComment(ticket.id, `Customer reply by email (Odoo ticket #${t.odooId}) — ${who}:\n\n${text}`);
  } catch (e) {
    if (e.auth) throw e;
    console.error(`[odoo] ticket ${t.odooId}: could not join #${number} (${e.message}), opening a new one`);
    return null;
  }
  if (!/^(open|escalated)$/i.test(ticket.status || "")) {
    try {
      await desk.updateTicketStatus(ticket.id, "Open");
      await db.from("tickets").update({ status: "Open", modified_time: new Date().toISOString() }).eq("id", ticket.id);
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: reply added to #${number} but it was not reopened (${e.message})`);
    }
  }
  return { careTicketId: ticket.id, number: ticket.number, action: "reply" };
}

async function openTicket(t, { desk, mirror }) {
  const ticket = await desk.createTicket({
    subject: t.subject,
    description: safeBody(t),
    email: t.email || undefined,
    name: t.name || undefined,
    channel: "Email",
  });
  // show up in the inbox at once, with the Odoo id on the row
  try { await mirror([ticket], { odoo_ticket_id: t.odooId }); } catch (e) {
    console.error(`[odoo] ticket ${t.odooId}: opened as #${ticket.number} but not mirrored yet (${e.message})`);
  }
  return { careTicketId: ticket.id, number: ticket.number, action: "created" };
}

/**
 * One ticket from Odoo → { careTicketId, number, action }, where action is
 * created | reply | duplicate | in progress. `deps` is for the tests, which
 * pass their own database and Zoho.
 */
export async function receiveOdooTicket(payload, { db = supabase, desk = zoho, mirror = upsertTickets } = {}) {
  if (!db) throw new Error("Supabase is not configured");
  const t = parseOdooTicket(payload);
  const seen = await claim(t, db);
  if (!seen.mine) return { careTicketId: seen.careTicketId, action: seen.careTicketId ? "duplicate" : "in progress" };

  let done;
  try {
    done = (await joinTicket(t, { db, desk })) || (await openTicket(t, { desk, mirror }));
  } catch (e) {
    // nothing was created: give the id back, so sending it again can work
    await db.from("odoo_inbound").delete().eq("odoo_ticket_id", t.odooId).is("care_ticket_id", null);
    throw e;
  }
  // the ticket exists from here on, so the claim is kept whatever happens
  const { error } = await db
    .from("odoo_inbound").update({ care_ticket_id: done.careTicketId, kind: done.action }).eq("odoo_ticket_id", t.odooId);
  if (error) throw new Error(`#${done.number} is done but could not be recorded: ${error.message}`);
  return done;
}
