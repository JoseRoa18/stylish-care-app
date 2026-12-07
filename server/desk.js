// server/desk.js
// One door for what the ticket routes do to a ticket, whichever system holds
// it. A ticket whose id is "odoo:<n>" lives in Odoo Helpdesk (odoo-desk.js);
// every other one is a Zoho Desk ticket (zoho.js), handled exactly as before.
//
// Odoo is taking over from Zoho a piece at a time. A ticket there can be made,
// read, answered, noted, renamed, moved between statuses and put away; folding
// two into one cannot be done yet, and says so instead of handing an Odoo id
// to Zoho.

import * as zoho from "./zoho.js";
import * as od from "./odoo-desk.js";
import { odooIsDesk } from "./odoo-rpc.js";

const either = (inZoho, inOdoo) => (id, ...rest) => (od.isOdooId(id) ? inOdoo(id, ...rest) : inZoho(id, ...rest));

const notYet = (what) => async () => {
  throw Object.assign(new Error(`${what} is not available yet for a ticket that lives in Odoo`), { status: 501 });
};

// ── reading ──────────────────────────────────────────────────
export const getConversation = either(zoho.getConversation, (id) => od.getOdooConversation(id));
export const listTicketComments = either(zoho.listTicketComments, (id) => od.listOdooNotes(id));
export const listTicketAttachments = either(zoho.listTicketAttachments, (id) => od.listOdooAttachments(id));
export const fetchConversationImages = either(zoho.fetchConversationImages, (id, conversation, opts) => od.fetchOdooImages(id, conversation, opts));
export const getTicketPhone = either(zoho.getTicketPhone, (id) => od.getOdooTicketPhone(id));

// A file is the ticket's in Odoo, whichever message or note it came with, so
// the three routes Zoho needs end at the same place.
export const openTicketAttachment = either(zoho.openTicketAttachment, (id, attachmentId) => od.openOdooAttachment(id, attachmentId));
export const openThreadAttachment = either(zoho.openThreadAttachment, (id, _threadId, attachmentId) => od.openOdooAttachment(id, attachmentId));
export const openCommentAttachment = either(zoho.openCommentAttachment, (id, _commentId, attachmentId) => od.openOdooAttachment(id, attachmentId));

// ── changing ─────────────────────────────────────────────────
export const sendReply = either(zoho.sendReply, (id, reply) => od.sendOdooReply(id, reply));
export const addTicketComment = either(zoho.addTicketComment, (id, content, attachmentIds) => od.addOdooNote(id, content, attachmentIds));
export const uploadTicketAttachment = either(zoho.uploadTicketAttachment, (id, file) => od.uploadOdooAttachment(id, file));
export const updateTicketStatus = either(zoho.updateTicketStatus, (id, status) => od.setOdooStatus(id, status));
export const updateTicketSubject = either(zoho.updateTicketSubject, (id, subject) => od.renameOdooTicket(id, subject));
// Odoo has no spam box and no bin: junk and deleted tickets are both archived there.
export const markTicketSpam = either(zoho.markTicketSpam, (id) => od.archiveOdooTicket(id));
export const moveTicketToTrash = either(zoho.moveTicketToTrash, (id) => od.archiveOdooTicket(id));

export function mergeTickets(primaryId, secondaryIds) {
  if ([primaryId, ...(secondaryIds || [])].some(od.isOdooId)) return notYet("Merging")();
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
