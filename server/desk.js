// server/desk.js
// One door for what the ticket routes do to a ticket, whichever system holds
// it. A ticket whose id is "odoo:<n>" lives in Odoo Helpdesk (odoo-desk.js);
// every other one is a Zoho Desk ticket (zoho.js), handled exactly as before.
//
// Odoo is taking over from Zoho a piece at a time. A ticket there can be made,
// read, answered, noted, renamed, moved between statuses, folded into another
// and put away.

import * as zoho from "./zoho.js";
import * as od from "./odoo-desk.js";
import { odooIsDesk, odooConfigured } from "./odoo-rpc.js";
import { withPassedOn, withCorrespondents, ownNotes, noteIdOf } from "./passed-on.js";
import { tellOdoo } from "./odoo-stages.js";

const either = (inZoho, inOdoo) => (id, ...rest) => (od.isOdooId(id) ? inOdoo(id, ...rest) : inZoho(id, ...rest));

// A ticket kept in Zoho can have tickets of Odoo's behind it: the one its
// first email opened there, the ones later emails opened. Once Zoho has done
// what was asked, Odoo is told, so their stage says the same (odoo-stages.js).
// That never fails and does not wait long: what was done in Zoho is done.
const thenTellOdoo = (act, what) => async (id, ...rest) => {
  const out = await act(id, ...rest);
  if (odooConfigured()) await tellOdoo(id, what(...rest));
  return out;
};

// ── a Zoho ticket's emails that came in through Odoo ─────────
// Mail reaches Odoo now. An email for a ticket kept in Zoho is stored on it as
// a note, the only thing Zoho's API lets Care add (passed-on.js). Everywhere a
// Zoho ticket is read here, those notes are what they are: messages of the
// conversation, with their files, and not notes of the team.

// A conversation shown without them would be missing something a customer
// wrote, with nothing to say so: when the notes cannot be read (asked twice),
// the conversation is not given either.
const zohoNotes = (id) => zoho.listTicketComments(id).catch(() => zoho.listTicketComments(id));

async function zohoConversation(id, opts) {
  const [messages, notes] = await Promise.all([zoho.getConversation(id, opts), zohoNotes(id)]);
  const all = withPassedOn(messages, notes);
  // A note holds what the email said. Who sent it and who was copied are still
  // in Odoo, where the email is: the agent needs both to answer everybody.
  // Odoo not answering costs those two lines, never the conversation.
  const reached = [...new Set(all.map((m) => m.odooTicket).filter(Boolean))];
  if (!reached.length || !odooConfigured()) return all;
  try {
    return withCorrespondents(all, await od.odooCorrespondents(reached));
  } catch (e) {
    console.error(`[odoo] ticket ${id}: who wrote and who was copied could not be read from Odoo (${e.message})`);
    return all;
  }
}

// The photos a customer sent, for the AI's draft: newest message first, as
// Zoho's own does. A photo on an email that came through Odoo is on its note.
async function zohoImages(id, conversation, { maxImages = 4, maxBytesEach = 6_000_000 } = {}) {
  const images = [];
  for (const m of [...conversation].reverse()) {
    if (images.length >= maxImages) break;
    const left = { maxImages: maxImages - images.length, maxBytesEach };
    const noteId = noteIdOf(m.id);
    if (!noteId) { images.push(...(await zoho.fetchConversationImages(id, [m], left))); continue; }
    for (const a of m.attachments || []) {
      if (images.length >= maxImages) break;
      if (!/\.(png|jpe?g|webp)$/i.test(a.name || "") || (a.size && a.size > maxBytesEach)) continue;
      try {
        const res = await zoho.openCommentAttachment(id, noteId, a.id);
        images.push({ name: a.name, mime: (res.headers.get("content-type") || "image/jpeg").split(";")[0], data: Buffer.from(await res.arrayBuffer()).toString("base64") });
      } catch {
        /* photo unavailable — the draft just proceeds without it */
      }
    }
  }
  return images;
}

// For the learner: the same emails among the threads, as what was written to us.
async function zohoThreadsForLearning(id, opts = {}) {
  const [read, notes] = await Promise.all([zoho.getThreadsForLearning(id, opts), zohoNotes(id)]);
  const clip = opts.clip ?? 2500;
  const mails = withPassedOn([], notes).map((m) => ({
    id: m.id, direction: "in", from: m.from, to: "", isForward: false, createdTime: m.createdTime,
    text: m.text.length > clip ? `${m.text.slice(0, clip)} […]` : m.text,
  }));
  if (!mails.length) return read;
  const threads = [...read.threads, ...mails].sort((a, b) => (String(a.createdTime || "") > String(b.createdTime || "") ? 1 : -1));
  return { threads, total: read.total + mails.length };
}

// ── reading ──────────────────────────────────────────────────
export const getConversation = either(zohoConversation, (id) => od.getOdooConversation(id));
export const listTicketComments = either(async (id) => ownNotes(await zoho.listTicketComments(id)), (id) => od.listOdooNotes(id));
export const listTicketAttachments = either(zoho.listTicketAttachments, (id) => od.listOdooAttachments(id));
export const fetchConversationImages = either(zohoImages, (id, conversation, opts) => od.fetchOdooImages(id, conversation, opts));
export const getTicketPhone = either(zoho.getTicketPhone, (id) => od.getOdooTicketPhone(id));

// A file is the ticket's in Odoo, whichever message or note it came with, so
// the three routes Zoho needs end at the same place. In Zoho, the file of a
// message that is kept as a note is that note's.
export const openTicketAttachment = either(zoho.openTicketAttachment, (id, attachmentId) => od.openOdooAttachment(id, attachmentId));
export const openThreadAttachment = either(
  (id, threadId, attachmentId, opts) => (noteIdOf(threadId) ? zoho.openCommentAttachment(id, noteIdOf(threadId), attachmentId, opts) : zoho.openThreadAttachment(id, threadId, attachmentId, opts)),
  (id, _threadId, attachmentId) => od.openOdooAttachment(id, attachmentId)
);
export const openCommentAttachment = either(zoho.openCommentAttachment, (id, _commentId, attachmentId) => od.openOdooAttachment(id, attachmentId));

// What the KB learner reads of a closed ticket (resolved-tickets.js).
export const getTicketForLearning = either(zoho.getTicketForLearning, (id) => od.getOdooTicketForLearning(id));
export const getThreadsForLearning = either(zohoThreadsForLearning, (id, opts) => od.getOdooThreadsForLearning(id, opts));

// ── changing ─────────────────────────────────────────────────
export const sendReply = either(zoho.sendReply, (id, reply) => od.sendOdooReply(id, reply));
export const addTicketComment = either(zoho.addTicketComment, (id, content, attachmentIds) => od.addOdooNote(id, content, attachmentIds));
export const uploadTicketAttachment = either(zoho.uploadTicketAttachment, (id, file) => od.uploadOdooAttachment(id, file));
export const updateTicketStatus = either(thenTellOdoo(zoho.updateTicketStatus, (status) => ({ status })), (id, status) => od.setOdooStatus(id, status));
export const updateTicketSubject = either(zoho.updateTicketSubject, (id, subject) => od.renameOdooTicket(id, subject));
// Odoo has no spam box and no bin: junk and deleted tickets are both archived
// there, in its "Cancelled" stage. What a Zoho ticket left in Odoo goes to
// that stage too.
export const markTicketSpam = either(thenTellOdoo(zoho.markTicketSpam, (isSpam = true) => (isSpam ? { gone: true } : null)), (id) => od.archiveOdooTicket(id));
export const moveTicketToTrash = either(thenTellOdoo(zoho.moveTicketToTrash, () => ({ gone: true })), (id) => od.archiveOdooTicket(id));

// Tickets are folded into one where they are kept: Odoo moves its own, Zoho
// its own. One of each cannot be made into one ticket, since neither system
// can take in the other's emails, and that is said instead of half-done.
export async function mergeTickets(primaryId, secondaryIds) {
  const all = [primaryId, ...(secondaryIds || [])];
  const inOdoo = all.filter(od.isOdooId).length;
  if (inOdoo === all.length) return od.mergeOdooTickets(primaryId, secondaryIds);
  if (inOdoo) {
    throw Object.assign(new Error("A new ticket (kept in Odoo) and an older one (kept in Zoho) cannot be merged into one"), { status: 422 });
  }
  return zoho.mergeTickets(primaryId, secondaryIds);
}

// ── a new ticket ─────────────────────────────────────────────
// Made from Care itself: the "New ticket" form, the website chat. It is opened
// where new tickets are kept — in Odoo with ODOO_DESK on, in Zoho otherwise —
// and comes back in the same shape from both.
export function createTicket(ticket) {
  return odooIsDesk() ? od.createOdooTicket(ticket) : zoho.createTicket(ticket);
}

// What the ticket's row needs besides the ticket itself: for one that lives in
// Odoo, Odoo's own number (how the rest of Care knows the two are the same).
export const ticketRowExtra = (ticket) => (od.isOdooId(ticket?.id) ? { odoo_ticket_id: od.odooNumber(ticket.id) } : undefined);

// ── not about one existing ticket: still Zoho's ──────────────
export { listTickets, openInlineImage, zohoConfigured } from "./zoho.js";
