// server/zoho.js
// Thin wrapper over the Zoho Desk REST API.
// Handles OAuth token refresh + caching, and exposes the few
// operations the Care tool needs: list tickets, read a ticket's
// conversation, and send a reply directly to the customer.

const {
  ZOHO_API_BASE,
  ZOHO_ACCOUNTS_BASE,
  ZOHO_CLIENT_ID,
  ZOHO_CLIENT_SECRET,
  ZOHO_REFRESH_TOKEN,
  ZOHO_ORG_ID,
  ZOHO_DEPARTMENT_ID,
  ZOHO_FROM_ADDRESS,
  ZOHO_TICKET_STATUS,
} = process.env;

const STATUSES = (ZOHO_TICKET_STATUS || "Open")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ── access token cache ───────────────────────────────────────
// Two layers: in-memory (warm instance) + a SHARED row in Supabase, so every
// serverless instance and script reuses ONE token instead of each minting its
// own — Zoho rate-limits refresh-token usage ("too many requests") hard.
let _token = null; // { value, expiresAt }

function configured() {
  return Boolean(ZOHO_CLIENT_ID && ZOHO_CLIENT_SECRET && ZOHO_REFRESH_TOKEN);
}

function tokenFresh(t) {
  return t && t.value && t.expiresAt - 60_000 > Date.now();
}

async function readSharedToken() {
  try {
    const { supabase } = await import("./supabase.js");
    if (!supabase) return null;
    const { data } = await supabase
      .from("app_state").select("value").eq("key", "zoho_token").maybeSingle();
    return tokenFresh(data?.value) ? data.value : null;
  } catch {
    return null; // table may not exist yet — memory-only mode
  }
}

async function writeSharedToken(tok) {
  try {
    const { supabase } = await import("./supabase.js");
    if (!supabase) return;
    await supabase
      .from("app_state")
      .upsert({ key: "zoho_token", value: tok, updated_at: new Date().toISOString() });
  } catch {
    /* best-effort */
  }
}

async function mintToken(attempt = 0) {
  const url =
    `${ZOHO_ACCOUNTS_BASE}/token` +
    `?refresh_token=${encodeURIComponent(ZOHO_REFRESH_TOKEN)}` +
    `&client_id=${encodeURIComponent(ZOHO_CLIENT_ID)}` +
    `&client_secret=${encodeURIComponent(ZOHO_CLIENT_SECRET)}` +
    `&grant_type=refresh_token`;
  const res = await fetch(url, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    // Throttled? Another instance may have minted meanwhile — reuse theirs,
    // else back off briefly and retry.
    if (/too many requests/i.test(data.error_description || "") && attempt < 2) {
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      const shared = await readSharedToken();
      if (shared) return shared;
      return mintToken(attempt + 1);
    }
    throw Object.assign(new Error(`Zoho token refresh failed (${res.status}): ${JSON.stringify(data)}`), { auth: true });
  }
  return {
    value: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  };
}

async function getAccessToken() {
  if (!configured()) {
    throw Object.assign(
      new Error("Zoho is not configured. Set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN in .env"),
      { auth: true }
    );
  }
  if (tokenFresh(_token)) return _token.value;
  const shared = await readSharedToken();
  if (shared) {
    _token = shared;
    return _token.value;
  }
  _token = await mintToken();
  await writeSharedToken(_token);
  return _token.value;
}

async function zohoFetch(path, options = {}, _retried = false) {
  const token = await getAccessToken();
  const res = await fetch(`${ZOHO_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      orgId: ZOHO_ORG_ID,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  // 204 = no content (e.g. no tickets)
  if (res.status === 204) return null;

  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!res.ok) {
    // On serverless, a warm instance can hold an access token that Zoho already
    // invalidated (another instance refreshed). Force a fresh token and retry once.
    const invalidToken =
      res.status === 401 ||
      body?.errorCode === "INVALID_OAUTH" ||
      /oauth token/i.test(body?.message || "");
    if (invalidToken && !_retried) {
      // force-mint (the shared cached token is the invalid one) and retry once
      _token = await mintToken();
      await writeSharedToken(_token);
      return zohoFetch(path, options, true);
    }
    const msg =
      (body && (body.message || body.errorCode)) || `HTTP ${res.status}`;
    // status and auth let a caller tell "this ticket isn't there" from "we
    // can't log in" (the KB learner must not file the second as gone)
    throw Object.assign(new Error(`Zoho Desk error: ${msg}`), { status: res.status, auth: invalidToken });
  }
  return body;
}

// ── public operations ────────────────────────────────────────

// Zoho omits modifiedTime/closedTime from the list by default — request them
// explicitly so we can compute wait & resolution times.
const TICKET_FIELDS =
  "ticketNumber,subject,status,channel,email,contactName,createdTime,modifiedTime,closedTime,customerResponseTime,webUrl";

// One page of tickets (used by the Supabase sync to paginate the full history).
// Pass no `status` to get EVERY status — the department uses custom ones
// ("Awaiting Response", "Closed Wayfair", …) so filtering by status drops rows.
// Returns normalized tickets; empty array when past the end.
export async function fetchTicketsPage({ status, from = 0, limit = 100, sortBy = "-modifiedTime" } = {}) {
  const p = new URLSearchParams({
    departmentId: ZOHO_DEPARTMENT_ID,
    sortBy,
    from: String(from),
    limit: String(limit),
    include: "contacts",
    fields: TICKET_FIELDS,
  });
  if (status) p.set("status", status);
  const data = await zohoFetch(`/tickets?${p.toString()}`);
  return (data?.data || []).map(normalizeTicket);
}

// Fetch ONE ticket by id. Returns null when the ticket is effectively gone for
// our inbox: not found, marked spam, trashed, or moved to another department.
// Used by the reconciler to resolve rows that vanished from Zoho's lists.
export async function fetchTicketById(ticketId) {
  let t;
  try {
    t = await zohoFetch(`/tickets/${ticketId}?include=contacts`);
  } catch (err) {
    if (/not.?found|invalid|does not exist/i.test(err.message)) return null;
    throw err;
  }
  if (!t || t.isSpam || t.isDeleted) return null;
  if (t.departmentId && String(t.departmentId) !== String(ZOHO_DEPARTMENT_ID)) return null;
  return normalizeTicket(t);
}

// List tickets, newest first. Pass `statuses` (array) to override the default
// set — e.g. include "Closed"/"Escalated" so the UI can show & filter them.
export async function listTickets({ limit = 25, statuses } = {}) {
  const wanted = statuses && statuses.length ? statuses : STATUSES.length ? STATUSES : ["Open"];
  const params = new URLSearchParams({
    departmentId: ZOHO_DEPARTMENT_ID,
    sortBy: "-modifiedTime",
    limit: String(limit),
    include: "contacts",
    fields: TICKET_FIELDS,
  });
  // Zoho accepts a single status param; query each and merge.
  const all = [];
  const seen = new Set();
  for (const status of wanted) {
    const p = new URLSearchParams(params);
    p.set("status", status);
    const data = await zohoFetch(`/tickets?${p.toString()}`);
    for (const t of data?.data || []) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        all.push(normalizeTicket(t));
      }
    }
  }
  all.sort((a, b) => (a.modifiedTime < b.modifiedTime ? 1 : -1));
  // With multiple statuses, recently-closed tickets would otherwise crowd out
  // the active ones (they sort newest by modifiedTime). Keep ALL active tickets
  // and only cap the Closed ones, so the inbox always shows what's awaiting.
  if (wanted.length > 1) {
    const closedRe = /closed/i;
    const active = all.filter((t) => !closedRe.test(t.status));
    const closed = all.filter((t) => closedRe.test(t.status)).slice(0, limit);
    return [...active, ...closed];
  }
  return all.slice(0, limit);
}

// Content-aware ticket search via Zoho's search API — finds keywords INSIDE
// the email bodies (order numbers, product names, phrases the customer wrote),
// which the local metadata search can't see. Requires Desk.search.READ.
export async function searchTicketsContent(q, { limit = 20 } = {}) {
  const s = String(q || "").trim();
  if (!s) return [];
  const p = new URLSearchParams({
    module: "tickets",
    searchStr: s,
    departmentId: ZOHO_DEPARTMENT_ID,
    limit: String(limit),
  });
  const data = await zohoFetch(`/search?${p.toString()}`).catch(() => null);
  return (data?.data || []).map(normalizeTicket);
}

// Create a new ticket (the team logs phone/walk-in requests themselves).
export async function createTicket({ subject, description, email, name, phone, channel = "Phone" }) {
  if (!subject?.trim()) throw new Error("Missing subject");
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  const contact = {};
  if (parts.length > 1) { contact.firstName = parts[0]; contact.lastName = parts.slice(1).join(" "); }
  else contact.lastName = parts[0] || (email ? email.split("@")[0] : "Customer");
  if (email?.trim()) contact.email = email.trim();
  if (phone?.trim()) contact.phone = phone.trim();
  const t = await zohoFetch(`/tickets`, {
    method: "POST",
    body: JSON.stringify({
      subject: subject.trim(),
      departmentId: ZOHO_DEPARTMENT_ID,
      channel,
      status: "Open",
      contact,
      description: description?.trim() || undefined,
    }),
  });
  // the create response omits the contact — fill from what the agent entered
  const ticket = normalizeTicket(t);
  if ((!ticket.customerName || ticket.customerName === "Customer") && (name || email)) {
    ticket.customerName = String(name || "").trim() || String(email).split("@")[0];
  }
  if (!ticket.customerEmail && email?.trim()) ticket.customerEmail = email.trim();
  return ticket;
}

// The customer's phone number for a ticket (for RingCentral lookups).
export async function getTicketPhone(ticketId) {
  try {
    const t = await zohoFetch(`/tickets/${ticketId}?include=contacts`);
    return t?.phone || t?.contact?.phone || t?.contact?.mobile || null;
  } catch {
    return null;
  }
}

// Update a ticket's status (Open | On Hold | Escalated | Closed | ...).
export async function updateTicketStatus(ticketId, status) {
  if (!status) throw new Error("Missing status");
  return zohoFetch(`/tickets/${ticketId}`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

// Rename a ticket (the team fixes unhelpful subjects like "Fw: please see").
export async function updateTicketSubject(ticketId, subject) {
  if (!subject?.trim()) throw new Error("Missing subject");
  return zohoFetch(`/tickets/${ticketId}`, {
    method: "PATCH",
    body: JSON.stringify({ subject: subject.trim() }),
  });
}

// Mark a ticket as spam. Spam tickets disappear from all normal Zoho ticket
// views (they live in the separate Spam view) — exactly "hide this noise".
export async function markTicketSpam(ticketId, isSpam = true) {
  return zohoFetch(`/tickets/markSpam`, {
    method: "POST",
    body: JSON.stringify({ ids: [String(ticketId)], isSpam }),
  });
}

// Bulk trash — Zoho's endpoint already takes a list, so a notification flood
// can be cleared in batches instead of one API call per ticket.
export async function moveTicketsToTrash(ticketIds) {
  const ids = (ticketIds || []).map(String).filter(Boolean);
  if (!ids.length) return null;
  return zohoFetch("/tickets/moveToTrash", {
    method: "POST",
    body: JSON.stringify({ ticketIds: ids }),
  });
}

// Move a ticket to the Zoho recycle bin (restorable from Zoho for ~60 days).
export async function moveTicketToTrash(ticketId) {
  return zohoFetch(`/tickets/moveToTrash`, {
    method: "POST",
    body: JSON.stringify({ ticketIds: [String(ticketId)] }),
  });
}

function normalizeTicket(t) {
  const contact = t.contact || {};
  return {
    id: t.id,
    number: t.ticketNumber,
    subject: t.subject || "(no subject)",
    status: t.status,
    channel: t.channel,
    customerName:
      [contact.firstName, contact.lastName].filter(Boolean).join(" ") ||
      t.contactName ||
      "Customer",
    customerEmail: t.email || contact.email || "",
    createdTime: t.createdTime,
    modifiedTime: t.modifiedTime,
    closedTime: t.closedTime || null,
    // when the customer last wrote — used for the "awaiting reply" timer
    customerResponseTime: t.customerResponseTime || t.createdTime,
    webUrl: t.webUrl,
  };
}

// Trim the quoted reply chain / forwarded original from an email body so each
// message shows only its NEW content (the prior emails are already their own
// threads). Keeps the signal, drops the bloat — helps both the UI and the AI.
export function stripQuoted(text) {
  if (!text) return "";
  let t = text.replace(/\r\n/g, "\n");
  const markers = [
    // Gmail/Apple/Outlook mobile: "On Mon, Aug 24, 2026 at 12:54 PM, Name <a@b> wrote:".
    // Case-sensitive, must start a word and contain a time — the old
    // /On .+? wrote:/i also matched "on" inside words and cut mid-word
    // ("a question about the sink, my son wrote: …" became "a questi").
    /(?<!\p{L})On\s(?:(?!wrote:)[\s\S]){0,200}?\d{1,2}:\d{2}(?:(?!wrote:)[\s\S]){0,200}?\swrote:/u,
    // French Gmail: "Le lun. 24 août 2026 à 12:54, Name <a@b> a écrit :"
    // (fr-CA writes the time "16 h 30")
    /(?<!\p{L})Le\s(?:(?!a\s+écrit)[\s\S]){0,200}?\d{1,2}(?::|\s?h\s?)\d{2}(?:(?!a\s+écrit)[\s\S]){0,200}?\sa\s+écrit\s*:/u,
    /-{2,}\s*Original Message\s*-{2,}/i, // Outlook
    /\nFrom:.+\nSent:.+/is, // Outlook header block
    /\n_{5,}\n/, // long underscore separators
    /\n>{1,}.*/s, // first quoted (">") line and everything after
  ];
  let cut = t.length;
  for (const re of markers) {
    const m = t.match(re);
    if (m && m.index < cut) cut = m.index;
  }
  return t.slice(0, cut).trim();
}

// Sanitize an email's HTML so it's safe to render in the app: drop scripts,
// styles, frames, event handlers and javascript: URLs; unwrap full-document
// shells; remove cid: inline images (they can't load outside the mail client —
// the real files show up in the Attachments strip instead).
export function sanitizeEmailHtml(html) {
  let s = String(html || "");
  if (!s.trim()) return "";
  s = s
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<head[\s\S]*?<\/head>/gi, "")
    .replace(/<\/?(html|body)[^>]*>/gi, "")
    .replace(/<(script|style|iframe|object|embed|title)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|style|iframe|object|embed|link|meta|base|form|input|button)[^>]*\/?>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"')
    .replace(/<img[^>]*src=["']?cid:[^>]*>/gi, "");
  // Inline images come with Zoho-relative signed URLs that only work inside
  // Zoho's own UI — route them through our authenticated proxy instead.
  s = s.replace(/src=["'](\/supportapi\/api\/v1\/threads\/\d+\/inlineImages\/[^"']+)["']/gi, (_m, path) => {
    const clean = path.replace(/&amp;/g, "&");
    return `src="/api/tickets/inline-image?src=${encodeURIComponent(clean)}"`;
  });
  // Any other relative-src image can never load outside Zoho — drop it.
  s = s.replace(/<img[^>]*src=["']\/(?!api\/tickets\/inline-image)[^"']*["'][^>]*>/gi, "");
  return s.trim();
}

// At most `max` threads, oldest first: the `head` oldest (where the customer's
// question is) plus the newest — what's dropped is the middle of a long ticket.
function pickThreads(threads, max, head) {
  const sorted = [...threads].sort((a, b) => (a.createdTime > b.createdTime ? 1 : -1));
  if (sorted.length <= max) return sorted;
  const keep = Math.min(head, max);
  return [...sorted.slice(0, keep), ...sorted.slice(sorted.length - (max - keep))];
}

// Read a ticket's recent conversation. Each message carries BOTH:
//  • text — quoted-chain-stripped plain text (what the AI drafter uses)
//  • html — the sanitized original email HTML (what the inbox renders, so
//    formatting/tables/links survive instead of a mangled wall of text)
//  • attachments — name/size/id of files on that message
export async function getConversation(ticketId, { maxThreads = 12 } = {}) {
  // Zoho lists threads NEWEST first, so asking for `limit=maxThreads` dropped
  // the customer's original question on long tickets — the draft then answered
  // a thread it couldn't see the start of. List them all (one cheap call) and
  // keep the oldest plus the newest.
  const list = await zohoFetch(`/tickets/${ticketId}/threads?limit=100`);
  const threads = pickThreads(list?.data || [], maxThreads, 1);
  const out = [];
  // fetch full content for each thread (most recent last)
  for (const th of threads) {
    try {
      const full = await zohoFetch(
        `/tickets/${ticketId}/threads/${th.id}?include=plainText`
      );
      out.push({
        id: th.id,
        direction: full.direction || th.direction, // "in" | "out"
        from: full.fromEmailAddress || th.fromEmailAddress || "",
        to: full.to || "",
        cc: full.cc || "",
        author: full.author?.name || th.author?.name || "",
        createdTime: full.createdTime || th.createdTime,
        text: stripQuoted(full.plainText || full.summary || th.summary || ""),
        html: sanitizeEmailHtml(full.content || ""),
        attachments: (full.attachments || th.attachments || []).map((a) => ({
          id: a.id,
          name: a.name,
          size: a.size,
        })),
      });
    } catch {
      out.push({
        id: th.id,
        direction: th.direction,
        from: th.fromEmailAddress || "",
        to: th.to || "",
        cc: th.cc || "",
        author: th.author?.name || "",
        createdTime: th.createdTime,
        text: (th.summary || "").trim(),
        html: "",
        attachments: [],
      });
    }
  }
  // No email threads (web-form/phone tickets, or tickets Zoho holds no content
  // for): fall back to the ticket's own description as the opening message.
  if (!out.length) {
    try {
      const tk = await zohoFetch(`/tickets/${ticketId}`);
      if (tk?.description) {
        out.push({
          id: "description",
          direction: "in",
          from: tk.email || "",
          author: tk.contact ? [tk.contact.firstName, tk.contact.lastName].filter(Boolean).join(" ") : "",
          createdTime: tk.createdTime,
          text: htmlToText(tk.description),
          html: sanitizeEmailHtml(tk.description),
          attachments: [],
        });
      }
    } catch {
      /* truly empty ticket — the client shows a helpful empty state */
    }
  }

  // chronological order
  out.sort((a, b) => (a.createdTime > b.createdTime ? 1 : -1));
  return out;
}

// ── reads for the KB learner (server/resolved-tickets.js) ────
// The ticket alone first: status, close time and thread/note counts decide
// most skips after ONE call. Null when the ticket is gone for us (deleted,
// trashed, merged away or moved to another department).
export async function getTicketForLearning(ticketId) {
  let t;
  try {
    t = await zohoFetch(`/tickets/${ticketId}`);
  } catch (err) {
    // Only Desk itself answering that the ticket isn't there (a missing one is
    // a 404 "The URL you requested could not be found"). A failed login
    // ("Zoho token refresh failed … invalid_code") or an outage must throw:
    // the learner files "gone" and stops looking at the ticket.
    const missing = err.status === 404 || (err.status >= 400 && err.status < 500 && /not.?found|invalid|does not exist/i.test(err.message));
    if (missing && !err.auth) return null;
    throw err;
  }
  if (!t || t.isDeleted || t.isTrashed) return null;
  if (t.departmentId && String(t.departmentId) !== String(ZOHO_DEPARTMENT_ID)) return null;
  return {
    id: t.id,
    number: t.ticketNumber,
    subject: t.subject || "",
    status: t.status,
    isSpam: Boolean(t.isSpam),
    closedTime: t.closedTime || null,
    threadCount: Number(t.threadCount) || 0,
    commentCount: Number(t.commentCount) || 0,
    email: t.email || "",
    webUrl: t.webUrl || null,
  };
}

// Every thread the learner may read, oldest first, with who it went to. Long
// tickets keep their first two messages (the customer's question) plus the
// newest; `skip(listItem)` drops threads before their content is fetched (the
// survey mail), and content is fetched a few at a time instead of one by one.
export async function getThreadsForLearning(ticketId, { maxThreads = 20, clip = 2500, skip } = {}) {
  const list = await zohoFetch(`/tickets/${ticketId}/threads?limit=100`);
  const kept = (list?.data || []).filter((th) => !(skip && skip(th)));
  const picked = pickThreads(kept, maxThreads, 2);
  const out = new Array(picked.length);
  let next = 0;
  const worker = async () => {
    while (next < picked.length) {
      const i = next++;
      const th = picked[i];
      let full = null;
      try {
        full = await zohoFetch(`/tickets/${ticketId}/threads/${th.id}?include=plainText`);
      } catch { /* fall back to the list's summary */ }
      const text = stripQuoted(full?.plainText || htmlToText(full?.content || "") || th.summary || "");
      out[i] = {
        id: th.id,
        direction: th.direction,
        from: th.fromEmailAddress || "",
        to: th.to || "",
        isForward: Boolean(th.isForward),
        createdTime: th.createdTime,
        text: text.length > clip ? `${text.slice(0, clip)} […]` : text,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, picked.length) }, worker));
  return { threads: out, total: kept.length };
}

// Send a reply directly to the customer (not a draft). `contentType` is
// "html" by default so rich-text (bold/italic/lists) is preserved. Pass
// `attachmentIds` (from uploadTicketAttachment) to attach files.
export async function sendReply(ticketId, { to, cc, content, contentType = "html", attachmentIds }) {
  if (!to) throw new Error("Missing customer email address for reply.");
  const body = {
    channel: "EMAIL",
    fromEmailAddress: ZOHO_FROM_ADDRESS,
    to,
    content,
    contentType,
  };
  if (cc && String(cc).trim()) body.cc = String(cc).trim();
  if (Array.isArray(attachmentIds) && attachmentIds.length) {
    body.attachmentIds = attachmentIds.map(String);
  }
  return zohoFetch(`/tickets/${ticketId}/sendReply`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ── private internal notes (Zoho comments, isPublic:false) ───
export async function listTicketComments(ticketId) {
  const data = await zohoFetch(`/tickets/${ticketId}/comments?limit=50`);
  return (data?.data || []).map((c) => ({
    id: c.id,
    content: c.content || "",
    contentType: c.contentType,
    isPublic: Boolean(c.isPublic),
    author: c.commenter?.name || c.commentedBy || "",
    createdTime: c.commentedTime || c.createdTime,
    attachments: (c.attachments || []).map((a) => ({ id: a.id, name: a.name, size: Number(a.size) || 0 })),
  }));
}

export async function addTicketComment(ticketId, content, attachmentIds) {
  const hasFiles = Array.isArray(attachmentIds) && attachmentIds.length;
  if (!content?.trim() && !hasFiles) throw new Error("Empty note");
  const body = { content: (content || "").trim() || " ", isPublic: false, contentType: "plainText" };
  if (hasFiles) body.attachmentIds = attachmentIds.map(String);
  return zohoFetch(`/tickets/${ticketId}/comments`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ── file downloads ───────────────────────────────────────────
// Authorized GET of a Zoho file endpoint, returned as the raw fetch Response
// so the routes can STREAM it to the browser (server/attachment-http.js) —
// buffering it would hit Vercel's 4.5 MB response cap on most videos. The
// signal lets the route cancel the download when the browser goes away.
async function openZohoFile(path, { signal, what = "attachment" } = {}) {
  const token = await getAccessToken();
  const res = await fetch(`${ZOHO_API_BASE}${path}`, {
    headers: { Authorization: `Zoho-oauthtoken ${token}`, orgId: ZOHO_ORG_ID },
    signal,
  });
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw new Error(`Zoho ${what} download failed (${res.status})`);
  }
  return res;
}

// File attached to a private note (comment).
export function openCommentAttachment(ticketId, commentId, attId, opts = {}) {
  return openZohoFile(`/tickets/${ticketId}/comments/${commentId}/attachments/${attId}/content`, {
    ...opts,
    what: "comment attachment",
  });
}

// ── ticket attachments (view + upload) ───────────────────────

// All files attached to a ticket (Zoho aggregates them across the thread).
export async function listTicketAttachments(ticketId) {
  const data = await zohoFetch(`/tickets/${ticketId}/attachments?limit=50`);
  return (data?.data || []).map((a) => ({
    id: a.id,
    name: a.name,
    size: Number(a.size) || 0,
    createdTime: a.createdTime,
  }));
}

// One ticket-level attachment (the app proxies this to the browser — Zoho's
// own links need the OAuth header, which a browser can't send).
export function openTicketAttachment(ticketId, attachmentId, opts = {}) {
  return openZohoFile(`/tickets/${ticketId}/attachments/${attachmentId}/content`, opts);
}

// An attachment that belongs to ONE message (thread) — these live in a
// different namespace than ticket-level attachments.
export function openThreadAttachment(ticketId, threadId, attachmentId, opts = {}) {
  return openZohoFile(`/tickets/${ticketId}/threads/${threadId}/attachments/${attachmentId}/content`, {
    ...opts,
    what: "thread attachment",
  });
}

// Buffered variant, for the AI draft's photos (they go out as base64).
export async function downloadThreadAttachment(ticketId, threadId, attachmentId) {
  const res = await openThreadAttachment(ticketId, threadId, attachmentId);
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    contentType: res.headers.get("content-type") || "application/octet-stream",
  };
}

// Photos the CUSTOMER attached to their recent messages, as base64 for the
// AI's multimodal draft (newest first; capped so the request stays light).
const AI_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
export async function fetchConversationImages(
  ticketId,
  conversation,
  { maxImages = 4, maxBytesEach = 6_000_000 } = {}
) {
  const images = [];
  for (const m of [...conversation].reverse()) {
    if (m.direction === "out") continue;
    for (const a of m.attachments || []) {
      if (images.length >= maxImages) return images;
      if (!AI_IMAGE_RE.test(a.name || "")) continue;
      if (a.size && a.size > maxBytesEach) continue;
      try {
        const { buffer, contentType } = await downloadThreadAttachment(ticketId, m.id, a.id);
        images.push({
          name: a.name,
          mime: (contentType || "image/jpeg").split(";")[0],
          data: buffer.toString("base64"),
        });
      } catch {
        /* photo unavailable — the draft just proceeds without it */
      }
    }
  }
  return images;
}

// Upload a file for use in an OUTGOING reply. Uses the dedicated /uploads
// endpoint (needs the Desk.basic.ALL scope) — the returned id is the one
// sendReply's attachmentIds expects. (Uploading to /tickets/{id}/attachments
// makes a ticket attachment whose id does NOT bind to a reply.)
export async function uploadTicketAttachment(ticketId, { buffer, filename, mime }) {
  const token = await getAccessToken();
  const fd = new FormData();
  fd.append(
    "file",
    new Blob([buffer], { type: mime || "application/octet-stream" }),
    filename || "attachment"
  );
  const res = await fetch(`${ZOHO_API_BASE}/uploads`, {
    method: "POST",
    headers: { Authorization: `Zoho-oauthtoken ${token}`, orgId: ZOHO_ORG_ID },
    body: fd, // fetch sets the multipart boundary header itself
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(
      `Zoho upload failed (${res.status}): ${data.message || data.errorCode || "unknown"}`
    );
  }
  return { id: data.id, name: data.name || filename, size: Number(data.size) || buffer.length };
}

// A file put on the ticket ITSELF, not on a reply: how a ticket that came in
// through Odoo gets the files its email brought. It shows with the ticket's
// attachments (listTicketAttachments). Zoho takes up to 20 MB a file.
export async function addTicketAttachment(ticketId, { buffer, filename, mime }) {
  const token = await getAccessToken();
  const fd = new FormData();
  fd.append("file", new Blob([buffer], { type: mime || "application/octet-stream" }), filename || "attachment");
  const res = await fetch(`${ZOHO_API_BASE}/tickets/${ticketId}/attachments`, {
    method: "POST",
    headers: { Authorization: `Zoho-oauthtoken ${token}`, orgId: ZOHO_ORG_ID },
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(`Zoho attachment failed (${res.status}): ${data.message || data.errorCode || "unknown"}`);
  }
  return { id: data.id, name: data.name || filename, size: Number(data.size) || buffer.length };
}

// Inline image from an email body (signed Zoho path, needs our OAuth header).
// The path is validated strictly so this can only proxy Zoho inline images.
export async function openInlineImage(srcPath, opts = {}) {
  if (!/^\/supportapi\/api\/v1\/threads\/\d+\/inlineImages\/[A-Za-z0-9]+(\?[^\s]*)?$/.test(srcPath)) {
    throw Object.assign(new Error("Invalid inline image path"), { status: 400 });
  }
  return openZohoFile(srcPath.replace("/supportapi/api/v1", ""), { ...opts, what: "inline image" });
}

// ── merge tickets ────────────────────────────────────────────
// Merge `secondaryIds` INTO `primaryId` (Zoho folds their threads in; the
// secondaries then disappear from all ticket lists).
export async function mergeTickets(primaryId, secondaryIds) {
  if (!secondaryIds?.length) throw new Error("No tickets selected to merge");
  return zohoFetch(`/tickets/${primaryId}/merge`, {
    method: "POST",
    body: JSON.stringify({ ids: secondaryIds.map(String) }),
  });
}

// ── Zoho templates → KB ingestion ────────────────────────────
// Pulls the team's reply templates out of Zoho Desk so the AI can ground
// replies in the wording the team already uses. Requires the OAuth client
// to include the `Desk.settings.READ` scope.
//
// NOTE: the exact endpoint varies by Zoho edition. Override with
// ZOHO_TEMPLATES_PATH in .env once verified against the live API. Default
// targets the email-templates collection.
const TEMPLATES_PATH = process.env.ZOHO_TEMPLATES_PATH || "/emailTemplates";

export function htmlToText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function ingestZohoTemplates() {
  if (!configured()) {
    return { articles: [], errors: [{ error: "Zoho not configured" }] };
  }
  const stamp = new Date().toISOString();
  const articles = [];
  const errors = [];

  let data;
  try {
    const p = new URLSearchParams({ departmentId: ZOHO_DEPARTMENT_ID });
    data = await zohoFetch(`${TEMPLATES_PATH}?${p.toString()}`);
  } catch (err) {
    return {
      articles: [],
      errors: [
        {
          error: `${err.message}. Ensure the OAuth scope includes Desk.settings.READ and ZOHO_TEMPLATES_PATH is correct.`,
        },
      ],
    };
  }

  const templates = data?.data || data?.templates || [];
  for (const t of templates) {
    const name = t.name || t.subject || `Template ${t.id}`;
    const bodyHtml = t.content || t.body || t.message || "";
    const body = htmlToText(bodyHtml);
    if (!body) {
      errors.push({ template: name, error: "empty content" });
      continue;
    }
    const slug = String(t.id || name).replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    articles.push({
      id: `TPL-${slug}`,
      title: name,
      body: t.subject && t.subject !== name ? `Subject: ${t.subject}\n${body}` : body,
      finish: null,
      tags: ["template", "zoho"],
      sourceUrl: null,
      updatedAt: stamp,
    });
  }

  return { articles, errors };
}

export const zohoConfigured = configured;
