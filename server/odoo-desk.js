// server/odoo-desk.js
// A ticket that lives in Odoo Helpdesk, read in the shapes the rest of Care
// already uses for a Zoho ticket: the ticket, its conversation, its notes and
// its files. Care's id for such a ticket is "odoo:<Odoo's ticket id>" — the
// prefix is how the routes tell the two apart, as "bb:" does for Best Buy.
//
// How Odoo stores what Care needs (Odoo 18):
//   · everything said on a ticket is a mail.message of that ticket. An email
//     that came in has message_type "email"; what the team sends is a
//     "comment" (or "email_outgoing"); a note is any of them with the Note
//     subtype. Stage changes are messages too ("notification") and are not
//     part of the conversation;
//   · files are ir.attachment rows that belong to the ticket, and each message
//     lists its own;
//   · the customer's name and address can both come as an email header:
//     "Wayfair Operations" <WayfairOps1@wayfair.com>;
//   · stages (New, In Progress, On Hold, Solved, Cancelled) are Odoo's. Care's
//     statuses are its own and say more (Closed Wayfair, Escalated…), so only
//     whether a ticket is closed is read back from the stage.

import { odoo, odooTime, refId, refName, ODOO_BASE } from "./odoo-rpc.js";
import { sanitizeEmailHtml, htmlToText, stripQuoted } from "./zoho.js";

const PREFIX = "odoo:";
export const isOdooId = (id) => /^odoo:\d+$/.test(String(id || ""));
export const careId = (odooTicketId) => `${PREFIX}${odooTicketId}`;

function odooId(id) {
  if (!isOdooId(id)) throw Object.assign(new Error("Not an Odoo ticket"), { status: 400 });
  return Number(String(id).slice(PREFIX.length));
}

// ── who a ticket is from ─────────────────────────────────────
const ADDRESS = /[^\s<>"',;]+@[^\s<>"',;]+/;
const str = (v) => (typeof v === "string" ? v.trim() : "");

// One partner field → its two halves. With a <…> the name is what comes before
// it, without its quotes, and the address what is inside; without one the
// value is an address or a plain name, whichever it looks like. Something that
// is not an address is never passed on as one.
function mailbox(v) {
  const s = str(v);
  const m = s.match(/^([^<]*)<([^<>]*)>/);
  const address = (m ? m[2] : s).match(ADDRESS)?.[0] || "";
  const name = (m ? m[1] : address ? "" : s).replace(/\\?"/g, "").trim().replace(/^'(.*)'$/, "$1").trim();
  return { name, address };
}

/** Odoo's partner_name and partner_email → { name, email }; "" for what is not there. */
export function customerOf(partnerName, partnerEmail) {
  const named = mailbox(partnerName);
  const from = mailbox(partnerEmail);
  const address = from.address || named.address;
  return {
    // no name in either field: what the address has before its @
    name: named.name || from.name || address.split("@")[0],
    email: address.toLowerCase(),
  };
}

// ── what rarely changes in Odoo, asked for every ten minutes at most ─────
const TTL = 10 * 60_000;
const kept = new Map();
async function cached(key, load) {
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await load();
  kept.set(key, { value, at: Date.now() });
  return value;
}

// Stage id → { name, closed }. A folded stage is how Odoo marks a ticket done.
const stages = () =>
  cached("stages", async () => {
    const rows = await odoo("helpdesk.stage", "search_read", [[]], { fields: ["name", "fold", "sequence"], order: "sequence", context: { active_test: false } });
    return new Map(rows.map((s) => [s.id, { id: s.id, name: s.name, closed: Boolean(s.fold) }]));
  });

// The subtype that makes a message an internal note.
const noteSubtype = () =>
  cached("note", async () => {
    const rows = await odoo("ir.model.data", "search_read", [[["module", "=", "mail"], ["name", "=", "mt_note"]]], { fields: ["res_id"], limit: 1 });
    return rows[0]?.res_id || null;
  });

// The contacts that are the team's own logins: a message written by one of
// them went out, whichever way it was written.
const staff = () =>
  cached("staff", async () => {
    const rows = await odoo("res.users", "search_read", [[["share", "=", false]]], { fields: ["partner_id"], context: { active_test: false } });
    return new Set(rows.map((u) => refId(u.partner_id)).filter(Boolean));
  });

// ── the ticket ───────────────────────────────────────────────
const TICKET_FIELDS = ["name", "ticket_ref", "stage_id", "team_id", "partner_id", "partner_name", "partner_email", "partner_phone", "create_date", "write_date", "close_date", "active"];

/**
 * The status Care shows for a ticket in this Odoo stage. Care's own status is
 * kept while it agrees with the stage about the one thing the stage decides,
 * open or closed; otherwise the stage wins.
 */
export function statusFor(stage, current) {
  const now = str(current);
  const closedNow = /closed/i.test(now);
  if (stage?.closed) return closedNow ? now : "Closed";
  if (now && !closedNow) return now;
  return /hold/i.test(stage?.name || "") ? "Awaiting Response" : "Open";
}

/** An Odoo ticket record → Care's ticket. `known` is what Care already holds for it. */
export function toCareTicket(t, stage, known = {}) {
  const who = customerOf(t.partner_name, t.partner_email);
  const created = odooTime(t.create_date);
  return {
    id: careId(t.id),
    number: str(t.ticket_ref) || String(t.id),
    subject: str(t.name) || "(no subject)",
    status: statusFor(stage, known.status),
    channel: "Email",
    customerName: who.name || "Customer",
    customerEmail: who.email,
    createdTime: created,
    modifiedTime: known.modifiedTime || odooTime(t.write_date) || created,
    closedTime: stage?.closed ? odooTime(t.close_date) || known.closedTime || odooTime(t.write_date) : null,
    customerResponseTime: known.customerResponseTime || created,
    webUrl: `${ODOO_BASE}/web#id=${t.id}&model=helpdesk.ticket&view_type=form`,
  };
}

async function readTicket(id, fields = TICKET_FIELDS) {
  const rows = await odoo("helpdesk.ticket", "search_read", [[["id", "=", odooId(id)], ["active", "in", [true, false]]]], { fields, limit: 1 });
  if (!rows.length) throw Object.assign(new Error("That ticket is not in Odoo any more"), { status: 404 });
  return rows[0];
}

/** One ticket as Care shows it, or null when Odoo no longer has it (deleted or archived). */
export async function fetchOdooTicket(id, known) {
  let t;
  try { t = await readTicket(id); } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  if (!t.active) return null;
  return toCareTicket(t, (await stages()).get(refId(t.stage_id)), known);
}

export async function getOdooTicketPhone(id) {
  return str((await readTicket(id, ["partner_phone"])).partner_phone);
}

// ── the conversation ─────────────────────────────────────────
// Odoo rewrites an email's inline images to its own /web/image/… addresses,
// signed with a token. They are relative: made absolute here, the browser can
// load them straight from Odoo. One without a token only opens for someone
// signed in to Odoo, so it is left as it is and dropped by the sanitizer.
function bodyHtml(body) {
  const html = String(body || "").replace(/(<img\b[^>]*?\ssrc=["'])(\/web\/(?:image|content)\/[^"']*access_token=[^"']*)(["'])/gi, (_m, a, path, z) => `${a}${ODOO_BASE}${path}${z}`);
  return sanitizeEmailHtml(html);
}

const nameIn = (emailFrom) => mailbox(emailFrom).name || mailbox(emailFrom).address;

/**
 * One mail.message → { note } or { message } in Care's shapes. `ctx` has the
 * note subtype's id, the staff contacts, and files and addresses by id.
 */
export function toCareMessage(m, ctx) {
  const files = (m.attachment_ids || []).map((id) => ctx.files.get(id)).filter(Boolean);
  const createdTime = odooTime(m.date);
  const author = refName(m.author_id) || nameIn(m.email_from);
  if (m.is_internal || (ctx.note && refId(m.subtype_id) === ctx.note)) {
    return { note: { id: String(m.id), content: htmlToText(m.body), contentType: "plainText", isPublic: false, author, createdTime, attachments: files } };
  }
  const incoming = m.message_type === "email" && !ctx.staff.has(refId(m.author_id));
  return {
    message: {
      id: String(m.id),
      direction: incoming ? "in" : "out",
      from: str(m.email_from),
      to: incoming ? "" : (m.partner_ids || []).map((id) => ctx.addresses.get(id)).filter(Boolean).join(", "),
      cc: "",
      author,
      createdTime,
      text: stripQuoted(htmlToText(m.body)),
      html: bodyHtml(m.body),
      attachments: files,
    },
  };
}

const MESSAGE_FIELDS = ["date", "message_type", "subtype_id", "author_id", "email_from", "body", "attachment_ids", "partner_ids", "is_internal"];
// what is said on a ticket; "notification" is Odoo's own log of field changes
const SPOKEN = ["email", "comment", "email_outgoing", "auto_comment"];

// Everything said on the ticket, oldest first, already split into the
// customer-facing messages and the team's notes.
async function readThread(id) {
  const ticketId = odooId(id);
  const rows = await odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", ticketId], ["message_type", "in", SPOKEN]]], { fields: MESSAGE_FIELDS, order: "id asc" });
  const fileIds = [...new Set(rows.flatMap((m) => m.attachment_ids || []))];
  const outgoing = rows.filter((m) => m.message_type !== "email");
  const partnerIds = [...new Set(outgoing.flatMap((m) => m.partner_ids || []))];
  const [note, team, fileRows, partnerRows] = await Promise.all([
    noteSubtype(),
    staff(),
    fileIds.length ? odoo("ir.attachment", "search_read", [[["id", "in", fileIds], ["res_model", "=", "helpdesk.ticket"], ["res_id", "=", ticketId]]], { fields: ["name", "file_size"] }) : [],
    partnerIds.length ? odoo("res.partner", "read", [partnerIds, ["email"]]) : [],
  ]);
  const ctx = {
    note,
    staff: team,
    files: new Map(fileRows.map((a) => [a.id, { id: String(a.id), name: a.name || "attachment", size: Number(a.file_size) || 0 }])),
    addresses: new Map(partnerRows.map((p) => [p.id, str(p.email)])),
  };
  const messages = [];
  const notes = [];
  for (const m of rows) {
    const one = toCareMessage(m, ctx);
    if (one.note) notes.push(one.note);
    else messages.push(one.message);
  }
  return { messages, notes };
}

/** The ticket's emails, oldest first: what zoho.getConversation gives for a Zoho ticket. */
export async function getOdooConversation(id) {
  return (await readThread(id)).messages;
}

/** The team's notes on the ticket: what zoho.listTicketComments gives. */
export async function listOdooNotes(id) {
  return (await readThread(id)).notes;
}

// ── files ────────────────────────────────────────────────────
/** Every file on the ticket, whichever message brought it. */
export async function listOdooAttachments(id) {
  const rows = await odoo("ir.attachment", "search_read", [[["res_model", "=", "helpdesk.ticket"], ["res_id", "=", odooId(id)]]], { fields: ["name", "file_size", "create_date"], order: "id asc" });
  return rows.map((a) => ({ id: String(a.id), name: a.name || "attachment", size: Number(a.file_size) || 0, createdTime: odooTime(a.create_date) }));
}

// The file's bytes. Care signs in to Odoo as one user who can read every file
// there, so the file must belong to THIS ticket: an agent can only reach what
// is attached to a ticket they have open.
async function readFile(id, attachmentId) {
  const attId = Number(attachmentId);
  if (!Number.isSafeInteger(attId) || attId <= 0) throw Object.assign(new Error("Invalid attachment"), { status: 400 });
  const rows = await odoo(
    "ir.attachment", "search_read",
    [[["id", "=", attId], ["res_model", "=", "helpdesk.ticket"], ["res_id", "=", odooId(id)]]],
    { fields: ["name", "mimetype", "datas"], limit: 1 },
    { timeoutMs: 60_000 }
  );
  if (!rows.length) throw Object.assign(new Error("That file is not on this ticket"), { status: 404 });
  return { name: rows[0].name, mime: rows[0].mimetype || "application/octet-stream", base64: rows[0].datas || "" };
}

// ── a ticket as Odoo has it now, for the webhook ─────────────
// Odoo calls Care the instant it creates a ticket: before it has put the
// email's text and files on it, and before any of that is saved. So what the
// webhook carries is not trusted for the body — the ticket is read back here
// once Odoo has saved it. Everything an email brings is saved in one go, so a
// ticket that can be read is a ticket that is whole.

/**
 * The ticket's record in the webhook's own field names, or null while Odoo has
 * not saved it yet. `odooTicketId` is Odoo's number, not Care's "odoo:" id.
 */
export async function readOdooRecord(odooTicketId) {
  const rows = await odoo(
    "helpdesk.ticket", "search_read",
    [[["id", "=", Number(odooTicketId)], ["active", "in", [true, false]]]],
    { fields: ["name", "ticket_ref", "partner_name", "partner_email", "description", "team_id"], limit: 1 }
  );
  if (!rows.length) return null;
  const t = rows[0];
  if (!htmlToText(t.description)) {
    // no description: the first email on it is what the customer wrote
    const first = await odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", t.id], ["message_type", "=", "email"]]], { fields: ["body"], order: "id asc", limit: 1 });
    if (first[0]?.body) t.description = first[0].body;
  }
  return t;
}

/**
 * The ticket's files with their bytes, smallest first, for copying to where
 * the ticket is kept. A file over `maxBytes` is listed in `skipped` instead
 * of read, and so is everything after `maxFiles`.
 */
export async function readOdooFiles(odooTicketId, { maxFiles = 15, maxBytes = 20_000_000 } = {}) {
  const id = careId(Number(odooTicketId));
  const listed = (await listOdooAttachments(id)).sort((a, b) => a.size - b.size);
  const files = [];
  const skipped = [];
  for (const a of listed) {
    if (files.length >= maxFiles || a.size > maxBytes) { skipped.push(a.name); continue; }
    const file = await readFile(id, a.id);
    files.push({ name: file.name || a.name, mime: file.mime, buffer: Buffer.from(file.base64, "base64") });
  }
  return { files, skipped };
}

/** A fetch-style Response with the file, for server/attachment-http.js to stream. */
export async function openOdooAttachment(id, attachmentId) {
  const file = await readFile(id, attachmentId);
  const bytes = Buffer.from(file.base64, "base64");
  return new Response(bytes, { headers: { "content-type": file.mime, "content-length": String(bytes.length) } });
}

// Photos the CUSTOMER attached to their recent messages, as base64 for the
// AI's draft: what zoho.fetchConversationImages gives.
const AI_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
export async function fetchOdooImages(id, conversation, { maxImages = 4, maxBytesEach = 6_000_000 } = {}) {
  const images = [];
  for (const m of [...conversation].reverse()) {
    if (m.direction === "out") continue;
    for (const a of m.attachments || []) {
      if (images.length >= maxImages) return images;
      if (!AI_IMAGE_RE.test(a.name || "")) continue;
      if (a.size && a.size > maxBytesEach) continue;
      try {
        const file = await readFile(id, a.id);
        if (file.base64) images.push({ name: a.name, mime: file.mime.split(";")[0], data: file.base64 });
      } catch {
        /* photo unavailable — the draft just proceeds without it */
      }
    }
  }
  return images;
}
