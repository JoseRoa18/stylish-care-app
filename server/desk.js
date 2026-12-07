// server/desk.js
// One door for what the ticket routes do to a ticket, whichever system holds
// it. A ticket whose id is "odoo:<n>" lives in Odoo Helpdesk (odoo-desk.js);
// every other one is a Zoho Desk ticket (zoho.js), handled exactly as before.
//
// Odoo is taking over from Zoho a piece at a time. A ticket there can be read,
// answered, noted, renamed, moved between statuses and put away; folding two
// into one cannot be done yet, and says so instead of handing an Odoo id to Zoho.

import * as zoho from "./zoho.js";
import * as od from "./odoo-desk.js";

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

// ── not about one existing ticket: still Zoho's ──────────────
export { listTickets, createTicket, openInlineImage, zohoConfigured } from "./zoho.js";
