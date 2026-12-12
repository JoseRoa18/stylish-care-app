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
//     whether a ticket is closed is read back from the stage;
//   · a reply is an email Care writes on the ticket and has Odoo send at once
//     (a mail.mail): it goes to exactly the people the agent chose, from the
//     team's own address at Odoo. Odoo's usual way of answering (message_post)
//     would also email every follower of the ticket, and Odoo makes a follower
//     of each address an email was sent to — care@ among them, whose mail
//     comes straight back into Odoo. Sending a mail directly needs a login
//     that is a settings admin there, which Care's is.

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

// Stage id → { name, closed, teams }, in Odoo's own order. A folded stage is
// how Odoo marks a ticket done; `teams` are the teams that use the stage.
const stages = () =>
  cached("stages", async () => {
    const rows = await odoo("helpdesk.stage", "search_read", [[]], { fields: ["name", "fold", "sequence", "team_ids"], order: "sequence", context: { active_test: false } });
    return new Map(rows.map((s) => [s.id, { id: s.id, name: s.name, closed: Boolean(s.fold), teams: s.team_ids || [] }]));
  });

// A message subtype's id, by its name in Odoo's own data: "mt_note" makes a
// message an internal note, "mt_comment" one the customer is meant to see.
const subtype = (name) =>
  cached(name, async () => {
    const rows = await odoo("ir.model.data", "search_read", [[["module", "=", "mail"], ["name", "=", name]]], { fields: ["res_id"], limit: 1 });
    return rows[0]?.res_id || null;
  });

// Team id → where its tickets are answered from: the team's own address at
// Odoo, the one that takes a customer's answer back to their ticket.
const teams = () =>
  cached("teams", async () => {
    const rows = await odoo("helpdesk.team", "search_read", [[]], { fields: ["name", "alias_email", "alias_domain_id"], context: { active_test: false } });
    return new Map(rows.map((t) => [t.id, { id: t.id, name: str(t.name), address: str(t.alias_email).toLowerCase(), aliasDomainId: refId(t.alias_domain_id) }]));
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

/**
 * The Odoo stage a ticket has to move to when Care gives it `status`, or null
 * when it can stay where it is. `stageList` is the team's stages in Odoo's
 * order. Only three things are told to Odoo: closed, waiting, being worked on.
 *
 * An open ticket nobody has taken stays in the first stage ("New"). It is
 * being worked on ("In Progress") once somebody is `assigned` to it in Odoo —
 * Care itself has no such thing as an assignee — or once it comes back from
 * waiting or from closed: somebody has dealt with it by then.
 */
export function stageFor(status, stageList, currentId, { assigned = false } = {}) {
  const current = stageList.find((s) => s.id === currentId);
  if (/closed/i.test(str(status))) {
    if (current?.closed) return null;
    const closed = stageList.filter((s) => s.closed);
    // "Cancelled" is folded too. It is not what closing a ticket means — but
    // it is what junk is: there was never a case to solve
    const cancelled = closed.find((s) => /cancel/i.test(s.name));
    if (/spam/i.test(str(status)) && cancelled) return cancelled.id;
    return (closed.find((s) => s !== cancelled) || closed[0])?.id ?? null;
  }
  const open = stageList.filter((s) => !s.closed);
  const hold = open.find((s) => /hold|wait/i.test(s.name));
  if (/hold|await|waiting|pending/i.test(str(status))) return hold && hold.id !== currentId ? hold.id : null;
  // any other status is an open ticket
  if (current && !current.closed && current.id !== hold?.id && !assigned) return null;
  const working = open.filter((s) => s.id !== hold?.id);
  const progress = (working.find((s) => /progress/i.test(s.name)) || working[working.length - 1] || open[0])?.id ?? null;
  return progress !== currentId ? progress : null;
}

/**
 * The stage for a ticket that is no longer one in Care: deleted, junk, or
 * folded into another. "Cancelled" where the team has such a stage; without
 * one, any stage that puts it away. Null when it is there already.
 */
export function stageWhenGone(stageList, currentId) {
  const closed = stageList.filter((s) => s.closed);
  const cancelled = closed.find((s) => /cancel/i.test(s.name));
  if (cancelled) return cancelled.id !== currentId ? cancelled.id : null;
  return closed.some((s) => s.id === currentId) ? null : closed[0]?.id ?? null;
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
    // Odoo keeps no channel. A ticket it opened from an email is "Email"; one
    // made from Care (a call, the website chat) keeps the channel Care gave it
    channel: str(known.channel) || "Email",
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

/**
 * Several tickets at once: Care's id → the ticket as Care shows it. One that
 * Odoo has archived or deleted is not in the answer. `known` holds what Care
 * already has for each, by the same id.
 */
export async function fetchOdooTickets(ids, known = new Map()) {
  const out = new Map();
  if (!ids.length) return out;
  const [rows, byStage] = await Promise.all([
    odoo("helpdesk.ticket", "search_read", [[["id", "in", ids.map(odooId)], ["active", "=", true]]], { fields: TICKET_FIELDS }),
    stages(),
  ]);
  for (const t of rows) out.set(careId(t.id), toCareTicket(t, byStage.get(refId(t.stage_id)), known.get(careId(t.id))));
  return out;
}

// ── what happened in Odoo since Care last looked (odoo-sync.js) ──
/**
 * The emails that reached tickets after message `afterId`, oldest first:
 * { id, ticketId (Care's), odooId (Odoo's), time (when Odoo got it), incoming,
 * first }. An email from one of the team's own logins is not the customer's.
 * `first` is the email a ticket was opened with — the one its webhook already
 * told Care about; any other came in on a ticket Odoo already had.
 */
export async function odooEmailsAfter(afterId, { limit = 300 } = {}) {
  const [rows, team] = await Promise.all([
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["message_type", "=", "email"], ["id", ">", Number(afterId) || 0]]], { fields: ["res_id", "create_date", "author_id"], order: "id asc", limit }),
    staff(),
  ]);
  if (!rows.length) return [];
  const tickets = await odoo("helpdesk.ticket", "search_read", [[["id", "in", [...new Set(rows.map((m) => m.res_id))]], ["active", "in", [true, false]]]], { fields: ["create_date"] });
  const made = new Map(tickets.map((t) => [t.id, t.create_date]));
  return rows.map((m) => ({ id: m.id, ticketId: careId(m.res_id), odooId: m.res_id, time: odooTime(m.create_date), incoming: !team.has(refId(m.author_id)), first: cameWith(made.get(m.res_id), m.create_date) }));
}

// Odoo opens a ticket and files the email that opened it in one go, so the two
// carry the same time. An email filed at any other moment came in on a ticket
// that was already there — the only kind there is on a ticket made by hand.
function cameWith(ticketCreated, messageCreated) {
  const a = Date.parse(odooTime(ticketCreated) || "");
  const b = Date.parse(odooTime(messageCreated) || "");
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2000;
}

/**
 * One email a ticket received, whole: who wrote it, what it says and the
 * files it brought (smallest first; one over `maxBytes`, or past `maxFiles`,
 * is named in `skipped` instead). Null when Odoo has no such email.
 */
export async function readOdooEmail(messageId, { maxFiles = 15, maxBytes = 20_000_000 } = {}) {
  const rows = await odoo("mail.message", "search_read", [[["id", "=", Number(messageId)], ["model", "=", "helpdesk.ticket"], ["message_type", "=", "email"]]], { fields: ["res_id", "create_date", "subject", "email_from", "body", "attachment_ids"], limit: 1 });
  const m = rows[0];
  if (!m) return null;
  const ids = m.attachment_ids || [];
  // only files that are on this ticket (readFile checks again, one by one)
  const listed = ids.length ? await odoo("ir.attachment", "search_read", [[["id", "in", ids], ["res_model", "=", "helpdesk.ticket"], ["res_id", "=", m.res_id]]], { fields: ["name", "file_size"] }) : [];
  const files = [];
  const skipped = [];
  for (const a of listed.sort((x, y) => (Number(x.file_size) || 0) - (Number(y.file_size) || 0))) {
    if (files.length >= maxFiles || (Number(a.file_size) || 0) > maxBytes) { skipped.push(a.name || "attachment"); continue; }
    const file = await readFile(careId(m.res_id), a.id);
    files.push({ name: file.name || a.name || "attachment", mime: file.mime, buffer: Buffer.from(file.base64, "base64") });
  }
  const from = customerOf("", m.email_from);
  return { id: m.id, odooId: m.res_id, subject: str(m.subject), name: from.name, email: from.email, html: str(m.body), time: odooTime(m.create_date), files, skipped };
}

/** The id of the newest thing written on any ticket: where "after this" starts. */
export async function lastOdooMessageId() {
  const rows = await odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"]]], { fields: ["create_date"], order: "id desc", limit: 1 });
  return rows[0]?.id || 0;
}

/** Odoo's own numbers of the tickets it has opened since `sinceIso`, oldest first. */
export async function odooTicketsSince(sinceIso) {
  const since = new Date(sinceIso).toISOString().slice(0, 19).replace("T", " "); // as Odoo writes a time
  const rows = await odoo("helpdesk.ticket", "search_read", [[["create_date", ">=", since], ["active", "=", true]]], { fields: ["create_date"], order: "id asc" });
  return rows.map((t) => ({ odooId: t.id, createdTime: odooTime(t.create_date) }));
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

// A contact of Odoo's as an address to show: "Name" <address>, the address
// alone when that is all it has, "" when it has none.
function contactAddress(p) {
  const address = mailbox(p?.email).address.toLowerCase();
  if (!address) return "";
  const name = str(p.name).replace(/"/g, "");
  return name && name.toLowerCase() !== address ? `"${name}" <${address}>` : address;
}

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
  const known = [...new Set((m.partner_ids || []).map((id) => ctx.addresses.get(id)).filter(Boolean))];
  let to, cc;
  if (incoming) {
    // Who an email that came in was written to, Odoo keeps only as the
    // recipients it knows as contacts, To and Cc together. The Cc of the
    // email that opened the ticket it keeps whole, on the ticket (and adds
    // the Cc of later ones to it): a known recipient there is one in copy.
    const copied = addressesIn(ctx.ticketCc);
    const sender = mailbox(m.email_from).address.toLowerCase();
    const inCc = (a) => copied.includes(mailbox(a).address.toLowerCase());
    to = known.filter((a) => !inCc(a) && mailbox(a).address.toLowerCase() !== sender).join(", ");
    cc = ctx.opening === m.id ? str(ctx.ticketCc) : known.filter(inCc).join(", ");
    // A later email with no recipient Odoo knows answered one of the team's:
    // those ask to be answered at the team's own address, which is no contact.
    if (!to && ctx.teamAddress && m.id !== ctx.opening) to = ctx.teamAddress;
  } else {
    // a reply Care sent is a mail with addresses of its own, not contacts of Odoo's
    const mail = ctx.sent?.get(m.id);
    to = str(mail?.to) || known.join(", ");
    cc = str(mail?.cc);
  }
  return {
    message: {
      id: String(m.id),
      direction: incoming ? "in" : "out",
      from: str(m.email_from),
      to,
      cc,
      author,
      createdTime,
      text: stripQuoted(htmlToText(m.body)),
      html: bodyHtml(m.body),
      attachments: files,
    },
  };
}

const MESSAGE_FIELDS = ["date", "create_date", "message_type", "subtype_id", "author_id", "email_from", "body", "attachment_ids", "partner_ids", "is_internal"];
// what is said on a ticket; "notification" is Odoo's own log of field changes
const SPOKEN = ["email", "comment", "email_outgoing", "auto_comment"];

// Everything said on the ticket, oldest first, already split into the
// customer-facing messages and the team's notes, each message with who it
// went to and who was copied, as far as Odoo keeps it (toCareMessage).
async function readThread(id) {
  const ticketId = odooId(id);
  const [rows, made] = await Promise.all([
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", ticketId], ["message_type", "in", SPOKEN]]], { fields: MESSAGE_FIELDS, order: "id asc" }),
    odoo("helpdesk.ticket", "search_read", [[["id", "=", ticketId], ["active", "in", [true, false]]]], { fields: ["description", "create_date", "partner_name", "partner_email", "email_cc", "team_id"], limit: 1 }),
  ]);
  const fileIds = [...new Set(rows.flatMap((m) => m.attachment_ids || []))];
  const outgoing = rows.filter((m) => m.message_type !== "email");
  const partnerIds = [...new Set(rows.flatMap((m) => m.partner_ids || []))];
  const [note, team, byTeam, fileRows, partnerRows, mailRows] = await Promise.all([
    subtype("mt_note"),
    staff(),
    teams(),
    fileIds.length ? odoo("ir.attachment", "search_read", [[["id", "in", fileIds], ["res_model", "=", "helpdesk.ticket"], ["res_id", "=", ticketId]]], { fields: ["name", "file_size"] }) : [],
    partnerIds.length ? odoo("res.partner", "read", [partnerIds, ["name", "email"]]) : [],
    outgoing.length ? odoo("mail.mail", "search_read", [[["mail_message_id", "in", outgoing.map((m) => m.id)]]], { fields: ["mail_message_id", "email_to", "email_cc"] }) : [],
  ]);
  const t = made[0];
  const ctx = {
    note,
    staff: team,
    files: new Map(fileRows.map((a) => [a.id, { id: String(a.id), name: a.name || "attachment", size: Number(a.file_size) || 0 }])),
    addresses: new Map(partnerRows.map((p) => [p.id, contactAddress(p)]).filter(([, a]) => a)),
    sent: new Map(mailRows.map((mail) => [refId(mail.mail_message_id), { to: str(mail.email_to), cc: str(mail.email_cc) }])),
    ticketCc: str(t?.email_cc),
    teamAddress: byTeam.get(refId(t?.team_id))?.address ? `"${SENDER_NAME}" <${byTeam.get(refId(t.team_id)).address}>` : "",
    // the email the ticket was opened with: the ticket's Cc is that email's
    opening: rows.find((m) => m.message_type === "email" && cameWith(t?.create_date, m.create_date))?.id,
  };
  const messages = [];
  const notes = [];
  let older = 0; // said before this ticket existed: it came with a ticket merged into this one
  for (const m of rows) {
    const one = toCareMessage(m, ctx);
    if (one.note) notes.push(one.note);
    else {
      messages.push(one.message);
      if (t && str(m.create_date) < str(t.create_date)) older++;
    }
  }
  // A ticket made by hand has no email that opened it. What was written when
  // it was made — the notes of a call, a visitor's chat message — is its
  // description, and is shown as the first thing said on it, as Zoho shows it.
  const byEmail = rows.some((m) => m.message_type === "email" && cameWith(t?.create_date, m.create_date));
  if (t && !byEmail && htmlToText(t.description)) {
    const who = customerOf(t.partner_name, t.partner_email);
    messages.splice(older, 0, {
      id: `opening-${ticketId}`,
      direction: "in",
      from: who.email ? `${who.name} <${who.email}>` : who.name,
      to: "",
      cc: "",
      author: who.name || "Customer",
      createdTime: odooTime(t.create_date),
      text: htmlToText(t.description),
      html: bodyHtml(t.description),
      attachments: [],
    });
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

// ── reads for the KB learner (server/resolved-tickets.js) ────
/**
 * The ticket as the learner first looks at it: what zoho.getTicketForLearning
 * gives, or null when Odoo no longer shows the ticket (archived or deleted).
 * The learner only asks about tickets Care lists as "Closed", and that is the
 * status it gets back while Odoo's stage agrees the ticket is closed; one
 * reopened in Odoo itself comes back open. When it was closed is left to
 * Care's own row (closedTime null): Odoo notes that moment a second apart,
 * and the learner tells a ticket that was closed again by exactly that time.
 */
export async function getOdooTicketForLearning(id) {
  const ticket = await fetchOdooTicket(id, { status: "Closed" });
  if (!ticket) return null;
  const { messages, notes } = await readThread(id);
  return {
    id: ticket.id,
    number: ticket.number,
    subject: ticket.subject,
    status: ticket.status,
    isSpam: false, // junk has a status of its own here (Closed Spam), which the learner never asks about
    closedTime: null,
    threadCount: messages.length,
    commentCount: notes.length,
    email: ticket.customerEmail,
    webUrl: ticket.webUrl,
  };
}

/**
 * What was said on the ticket, for the learner: what zoho.getThreadsForLearning
 * gives. Oldest first, each message with who it went to, long texts clipped;
 * a long ticket keeps its first two messages (the customer's question) plus
 * the newest. `skip({ direction, summary })` leaves a message out (the survey).
 */
export async function getOdooThreadsForLearning(id, { maxThreads = 20, clip = 2500, skip } = {}) {
  const { messages } = await readThread(id);
  const kept = messages.filter((m) => !(skip && skip({ direction: m.direction, summary: m.text })));
  const head = Math.min(2, maxThreads);
  const picked = kept.length <= maxThreads ? kept : [...kept.slice(0, head), ...kept.slice(kept.length - (maxThreads - head))];
  return {
    threads: picked.map((m) => ({
      id: m.id,
      direction: m.direction,
      from: m.from,
      to: m.to,
      isForward: false,
      createdTime: m.createdTime,
      text: m.text.length > clip ? `${m.text.slice(0, clip)} […]` : m.text,
    })),
    total: kept.length,
  };
}

/**
 * Odoo's own numbers of the tickets that have `q` in something said on them —
 * an email, a reply, a note — or in what was typed when they were made, the
 * ones written on last first: what zoho.searchTicketsContent looks through in
 * Zoho. They are numbers, not tickets, because Care finds its own ticket by
 * them: for one opened before tickets were kept in Odoo, that is its copy in
 * Zoho. Under three letters nothing is looked for.
 */
export async function searchOdooContent(q, { limit = 20 } = {}) {
  const s = str(q);
  if (s.length < 3) return [];
  const [said, typed] = await Promise.all([
    // a message is kept as HTML, where & < > are written as entities
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["message_type", "in", SPOKEN], ["body", "ilike", escapeHtml(s)]]], { fields: ["res_id"], order: "id desc", limit: limit * 10 }),
    odoo("helpdesk.ticket", "search_read", [[["description", "ilike", escapeHtml(s)]]], { fields: ["create_date"], order: "id desc", limit }),
  ]);
  return [...new Set([...said.map((m) => m.res_id), ...typed.map((t) => t.id)])].slice(0, limit);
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
    { fields: ["name", "ticket_ref", "partner_name", "partner_email", "description", "team_id", "create_date"], limit: 1 }
  );
  if (!rows.length) return null;
  const t = rows[0];
  const first = await odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", t.id], ["message_type", "=", "email"]]], { fields: ["body", "create_date"], order: "id asc", limit: 1 });
  // false for a ticket somebody made by hand, in Care or in Odoo: no email opened it
  t.opened_by_email = Boolean(first[0]) && cameWith(t.create_date, first[0].create_date);
  // no description: the first email on it is what the customer wrote
  if (!htmlToText(t.description) && first[0]?.body) t.description = first[0].body;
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

// ── changing a ticket ────────────────────────────────────────
// The name customers already see on the team's replies.
const SENDER_NAME = "Customer Service Stylish Sinks and Faucets";

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Plain text as HTML: a paragraph per blank line, line breaks kept, nothing read as a tag. */
export function textToHtml(text) {
  const t = String(text || "").replace(/\r\n?/g, "\n").trim();
  if (!t) return "";
  return t.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
}

/**
 * A ticket made from Care itself — the "New ticket" form, the website chat —
 * opened in Odoo: what zoho.createTicket does in Zoho, and it gives back the
 * same shape. It goes to the team that has an address of its own, because
 * that address is what a reply to the customer is sent from. `channel` is
 * Care's alone (Odoo keeps none): it comes back on the ticket for the caller
 * to store on the row.
 *
 * Odoo announces this ticket to Care like any other (its webhook). odoo.js
 * knows one that no email opened, and neither screens it for junk nor writes
 * over the row the caller makes.
 */
export async function createOdooTicket({ subject, description, email, name, phone, channel = "Phone" }) {
  if (!str(subject)) throw Object.assign(new Error("Missing subject"), { status: 400 });
  const all = [...(await teams()).values()].sort((a, b) => a.id - b.id);
  const team = all.find((t) => t.address) || all[0];
  if (!team) throw Object.assign(new Error("Odoo has no helpdesk team to put the ticket in"), { status: 502 });
  const address = addressesIn(email)[0] || "";
  const values = {
    name: str(subject).slice(0, 255),
    team_id: team.id,
    // Odoo makes the customer's contact from these two, as it does for an email
    partner_name: str(name) || (address ? address.split("@")[0] : "Customer"),
    description: textToHtml(description),
  };
  if (address) values.partner_email = address;
  if (str(phone)) values.partner_phone = str(phone);
  const id = await odoo("helpdesk.ticket", "create", [values]);
  const known = { channel: str(channel) || "Phone" };
  const ticket = await fetchOdooTicket(careId(id), known).catch(() => null);
  // made, whatever reading it back says: never a second ticket for one request
  return ticket || {
    id: careId(id), number: String(id), subject: values.name, status: "Open", channel: known.channel,
    customerName: values.partner_name, customerEmail: address, createdTime: new Date().toISOString(),
    modifiedTime: new Date().toISOString(), closedTime: null, customerResponseTime: new Date().toISOString(),
    webUrl: `${ODOO_BASE}/web#id=${id}&model=helpdesk.ticket&view_type=form`,
  };
}

/** Odoo's own number of a ticket Care lists as "odoo:<n>". */
export const odooNumber = (id) => odooId(id);

// "a@x.com, Bea <b@y.com>; a@x.com" → the addresses in it, once each
function addressesIn(v) {
  const found = String(Array.isArray(v) ? v.join(",") : v || "").match(new RegExp(ADDRESS.source, "g")) || [];
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

// The ids of files that are on THIS ticket, as numbers. An id of another
// ticket's file — or of anything else kept in Odoo — is refused: Care's login
// can read every file there, an agent only what is on the ticket they have open.
async function ownFiles(ticketId, attachmentIds) {
  const ids = [...new Set((attachmentIds || []).map(Number))];
  if (!ids.length) return [];
  if (ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw Object.assign(new Error("Invalid attachment"), { status: 400 });
  const rows = await odoo("ir.attachment", "search_read", [[["id", "in", ids], ["res_model", "=", "helpdesk.ticket"], ["res_id", "=", ticketId]]], { fields: ["name"] });
  if (rows.length !== ids.length) throw Object.assign(new Error("That file is not on this ticket"), { status: 404 });
  return ids;
}

/**
 * A file put on the ticket so that a reply or a note can carry it: what
 * zoho.uploadTicketAttachment gives. It is the ticket's from then on, sent or not.
 */
export async function uploadOdooAttachment(id, { buffer, filename, mime }) {
  const t = await readTicket(id, ["name"]);
  const name = str(filename) || "attachment";
  const bytes = Buffer.from(buffer);
  const values = { name, datas: bytes.toString("base64"), res_model: "helpdesk.ticket", res_id: t.id };
  if (str(mime)) values.mimetype = str(mime).split(";")[0].trim();
  const fileId = await odoo("ir.attachment", "create", [values], {}, { timeoutMs: 60_000 });
  return { id: String(fileId), name, size: bytes.length };
}

/**
 * The email Odoo is asked to send for a reply: the values of a mail.mail on
 * the ticket. `ticket` is Odoo's record, `team` where it is answered from,
 * `last` the customer's latest email (the one being answered) and `comment`
 * the id of the subtype customers see. `attachmentIds` are already checked.
 */
export function replyValues({ ticket, team, last, comment }, { to, cc, content, contentType = "html", attachmentIds = [] }) {
  const recipients = addressesIn(to);
  if (!recipients.length) throw Object.assign(new Error("Missing customer email address for reply."), { status: 400 });
  if (!str(content)) throw Object.assign(new Error("Empty reply"), { status: 400 });
  if (!team?.address) {
    const which = team ? `Odoo's team "${team.name}" has` : "This ticket has no team in Odoo, and so";
    throw Object.assign(new Error(`${which} no email address to reply from`), { status: 422 });
  }
  const html = contentType === "html" ? String(content) : textToHtml(content);
  const sender = `"${SENDER_NAME}" <${team.address}>`;
  const subject = str(ticket.name) || "(no subject)";
  const copies = addressesIn(cc).filter((a) => !recipients.includes(a));
  const values = {
    model: "helpdesk.ticket",
    res_id: ticket.id,
    message_type: "email_outgoing",
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    body: html, // what the ticket shows
    body_html: html, // what is sent
    email_from: sender,
    reply_to: sender, // the answer comes back to the team's address, and so to the ticket
    email_to: recipients.join(", "),
    is_notification: true, // the message stays on the ticket
    auto_delete: false, // and so does the mail: its state says whether it left
  };
  if (comment) values.subtype_id = comment;
  if (copies.length) values.email_cc = copies.join(", ");
  if (attachmentIds.length) values.attachment_ids = [[6, 0, attachmentIds]];
  if (last?.id) values.parent_id = last.id;
  if (str(last?.message_id)) {
    // so the customer's mail program files it under the email it answers
    values.references = str(last.message_id);
    values.headers = JSON.stringify({ "In-Reply-To": str(last.message_id) });
  }
  if (team.aliasDomainId) values.record_alias_domain_id = team.aliasDomainId;
  if (refId(ticket.company_id)) values.record_company_id = refId(ticket.company_id);
  return values;
}

// Has Odoo send the mail now, and gives the id of its message on the ticket.
// A reply only counts as sent when Odoo says it left. One Odoo says did not
// leave is taken off the ticket, so the conversation never shows a reply the
// customer did not get; one Odoo never answered about is left for a person to
// look at, since it may have gone.
async function deliver(mailId) {
  let unanswered = null;
  try {
    await odoo("mail.mail", "send", [[mailId]], {}, { timeoutMs: 60_000 });
  } catch (e) {
    unanswered = e;
  }
  const rows = await odoo("mail.mail", "search_read", [[["id", "=", mailId]]], { fields: ["state", "failure_reason", "mail_message_id"], limit: 1 });
  const mail = rows[0];
  if (mail?.state === "sent") return String(refId(mail.mail_message_id));
  // Odoo answering with an error undid the sending; no answer at all says nothing
  const sure = mail?.state === "exception" || !unanswered || typeof unanswered.odoo === "string";
  const why = (str(mail?.failure_reason) || unanswered?.message || "Odoo did not send it").split("\n")[0].slice(0, 200);
  if (!mail || !sure) {
    throw Object.assign(new Error(`Odoo did not confirm the reply was sent (${why}). Look at the conversation before sending it again.`), { status: 502 });
  }
  await odoo("mail.message", "unlink", [[refId(mail.mail_message_id)]]).catch((e) => console.error(`[odoo] a reply that was not sent is still on its ticket: ${e.message}`));
  throw Object.assign(new Error(`The reply was not sent: ${why}`), { status: 502 });
}

/** Emails the customer from the ticket: what zoho.sendReply does. Gives { id } of the new message. */
export async function sendOdooReply(id, reply) {
  const t = await readTicket(id, ["name", "team_id", "company_id"]);
  const [byTeam, comment, files, emails] = await Promise.all([
    teams(),
    subtype("mt_comment"),
    ownFiles(t.id, reply?.attachmentIds),
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", t.id], ["message_type", "=", "email"]]], { fields: ["message_id"], order: "id desc", limit: 1 }),
  ]);
  const values = replyValues({ ticket: t, team: byTeam.get(refId(t.team_id)), last: emails[0], comment }, { ...reply, attachmentIds: files });
  const mailId = await odoo("mail.mail", "create", [values]);
  return { id: await deliver(mailId) };
}

/** A note only the team sees: what zoho.addTicketComment does. Nobody is emailed. */
export async function addOdooNote(id, content, attachmentIds) {
  const ticketId = odooId(id);
  const files = await ownFiles(ticketId, attachmentIds);
  if (!str(content) && !files.length) throw Object.assign(new Error("Empty note"), { status: 400 });
  const posted = await odoo("helpdesk.ticket", "message_post", [[ticketId]], {
    body: textToHtml(content),
    body_is_html: true,
    message_type: "comment",
    subtype_xmlid: "mail.mt_note",
    attachment_ids: files,
    // writing a note must not make Care's login a follower of the ticket,
    // who would then be emailed everything the customer writes
    context: { mail_post_autofollow_author_skip: true, mail_create_nosubscribe: true },
  });
  return { id: String(Array.isArray(posted) ? posted[0] : posted) };
}

/**
 * Care's status, told to Odoo as far as Odoo can hold it: the ticket moves to
 * the stage that says closed, waiting or being worked on. The status itself
 * stays Care's (statusFor reads it back).
 */
export async function setOdooStatus(id, status) {
  if (!str(status)) throw Object.assign(new Error("Missing status"), { status: 400 });
  const t = await readTicket(id, ["stage_id", "team_id", "user_id"]);
  const next = stageFor(status, await odooStagesOf(refId(t.team_id)), refId(t.stage_id), { assigned: Boolean(refId(t.user_id)) });
  if (next) await odoo("helpdesk.ticket", "write", [[t.id], { stage_id: next }]);
  return { status: str(status) };
}

/** The stages a team's tickets move between, in Odoo's order: [{ id, name, closed }]. */
export async function odooStagesOf(teamId) {
  const all = [...(await stages()).values()];
  const own = all.filter((s) => !s.teams.length || s.teams.includes(teamId));
  return own.length ? own : all;
}

// ── who wrote, and who was copied ────────────────────────────
/**
 * For tickets by Odoo's own id: the emails that reached each, and who they
 * were copied to → id → { cc, emails: [{ name, email, time, to }] }, emails in
 * the order they came.
 *
 * Odoo keeps the Cc of the emails that reach a ticket on the ticket, as one
 * list. Who an email was addressed to it does not keep as such: only the
 * people among its recipients that it knows as contacts, To and Cc together.
 * `to` is those, less the Cc and the sender — whoever else it was addressed
 * to is not in it. Asked while a conversation is being opened, so it does not
 * wait long.
 */
export async function odooCorrespondents(odooTicketIds, { timeoutMs = 6000 } = {}) {
  const ids = [...new Set((odooTicketIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const [tickets, emails] = await Promise.all([
    odoo("helpdesk.ticket", "search_read", [[["id", "in", ids], ["active", "in", [true, false]]]], { fields: ["email_cc"] }, { timeoutMs }),
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "in", ids], ["message_type", "=", "email"]]], { fields: ["res_id", "email_from", "date", "partner_ids"], order: "id asc" }, { timeoutMs }),
  ]);
  const known = [...new Set(emails.flatMap((m) => m.partner_ids || []))];
  const contacts = new Map((known.length ? await odoo("res.partner", "read", [known], { fields: ["name", "email"] }, { timeoutMs }) : []).map((p) => [p.id, p]));
  for (const t of tickets) out.set(t.id, { cc: str(t.email_cc), copied: new Set(addressesIn(t.email_cc)), emails: [] });
  for (const m of emails) {
    const ticket = out.get(m.res_id);
    const who = mailbox(m.email_from);
    if (!ticket || !who.address) continue;
    const from = who.address.toLowerCase();
    const to = [];
    for (const id of m.partner_ids || []) {
      const shown = contactAddress(contacts.get(id));
      const address = mailbox(shown).address;
      if (!address || address === from || ticket.copied.has(address) || to.includes(shown)) continue;
      to.push(shown);
    }
    ticket.emails.push({ name: who.name || who.address, email: from, time: odooTime(m.date), to });
  }
  for (const t of out.values()) delete t.copied;
  return out;
}

// ── where tickets stand in Odoo (odoo-stages.js) ─────────────
/**
 * Odoo's ticket id → { id, stageId, stage, closed, teamId, assigned, archived },
 * archived tickets included. With `ids`, those tickets (one Odoo no longer has
 * is not in the answer); with `open`, every ticket in a stage that is not a
 * closed one; with neither, all of them.
 */
export async function odooStandings({ ids, open = false } = {}) {
  const domain = [["active", "in", [true, false]]];
  if (ids) {
    if (!ids.length) return new Map();
    domain.push(["id", "in", ids.map(Number)]);
  }
  if (open) domain.push(["stage_id.fold", "=", false]);
  const [rows, byStage] = await Promise.all([
    odoo("helpdesk.ticket", "search_read", [domain], { fields: ["stage_id", "team_id", "user_id", "active"], order: "id asc" }),
    stages(),
  ]);
  return new Map(rows.map((t) => {
    const stage = byStage.get(refId(t.stage_id));
    return [t.id, { id: t.id, stageId: refId(t.stage_id), stage: stage?.name || refName(t.stage_id), closed: Boolean(stage?.closed), teamId: refId(t.team_id), assigned: Boolean(refId(t.user_id)), archived: t.active === false }];
  }));
}

/**
 * Moves tickets to a stage, archived ones too. Odoo writes the change on each
 * ticket's history; nobody is emailed, unless a stage is given an email of its
 * own in Odoo.
 */
export async function moveOdooTickets(odooTicketIds, stageId) {
  if (!odooTicketIds.length) return;
  await odoo("helpdesk.ticket", "write", [odooTicketIds.map(Number), { stage_id: stageId }]);
}

export async function renameOdooTicket(id, subject) {
  if (!str(subject)) throw Object.assign(new Error("Missing subject"), { status: 400 });
  await odoo("helpdesk.ticket", "write", [[odooId(id)], { name: str(subject) }]);
  return { subject: str(subject) };
}

/**
 * Takes the ticket out of sight: archived in Odoo, where it can be restored.
 * Odoo has no spam box and no bin, so junk and deleted tickets both end here,
 * in the stage that says there is no case ("Cancelled") — whoever looks for
 * archived tickets in Odoo must not find it as one still to be answered.
 */
export async function archiveOdooTicket(id) {
  const ticketId = odooId(id);
  const values = { active: false };
  try {
    const t = await readTicket(id, ["stage_id", "team_id"]);
    const next = stageWhenGone(await odooStagesOf(refId(t.team_id)), refId(t.stage_id));
    if (next) values.stage_id = next;
  } catch (e) {
    if (e.status === 404) throw e;
    // the stage is not worth failing for: the ticket is put away all the same
    console.error(`[odoo] ticket ${ticketId}: archived without its stage being changed (${e.message})`);
  }
  await odoo("helpdesk.ticket", "write", [[ticketId], values]);
  return { archived: true };
}

// ── folding tickets into one ─────────────────────────────────
// Odoo's own merge is an extra app (Data Cleaning) that is not installed, so
// Care does what it would do. A message or a file belongs to a ticket by one
// number on it: everything said on the other ticket, and every file on it, is
// handed to the ticket that stays, and the other is archived. A customer who
// later answers an email that was on the other ticket reaches the one that
// stays, since Odoo files an answer where the message it answers is. Odoo lets
// only a settings admin move a message, which Care's login is.

/**
 * Folds `secondaryIds` into `primaryId`: what zoho.mergeTickets does. Nobody
 * is emailed. Each ticket folded in leaves a note on the one that stays saying
 * which it was — with what was typed when it was made, if no email opened it:
 * that is not a message, and would be left behind. Stopped halfway (Odoo not
 * answering), it can be asked for again: what has moved stays moved.
 */
export async function mergeOdooTickets(primaryId, secondaryIds) {
  const into = odooId(primaryId);
  const others = [...new Set((secondaryIds || []).map(odooId))].filter((n) => n !== into);
  if (!others.length) throw Object.assign(new Error("No tickets selected to merge"), { status: 400 });
  const rows = await odoo("helpdesk.ticket", "search_read", [[["id", "in", [into, ...others]], ["active", "in", [true, false]]]], { fields: ["name", "description", "create_date", "partner_name", "partner_email", "active"] });
  const byId = new Map(rows.map((t) => [t.id, t]));
  // every one of them has to be there before anything is moved
  const gone = [into, ...others].find((n) => !byId.has(n) || (n === into && !byId.get(n).active));
  if (gone) throw Object.assign(new Error(`Ticket #${gone} is not in Odoo any more: nothing was merged`), { status: 404 });
  for (const n of others) await foldInto(byId.get(into), byId.get(n));
  return { merged: others.length };
}

async function foldInto(primary, other) {
  const [said, files, moved] = await Promise.all([
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", other.id], ["message_type", "in", SPOKEN]]], { fields: ["message_type", "create_date"], order: "id asc" }),
    odoo("ir.attachment", "search_read", [[["res_model", "=", "helpdesk.ticket"], ["res_id", "=", other.id]]], { fields: ["name"] }),
    // the email it was opened with may be on the other ticket already, from a merge that stopped halfway
    odoo("mail.message", "search_read", [[["model", "=", "helpdesk.ticket"], ["res_id", "=", primary.id], ["message_type", "=", "email"]]], { fields: ["message_type", "create_date"] }),
  ]);
  const byEmail = [...said, ...moved].some((m) => m.message_type === "email" && cameWith(other.create_date, m.create_date));
  const typed = byEmail ? "" : htmlToText(other.description);
  // the files first: a message only shows the files that are on its own ticket
  if (files.length) await odoo("ir.attachment", "write", [files.map((a) => a.id), { res_id: primary.id }]);
  if (said.length) await odoo("mail.message", "write", [said.map((m) => m.id), { res_id: primary.id, record_name: str(primary.name) }]);
  const who = customerOf(other.partner_name, other.partner_email);
  const from = who.name && who.email ? `${who.name} (${who.email})` : who.name || who.email;
  await addOdooNote(careId(primary.id), `Ticket #${other.id} "${str(other.name)}"${from ? `, from ${from},` : ""} was merged into this one.${typed ? `\n\nIt was opened with:\n\n${typed}` : ""}`);
  if (other.active) await odoo("helpdesk.ticket", "write", [[other.id], { active: false }]);
  // For whoever opens the emptied ticket in Odoo. Logged as Odoo logs its own
  // changes, so it is not taken for something said on the ticket — and not
  // worth failing a merge that is already done.
  await odoo("helpdesk.ticket", "message_post", [[other.id]], {
    body: textToHtml(`Merged into ticket #${primary.id} "${str(primary.name)}" from Care. What was said on this ticket, and its files, are there now.`),
    body_is_html: true,
    message_type: "notification",
    subtype_xmlid: "mail.mt_note",
    context: { mail_post_autofollow_author_skip: true, mail_create_nosubscribe: true },
  }).catch((e) => console.error(`[odoo] ticket ${other.id}: merged into ${primary.id}, but that could not be written on it (${e.message})`));
}
