// server/odoo.js
// Tickets that arrive from Odoo Helpdesk. An Odoo automation ("Send webhook
// notification") posts the ticket to POST /api/odoo/ticket, and it becomes a
// Care ticket the way the Wix chat and the team's own "New ticket" do: opened
// in Zoho Desk, then mirrored into the tickets table.
//
// With ODOO_DESK on, a new ticket is not copied to Zoho at all: it stays in
// Odoo, and Care lists it under the id "odoo:<n>" and reads and answers it
// there (desk.js).
//
// Either way, what comes in later on a ticket Odoo already has is never
// announced — the webhook is for NEW tickets only — so odoo-sync.js asks Odoo
// for it. For a ticket kept in Odoo that is enough; for one opened in Zoho the
// email is handed to receiveOdooEmail, below, which adds it to that ticket.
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
//     "Wayfair Operations" <WayfairOps1@wayfair.com>;
//   · it goes out the instant the ticket is created, BEFORE Odoo has put the
//     email's text and files on it and before any of it is saved. For every
//     email that comes in, the webhook's description is empty and the ticket
//     cannot be read yet. So the webhook is only the news that ticket N
//     exists: the ticket itself is read back from Odoo (odoo-desk.js) once it
//     has been saved, a moment later, and its files with it.

import { supabase } from "./supabase.js";
import * as zoho from "./zoho.js";
import { upsertTickets } from "./tickets-sync.js";
import { customerOf, readOdooRecord, readOdooFiles, fetchOdooTicket, setOdooStatus, careId, isOdooId } from "./odoo-desk.js";
import { odooConfigured, odooIsDesk, odooTime } from "./odoo-rpc.js";
import { judgeSpam, SPAM_STATUS } from "./spam.js";
import { passedOnNote, tidy, REPLY, LATER } from "./passed-on.js";

// Zoho Desk writes "[## 12345 ##]" into the subject of what it sends, so an
// email that still carries it is the customer answering ticket 12345.
const TICKET_TAG = /\[##\s*(\d+)\s*##\]/;

// A claim nobody finished within this long belongs to an attempt that died.
const STALE_MS = 2 * 60_000;

// Zoho's limit on a description is not one we have measured: these stay under
// the 64k that fields of this kind usually stop at.
const MAX_BODY = 60_000;
const MAX_NOTE = 30_000;

// When to ask Odoo for a ticket it has announced: at once (a ticket sent by
// hand is already saved), then after each of these pauses. Odoo saves a new
// one about a second after its webhook gives up; this allows it eight.
const WAITS = [0, 1500, 1500, 2000, 3000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Odoo itself, to read a ticket back from. Null when Care has no Odoo login:
// what the webhook says is all there is then.
const odooItself = () => (odooConfigured() ? { record: readOdooRecord, files: readOdooFiles } : null);

// Odoo as the place a new ticket is kept, or null while that is still Zoho.
const odooAsDesk = () => (odooIsDesk() ? { ticket: fetchOdooTicket, status: setOdooStatus } : null);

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

/** Odoo's JSON → what a ticket needs, or an error saying what is wrong with it. */
export function parseOdooTicket(b) {
  const odooId = Number(b?._id);
  if (!Number.isSafeInteger(odooId) || odooId <= 0) throw bad("_id is required: the Odoo ticket id");
  if (b._model && b._model !== "helpdesk.ticket") throw bad(`not a helpdesk ticket: ${b._model}`);
  // a value in the email field that is not an address is never passed on as
  // one (customerOf), so a stray value there cannot cost the ticket
  const who = customerOf(b.partner_name, b.partner_email);
  return {
    odooId,
    subject: (str(b.name) || `Odoo ticket #${str(b.ticket_ref) || odooId}`).slice(0, 255),
    name: who.name,
    email: who.email,
    html: str(b.description),
    team: teamOf(b.team_id),
  };
}

// The email's body, safe to store and to show: no scripts, and no inline
// (data:) images — one photo pasted into an email is megabytes of base64. When
// the markup alone is still too long, plain text rather than HTML cut mid-tag.
export function safeBody(t) {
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

// The ticket as Odoo saved it, in place of what its webhook said. Never costs
// the ticket: when Odoo cannot be read, or never saves it, what the webhook
// sent is used, as it was before Care could read Odoo.
async function whole(told, { source, pause }) {
  if (!source) return told;
  for (const ms of WAITS) {
    if (ms) await pause(ms);
    let record;
    try {
      record = await source.record(told.odooId);
    } catch (e) {
      console.error(`[odoo] ticket ${told.odooId}: could not be read back from Odoo (${e.message}), using what the webhook sent`);
      return told;
    }
    // byHand: no email opened it, so one of the team made it, in Care or in Odoo
    // time: when the email that opened it came in
    if (record) return { ...parseOdooTicket({ ...record, _id: told.odooId }), saved: true, byHand: record.opened_by_email === false, time: odooTime(record.create_date) };
  }
  const waited = WAITS.reduce((a, b) => a + b, 0) / 1000;
  console.error(`[odoo] ticket ${told.odooId}: Odoo had not saved it after ${waited} s, using what the webhook sent`);
  return told;
}

// The files the email brought, read from Odoo. None when there is no Odoo to
// read or it never saved the ticket; a failure here costs the files, not the
// ticket.
async function filesOf(t, source) {
  if (!source || !t.saved) return [];
  try {
    const { files, skipped } = await source.files(t.odooId);
    if (skipped.length) console.error(`[odoo] ticket ${t.odooId}: ${skipped.length} file(s) left in Odoo, too big or too many`);
    return files;
  } catch (e) {
    console.error(`[odoo] ticket ${t.odooId}: its files could not be read from Odoo (${e.message})`);
    return [];
  }
}

// The customer answering a ticket we already have: the message joins it. Zoho's
// API cannot add an incoming email to a ticket, so it is stored there as a
// note — which Care then shows as the customer's message in the conversation,
// not as a note (passed-on.js) — and the ticket is put back in front of the
// team as a reply by email would.
// Null when there is no such ticket to join: the caller opens a new one, so the
// message is never dropped.
async function joinTicket(t, { db, desk, source }) {
  const number = t.subject.match(TICKET_TAG)?.[1];
  if (!number) return null;
  const { data, error } = await db.from("tickets").select("id,number,status,customer_response_time").eq("number", number).limit(1);
  if (error) throw new Error(error.message);
  const ticket = data?.[0];
  if (!ticket || /^[a-z]+:/i.test(ticket.id)) return null; // not a Zoho ticket ("bb:" threads)
  try {
    await noteOn(ticket, t, await filesOf(t, source), { db, desk, heading: REPLY });
  } catch (e) {
    if (e.auth) throw e;
    console.error(`[odoo] ticket ${t.odooId}: could not join #${number} (${e.message}), opening a new one`);
    return null;
  }
  return { careTicketId: ticket.id, number: ticket.number, action: "reply" };
}

// The message as an internal note on a Zoho ticket, the files it brought on
// the note itself, and the ticket put back in front of the team: opened again,
// and its clock started again from when the customer wrote. Zoho counts only
// the emails it received itself, and a note is not one, so that time is kept
// on Care's row (the Zoho sync does not write an older one over it,
// tickets-sync.js). Throws when the note cannot be added; a file that will not
// copy, a ticket that will not reopen or a row that will not take the time
// only says so.
async function noteOn(ticket, t, files, { db, desk, heading, reopen = true }) {
  const text = tidy(zoho.htmlToText(t.html)).slice(0, MAX_NOTE) || "(empty message)";
  const attachmentIds = [];
  for (const f of files) {
    try {
      attachmentIds.push((await desk.uploadTicketAttachment(ticket.id, { buffer: f.buffer, filename: f.name, mime: f.mime })).id);
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: a file was not copied to #${ticket.number} (${e.message})`);
    }
  }
  await desk.addTicketComment(ticket.id, passedOnNote({ heading, odooId: t.odooId, name: t.name, email: t.email, text }), attachmentIds.length ? attachmentIds : undefined);
  if (!reopen) return;
  const patch = {};
  const wrote = t.time || new Date().toISOString();
  // only ever later: emails passed on out of order must not turn the clock back
  if (!(Date.parse(ticket.customer_response_time) >= Date.parse(wrote))) patch.customer_response_time = wrote;
  if (!/^(open|escalated)$/i.test(ticket.status || "")) {
    try {
      await desk.updateTicketStatus(ticket.id, "Open");
      Object.assign(patch, { status: "Open", modified_time: new Date().toISOString() });
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: reply added to #${ticket.number} but it was not reopened (${e.message})`);
    }
  }
  if (!Object.keys(patch).length) return;
  const { error } = await db.from("tickets").update(patch).eq("id", ticket.id);
  if (error) console.error(`[odoo] ticket ${t.odooId}: reply added to #${ticket.number}, but its row was not updated (${error.message})`);
}

// The ticket stays in Odoo, where it already is: Care lists it, and reads its
// conversation and files from Odoo when someone opens it. Null when Odoo is
// not where tickets are kept, or cannot show this one (never saved, archived,
// unreadable): the caller opens it in Zoho then, so it is never dropped.
//
// Zoho kept junk out of the inbox; nothing does for a ticket that never goes
// there, so each one is screened here (spam.js). Junk is filed, not hidden: it
// is listed like any ticket, closed under a status of its own, and labelled
// as automated mail so it stays out of the dashboard's numbers and is sent no
// survey. Giving it any other status puts it back.
//
// A ticket no email opened was made by one of the team — from Care's own "New
// ticket" form or the website chat (odoo-desk.js, createOdooTicket), or by
// hand in Odoo. It is not screened, and it is listed as a call, which is what
// a ticket made by hand has always been here. Care's form stores the row
// itself, with the channel the agent chose, at the same moment Odoo's webhook
// arrives here: so for such a ticket this only adds the row when there is
// none, and never writes over it.
async function keepTicket(t, { home, mirror, screen }) {
  if (!home || !t.saved) return null;
  const byHand = t.byHand === true;
  let ticket;
  try {
    ticket = await home.ticket(careId(t.odooId), byHand ? { channel: "Phone" } : undefined);
  } catch (e) {
    console.error(`[odoo] ticket ${t.odooId}: could not be read for Care's list (${e.message}), opening it in Zoho`);
    return null;
  }
  if (!ticket) return null;
  let junk = null;
  if (!byHand) {
    try {
      const verdict = await screen({ subject: t.subject, name: t.name, email: t.email, text: zoho.htmlToText(t.html) });
      if (verdict?.spam === true) junk = verdict;
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: could not be screened for junk (${e.message}), left for an agent`);
    }
  }
  const extra = { odoo_ticket_id: t.odooId };
  if (junk) {
    const now = new Date().toISOString();
    Object.assign(ticket, { status: SPAM_STATUS, closedTime: now });
    Object.assign(extra, { category: "notification", category_at: now });
  }
  // not caught: a ticket missing from the list is a ticket nobody sees. The
  // claim is given back instead, and odoo-sync.js takes the ticket in again.
  await mirror([ticket], extra, byHand ? { onlyNew: true } : undefined);
  if (junk) {
    console.log(`[odoo] ticket ${t.odooId}: filed as junk (${junk.reason})`);
    // Odoo's own stage should say so too; Care's list already does
    try { await home.status(ticket.id, SPAM_STATUS); } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: filed as junk in Care, but its stage in Odoo was not changed (${e.message})`);
    }
  }
  return { careTicketId: ticket.id, number: ticket.number, action: "created", ...(junk ? { spam: true } : {}) };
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

// The email's files, onto the new ticket: they show with its attachments.
async function copyFiles(t, done, { desk, source }) {
  for (const f of await filesOf(t, source)) {
    try {
      await desk.addTicketAttachment(done.careTicketId, { buffer: f.buffer, filename: f.name, mime: f.mime });
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: a file was not copied to #${done.number} (${e.message})`);
    }
  }
}

/**
 * One ticket from Odoo → { careTicketId, number, action }, where action is
 * created | reply | duplicate | in progress. `deps` is for the tests, which
 * pass their own database, Zoho and Odoo (`source` to read a ticket back from,
 * `home` when tickets are kept there, `screen` to tell junk), and do not
 * really wait.
 */
export async function receiveOdooTicket(payload, { db = supabase, desk = zoho, mirror = upsertTickets, source = odooItself(), home = odooAsDesk(), screen = judgeSpam, pause = sleep } = {}) {
  if (!db) throw new Error("Supabase is not configured");
  const told = parseOdooTicket(payload);
  const seen = await claim(told, db);
  if (!seen.mine) return { careTicketId: seen.careTicketId, action: seen.careTicketId ? "duplicate" : "in progress" };

  let t = told;
  let done;
  try {
    t = await whole(told, { source, pause });
    done = (await joinTicket(t, { db, desk, source })) || (await keepTicket(t, { home, mirror, screen })) || (await openTicket(t, { desk, mirror }));
  } catch (e) {
    // nothing was created: give the id back, so sending it again can work
    await db.from("odoo_inbound").delete().eq("odoo_ticket_id", told.odooId).is("care_ticket_id", null);
    throw e;
  }
  // the ticket exists from here on, so the claim is kept whatever happens
  const { error } = await db
    .from("odoo_inbound").update({ care_ticket_id: done.careTicketId, kind: done.action }).eq("odoo_ticket_id", told.odooId);
  if (error) throw new Error(`#${done.number} is done but could not be recorded: ${error.message}`);
  // Last, once the ledger says the ticket exists: a call cut short while
  // copying leaves a ticket short of a file, never a second ticket. A ticket
  // kept in Odoo has its files there already.
  if (done.action === "created" && !isOdooId(done.careTicketId)) await copyFiles(t, done, { desk, source });
  return done;
}

// "Automatic reply: …" is a mailbox answering by itself: worth seeing on the
// ticket, not worth putting the ticket back in front of the team.
const AUTO_REPLY = /^\s*(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|respuesta autom[aá]tica|r[ée]ponse automatique)\b/i;

/**
 * An email Odoo filed on a ticket it ALREADY had, when Care's copy of that
 * ticket is in Zoho (`careTicketId`). Odoo's webhook announces new tickets
 * only, so nothing tells Care about this one: odoo-sync.js finds it and hands
 * it over here, read whole (odoo-desk.js, readOdooEmail). It happens when a
 * customer writes again on their own email instead of answering ours, or
 * someone copied on it answers everybody.
 *
 * It joins the Zoho ticket the way an answer by email does. When that ticket
 * is not in Care's list — Zoho took the first email for spam, or the ticket
 * was binned or merged away — the email is opened as a ticket of its own, so
 * Zoho judges it as it judged the first, and whatever comes later on the same
 * Odoo ticket follows it there.
 */
export async function receiveOdooEmail(mail, careTicketId, { db = supabase, desk = zoho, mirror = upsertTickets } = {}) {
  const t = {
    odooId: mail.odooId,
    subject: (str(mail.subject) || `Odoo ticket #${mail.odooId}`).slice(0, 255),
    name: str(mail.name),
    email: str(mail.email),
    html: str(mail.html),
    time: mail.time,
  };
  const files = mail.files || [];
  if (mail.skipped?.length) console.error(`[odoo] ticket ${t.odooId}: ${mail.skipped.length} file(s) of a later email left in Odoo, too big or too many`);
  const { data, error } = await db.from("tickets").select("id,number,status,customer_response_time").eq("id", careTicketId).limit(1);
  if (error) throw new Error(error.message);
  const ticket = data?.[0];
  if (ticket) {
    await noteOn(ticket, t, files, { db, desk, heading: LATER, reopen: !AUTO_REPLY.test(t.subject) });
    return { careTicketId: ticket.id, number: ticket.number, action: "reply" };
  }
  const done = await openTicket(t, { desk, mirror });
  for (const f of files) {
    try {
      await desk.addTicketAttachment(done.careTicketId, { buffer: f.buffer, filename: f.name, mime: f.mime });
    } catch (e) {
      console.error(`[odoo] ticket ${t.odooId}: a file was not copied to #${done.number} (${e.message})`);
    }
  }
  const moved = await db.from("odoo_inbound").update({ care_ticket_id: done.careTicketId }).eq("odoo_ticket_id", t.odooId);
  if (moved.error) console.error(`[odoo] ticket ${t.odooId}: its later emails now go to #${done.number}, but that could not be recorded (${moved.error.message})`);
  return done;
}
