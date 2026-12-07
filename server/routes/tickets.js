// server/routes/tickets.js
import express, { Router } from "express";
import {
  listTickets,
  getConversation,
  sendReply,
  updateTicketStatus,
  updateTicketSubject,
  markTicketSpam,
  moveTicketToTrash,
  listTicketComments,
  addTicketComment,
  openCommentAttachment,
  listTicketAttachments,
  openTicketAttachment,
  openThreadAttachment,
  uploadTicketAttachment,
  openInlineImage,
  fetchConversationImages,
  mergeTickets,
  getTicketPhone,
  createTicket,
  ticketRowExtra,
  zohoConfigured,
} from "../desk.js";
import { upsertTickets } from "../tickets-sync.js";
import { getCallHistory, getVoicemails, getSms } from "../ringcentral.js";
import { generateDraft, improveDraft } from "../gemini.js";
import { getSettings, saveSettings, appendSignature } from "../settings.js";
import { searchOrdersByEmail } from "../wix.js";
import { lookupOrders, extractOrderNumbers, extractEmails } from "../shipstation.js";
import { lookupWayfairPos } from "../wayfair.js";
import { lookupWalmartOrders, extractWalmartNumbers } from "../walmart.js";
import { isBazaarvoiceAlert, parseAndDraft } from "../bazaarvoice.js";
import { retrieveRelevant } from "../retrieval.js";
import { touchTicket, removeTicketRow, relatedTickets, mergedRow } from "../tickets-sync.js";
import { isOdooId } from "../odoo-desk.js";
import { SPAM_STATUS } from "../spam.js";
import { recordFeedback, recordSend } from "../feedback.js";
import { sendSurvey } from "../surveys.js";
import { supabase } from "../supabase.js";
import { sendZohoFile, sendFileError, fileOptions, rasterImageType } from "../attachment-http.js";

const router = Router();

// GET /api/tickets — awaiting-response tickets
router.get("/", async (req, res) => {
  if (!zohoConfigured()) {
    return res.json({ configured: false, tickets: [] });
  }
  try {
    const tickets = await listTickets({ limit: Number(req.query.limit) || 25 });
    res.json({ configured: true, tickets, fetchedAt: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tickets/:id/conversation
router.get("/:id/conversation", async (req, res) => {
  try {
    const conversation = await getConversation(req.params.id);
    res.json({ conversation });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/draft  { ticket }
router.post("/:id/draft", async (req, res) => {
  try {
    const ticket = req.body.ticket;
    if (!ticket) return res.status(400).json({ error: "Missing ticket payload" });
    const instructions = String(req.body.instructions || "").trim();
    const conversation = await getConversation(req.params.id);
    // order numbers mentioned in the subject + the customer's messages
    const orderText = `${ticket.subject || ""} ${conversation.filter((m) => m.direction !== "out").map((m) => m.text || "").join(" ")}`;
    const orderNums = extractOrderNumbers(orderText);
    // who the ticket is from — forwarded tickets carry the shop mailbox as the
    // sender and the real customer only inside the body, so take both
    const who = {
      emails: [ticket.customerEmail, ...extractEmails(orderText)].filter(Boolean),
      names: [ticket.contactName, ticket.customerName].filter(Boolean),
    };
    // retrieve KB, the customer's photos, their Wix store orders (by email),
    // and ShipStation shipments (by order number) — ground the reply in all
    const walmartNums = extractWalmartNumbers(orderText);
    const [kb, images, orders, shipments, wayfairPos, walmartOrders, notes] = await Promise.all([
      retrieveRelevant({ ticket, conversation }, 8),
      fetchConversationImages(req.params.id, conversation),
      ticket.customerEmail ? searchOrdersByEmail(ticket.customerEmail).catch(() => []) : [],
      orderNums.length ? lookupOrders(orderNums, who).catch(() => []) : [],
      orderNums.length ? lookupWayfairPos(orderNums).catch(() => []) : [],
      walmartNums.length ? lookupWalmartOrders(walmartNums).catch(() => []) : [],
      // the team's own notes on the ticket — where a decision that was already
      // made ("approved a full refund") is written down, if it is written down
      // anywhere. Without these the draft can contradict what was agreed.
      listTicketComments(req.params.id).catch(() => []),
    ]);
    const result = await generateDraft({ ticket, conversation, kb, images, orders, shipments, wayfairPos, walmartOrders, notes, instructions });
    // append the official signature so every AI draft ends consistently
    try {
      const { signature } = await getSettings();
      result.draft = appendSignature(result.draft, signature);
    } catch { /* signature optional */ }
    res.json({
      ...result, // draft, needsHuman, intent, confidence, kbCovered, sensitive, lane, label
      conversation,
      usedKb: kb.map((a) => ({ id: a.id, title: a.title, source: a.source, score: a._score })),
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/create — open a new ticket from the app. With
// sendEmail:true the description is also emailed to the customer as the
// ticket's first reply (signature auto-appended, optional cc).
router.post("/create", async (req, res) => {
  try {
    const { subject, description, email, name, phone, channel, cc, sendEmail } = req.body;
    if (!subject?.trim()) return res.status(400).json({ error: "Missing subject" });
    const ticket = await createTicket({ subject, description, email, name, phone, channel });
    // show up in the inbox list immediately (don't wait for the next sync)
    try { await upsertTickets([ticket], ticketRowExtra(ticket)); } catch { /* next sync adds it */ }

    let emailed = false;
    if (sendEmail && email?.trim() && description?.trim()) {
      const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      let html = `<p>${esc(description.trim()).replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>")}</p>`;
      try {
        const { signature } = await getSettings();
        html = appendSignature(html, signature);
      } catch { /* signature optional */ }
      await sendReply(ticket.id, { to: email.trim(), cc, content: html, contentType: "html" });
      emailed = true;
    }
    res.json({ ok: true, ticket, emailed });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET/PUT /api/tickets/settings — app settings (currently the signature).
router.get("/settings", async (_req, res) => {
  try {
    res.json(await getSettings());
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});
router.put("/settings", async (req, res) => {
  try {
    const patch = {};
    if (typeof req.body.signature === "string") patch.signature = req.body.signature;
    // saveSettings validates the numbers; without this the targets the
    // Settings dialog sends were silently dropped
    if (req.body.targets && typeof req.body.targets === "object") patch.targets = req.body.targets;
    if (typeof req.body.surveysEnabled === "boolean") patch.surveysEnabled = req.body.surveysEnabled;
    res.json(await saveSettings(patch));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET/POST /api/tickets/:id/notes — private internal notes (Zoho comments).
router.get("/:id/notes", async (req, res) => {
  try {
    res.json({ notes: await listTicketComments(req.params.id) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});
router.post("/:id/notes", async (req, res) => {
  try {
    const { content, attachmentIds } = req.body;
    if (!content?.trim() && !(attachmentIds || []).length)
      return res.status(400).json({ error: "Empty note" });
    await addTicketComment(req.params.id, content, attachmentIds);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET …/comments/:commentId/attachments/:attId/download — note image/file.
// Streamed with safe headers (see server/attachment-http.js); ?dl=1 downloads.
router.get("/:id/comments/:commentId/attachments/:attId/download", async (req, res) => {
  try {
    const { id, commentId, attId } = req.params;
    await sendZohoFile(req, res, (signal) => openCommentAttachment(id, commentId, attId, { signal }), fileOptions(req));
  } catch (err) {
    sendFileError(res, err);
  }
});

// POST /api/tickets/:id/improve  { draft } — polish a hand-written reply.
router.post("/:id/improve", async (req, res) => {
  try {
    const { draft } = req.body;
    if (!draft?.trim()) return res.status(400).json({ error: "Empty draft" });
    res.json(await improveDraft({ draft }));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/send  { to, content, contentType?, feedback? }
router.post("/:id/send", async (req, res) => {
  try {
    const { to, cc, content, contentType, feedback, attachmentIds, origin } = req.body;
    if (!content?.trim()) return res.status(400).json({ error: "Empty reply" });
    const result = await sendReply(req.params.id, { to, cc, content, contentType, attachmentIds });
    // Feedback loop: record how much the agent changed the AI draft. Best-effort
    // — a failure here must never affect the customer-facing send.
    let measured = null;
    if (feedback?.aiDraft) {
      try {
        measured = await recordFeedback({
          ticket: { id: req.params.id, number: feedback.ticketNumber },
          aiDraft: feedback.aiDraft,
          sentText: content,
          intent: feedback.intent,
          confidence: feedback.confidence,
          lane: feedback.lane,
          sensitive: feedback.sensitive,
          kbCovered: feedback.kbCovered,
          kbUsed: feedback.kbUsed,
        });
      } catch { /* ignore — sending already succeeded */ }
    }
    // who wrote it, for the KB learner — every send, not only AI drafts
    try {
      await recordSend({
        ticketId: req.params.id,
        threadId: result?.id,
        // a draft restored after a reload started from the AI too, unmeasured
        origin: { ...(origin || {}), ai: Boolean(feedback?.aiDraft || origin?.aiRestored) },
        editClass: measured?.editClass || null,
      });
    } catch { /* ignore — sending already succeeded */ }
    res.json({ sent: true, result });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tickets/inline-image?src=… — proxy a Zoho inline email image (their
// signed relative URLs only resolve inside Zoho's UI). Declared before the
// /:id routes; the src path is strictly validated in openInlineImage.
// Only raster image types pass (415 otherwise): email links can point here, so
// it must never answer with something a browser would run as a page.
router.get("/inline-image", async (req, res) => {
  try {
    const src = String(req.query.src || "");
    await sendZohoFile(req, res, (signal) => openInlineImage(src, { signal }), {
      name: "image",
      type: (zres) => rasterImageType(zres.headers.get("content-type")),
      maxAge: 86400,
    });
  } catch (err) {
    sendFileError(res, err);
  }
});

// GET /api/tickets/:id/attachments — all files on the ticket.
router.get("/:id/attachments", async (req, res) => {
  try {
    res.json({ attachments: await listTicketAttachments(req.params.id) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tickets/:id/attachments/:attId/download — proxy the binary so the
// browser can open/preview it (Zoho's own URLs require the OAuth header).
router.get("/:id/attachments/:attId/download", async (req, res) => {
  try {
    const { id, attId } = req.params;
    await sendZohoFile(req, res, (signal) => openTicketAttachment(id, attId, { signal }), fileOptions(req));
  } catch (err) {
    sendFileError(res, err);
  }
});

// GET …/threads/:threadId/attachments/:attId/download — proxy a file that
// belongs to ONE message (different Zoho namespace than ticket attachments).
router.get("/:id/threads/:threadId/attachments/:attId/download", async (req, res) => {
  try {
    const { id, threadId, attId } = req.params;
    await sendZohoFile(req, res, (signal) => openThreadAttachment(id, threadId, attId, { signal }), fileOptions(req));
  } catch (err) {
    sendFileError(res, err);
  }
});

// POST /api/tickets/:id/attachments?name=foo.jpg — upload to attach on a
// reply. Body is the RAW file bytes (no multipart parsing needed server-side).
router.post(
  "/:id/attachments",
  express.raw({ type: () => true, limit: "15mb" }),
  async (req, res) => {
    try {
      if (!req.body?.length) return res.status(400).json({ error: "Empty file" });
      const up = await uploadTicketAttachment(req.params.id, {
        buffer: req.body,
        filename: String(req.query.name || "attachment"),
        mime: req.headers["content-type"],
      });
      res.json(up);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  }
);

// GET /api/tickets/:id/bazaarvoice — parse a Bazaarvoice Connections alert
// (questions / reviews on retailer product pages) and draft public answers.
router.get("/:id/bazaarvoice", async (req, res) => {
  try {
    const conversation = await getConversation(req.params.id, { maxThreads: 2 });
    if (!isBazaarvoiceAlert({}, conversation)) return res.json({ kind: null, items: [] });
    res.json(await parseAndDraft(conversation));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tickets/:id/phone-history?phone= — RingCentral calls/voicemails/SMS
// for the ticket's customer (phone auto-detected from Zoho, overridable).
router.get("/:id/phone-history", async (req, res) => {
  try {
    const phone = req.query.phone || (await getTicketPhone(req.params.id)) || "";
    if (!phone) return res.json({ phone: "", calls: [], voicemails: [], sms: [] });
    const [calls, voicemails, sms] = await Promise.all([
      getCallHistory(phone).catch(() => []),
      getVoicemails(phone).catch(() => []),
      getSms(phone).catch(() => []),
    ]);
    res.json({ phone, calls, voicemails, sms });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tickets/:id/related — other tickets from the same customer.
router.get("/:id/related", async (req, res) => {
  try {
    res.json({ tickets: await relatedTickets(req.params.id) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/merge  { ids } — fold those tickets into this one.
router.post("/:id/merge", async (req, res) => {
  try {
    const into = req.params.id;
    const ids = [...new Set((req.body.ids || []).filter((id) => id && id !== into))];
    if (!ids.length) return res.status(400).json({ error: "No tickets selected" });
    // read before the merge: the rows of the tickets folded in go with them
    let rows = [];
    if (isOdooId(into)) {
      try {
        const { data } = await supabase.from("tickets").select("id,status,customer_response_time").in("id", [into, ...ids]);
        rows = data || [];
      } catch { /* the merge does not depend on it */ }
    }
    await mergeTickets(into, ids);
    // merged secondaries vanish from the lists — drop their rows right away
    for (const id of ids) {
      try { await removeTicketRow(id); } catch { /* reconcile cleans up later */ }
    }
    // A ticket kept in Odoo has only its row to say when the customer last
    // wrote and whether it is open (tickets-sync.js, mergedRow).
    if (isOdooId(into)) {
      try {
        const { patch, reopen } = mergedRow(rows.find((r) => r.id === into), rows.filter((r) => r.id !== into));
        if (reopen) {
          // not reopened in Odoo: the row does not say it was
          try { await updateTicketStatus(into, "Open"); } catch { delete patch.status; delete patch.closed_time; }
        }
        await touchTicket(into, patch);
      } catch { /* the merge itself is done; the next look at Odoo puts the row right */ }
    }
    res.json({ ok: true, merged: ids.length });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/subject  { subject } — rename the ticket.
router.post("/:id/subject", async (req, res) => {
  try {
    const { subject } = req.body;
    if (!subject?.trim()) return res.status(400).json({ error: "Missing subject" });
    await updateTicketSubject(req.params.id, subject);
    try { await touchTicket(req.params.id, { subject: subject.trim() }); } catch { /* next sync fixes it */ }
    res.json({ ok: true, subject: subject.trim() });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/spam — hide junk. Tries Zoho's real Spam marking
// first; our current token/profile gets 403 on it, so we fall back to the
// trash (same outcome for the team: the noise disappears from the inbox).
// If an admin later grants the spam permission, this auto-upgrades.
router.post("/:id/spam", async (req, res) => {
  try {
    let via = "spam";
    try {
      await markTicketSpam(req.params.id, true);
    } catch (err) {
      if (!/not authorized|forbidden/i.test(err.message)) throw err;
      await moveTicketToTrash(req.params.id);
      via = "trash";
    }
    try { await removeTicketRow(req.params.id); } catch { /* next sync won't re-add it */ }
    res.json({ ok: true, via });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/trash — Zoho recycle bin (restorable ~60 days).
router.post("/:id/trash", async (req, res) => {
  try {
    await moveTicketToTrash(req.params.id);
    try { await removeTicketRow(req.params.id); } catch { /* next sync won't re-add it */ }
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/tickets/:id/status  { status }
router.post("/:id/status", async (req, res) => {
  try {
    const { status } = req.body;
    if (!status?.trim()) return res.status(400).json({ error: "Missing status" });
    // what it was, to tell a ticket being closed, reopened or taken out of the junk
    let before = "";
    try {
      before = (await supabase.from("tickets").select("status").eq("id", req.params.id).maybeSingle()).data?.status || "";
    } catch { /* treated as a plain change of status */ }
    const result = await updateTicketStatus(req.params.id, status);
    const next = result?.status || status;
    // Mirror it into the synced table so the inbox list stays consistent.
    const patch = { status: next };
    // A Zoho ticket gets its closing time from the next sync. One that lives in
    // Odoo keeps Care's own statuses, so Care is who knows when it was closed.
    if (isOdooId(req.params.id)) {
      if (!/closed/i.test(next)) patch.closed_time = null;
      else if (!/closed/i.test(before)) patch.closed_time = new Date().toISOString();
    }
    // Taken back out of the junk, it is a ticket again: its label as automated
    // mail goes, and the categoriser gives it a real one.
    if (before === SPAM_STATUS && next !== SPAM_STATUS) Object.assign(patch, { category: null, category_at: null });
    try { await touchTicket(req.params.id, patch); } catch { /* next sync fixes it */ }

    // Closing a ticket sends the customer the satisfaction survey. It runs
    // after the response and never throws: a survey that cannot be sent must
    // not make closing a ticket fail, and the row is keyed on the ticket so a
    // second close sends nothing.
    let survey = null;
    if (/closed/i.test(next) && next !== SPAM_STATUS) { // nobody asks junk how it was served
      const { data: row } = await supabase
        .from("tickets")
        .select("id,number,customer_email,customer_name,category")
        .eq("id", req.params.id)
        .maybeSingle();
      survey = await sendSurvey(row).catch((e) => ({ sent: false, skipped: e.message }));
    }
    res.json({ ok: true, status: next, survey });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

export default router;
