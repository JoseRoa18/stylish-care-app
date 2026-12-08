// server/passed-on.js
// An email that reached Odoo for a ticket kept in Zoho: a customer answering
// one of our emails, or somebody writing again on a conversation. Zoho's API
// cannot add an incoming email to a ticket, so odoo.js stores it there as a
// note. It is still an email somebody sent us. Care shows it as one — in the
// conversation, to the agent and to the AI that drafts the reply — and keeps
// it out of the team's own notes. This file is both halves: how that note is
// written, and how it is read back as a message.

import { stripQuoted } from "./zoho.js";

export const REPLY = "Customer reply by email";
export const LATER = "Another email on this conversation";
const FIRST_LINE = new RegExp(`^(?:${REPLY}|${LATER}) \\(Odoo ticket #(\\d+)\\) — (.*?)\\s*:\\s*$`);

/**
 * The note's text. The address goes in round brackets: Zoho takes <…> in a
 * note for a tag and drops it, which left the first of these notes with a
 * name and no address.
 */
export function passedOnNote({ heading, odooId, name, email, text }) {
  const who = name && email ? `${name} (${email})` : name || email || "customer";
  return `${heading} (Odoo ticket #${odooId}) — ${who}:\n\n${text}`;
}

// "Jane Doe (jane@example.com)" | "jane@example.com" | "Jane Doe" → its halves
function sender(who) {
  const s = String(who || "").trim();
  const both = s.match(/^(.*?)\s*\(([^()\s]+@[^()\s]+)\)$/);
  if (both) return { name: both[1].trim() || both[2], email: both[2].toLowerCase() };
  if (/^[^\s@]+@[^\s@]+$/.test(s)) return { name: s, email: s.toLowerCase() };
  return { name: s === "customer" ? "" : s, email: "" };
}

// what the text of an email keeps written as an entity once its tags are gone
const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'" };
const decode = (s) => String(s || "").replace(/&(?:lt|gt|quot|apos|#39|#x27);/gi, (e) => ENTITIES[e.toLowerCase()]);

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const toHtml = (text) =>
  escapeHtml(text)
    .replace(/(https?:\/\/(?:(?!&quot;|&lt;|&gt;)[^\s<])+)/g, '<a href="$1">$1</a>')
    .replace(/\n/g, "<br>");

// A message's id here is "note-<the note's id>": its files are the note's, and
// are fetched as such (desk.js).
const ID = "note-";
export const noteIdOf = (messageId) => (String(messageId || "").startsWith(ID) ? String(messageId).slice(ID.length) : null);

/**
 * A note of a Zoho ticket → the email it holds, in the shape of a message of
 * the conversation; null for any other note. The email it answers, which mail
 * programs quote underneath, is folded away as it is in any other message, and
 * left out of the text the AI reads.
 */
export function passedOnEmail(note) {
  const content = String(note?.content || "").replace(/\r\n/g, "\n");
  const end = content.indexOf("\n");
  const first = (end < 0 ? content : content.slice(0, end)).match(FIRST_LINE);
  if (!first) return null;
  const who = sender(first[2]);
  const full = decode(end < 0 ? "" : content.slice(end + 1)).trim();
  const said = stripQuoted(full);
  const quoted = said && full.startsWith(said) ? full.slice(said.length).trim() : "";
  const shown = said || full;
  return {
    id: `${ID}${note.id}`,
    direction: "in",
    from: who.email && who.email !== who.name ? `${who.name} <${who.email}>` : who.name,
    to: "",
    cc: "",
    author: who.name,
    createdTime: note.createdTime,
    text: shown,
    html: `<div>${toHtml(shown)}</div>${quoted ? `<blockquote>${toHtml(quoted)}</blockquote>` : ""}`,
    attachments: note.attachments || [],
    odooTicket: Number(first[1]),
  };
}

/** The team's own notes: the ones that are not somebody's email. */
export const ownNotes = (notes) => (notes || []).filter((n) => !passedOnEmail(n));

/**
 * The conversation with the emails kept in `notes` in their place, oldest
 * first. One of the first notes has a name and no address: it takes the
 * address the same person wrote from earlier on the ticket.
 */
export function withPassedOn(messages, notes) {
  const mails = (notes || []).map(passedOnEmail).filter(Boolean);
  if (!mails.length) return messages;
  for (const m of mails) {
    if (m.from.includes("@") || !m.author) continue;
    const name = m.author.toLowerCase();
    const earlier = messages.find((x) => x.direction !== "out" && /@/.test(x.from || "") && (String(x.author || "").toLowerCase() === name || String(x.from).toLowerCase().includes(name)));
    if (earlier) m.from = /</.test(earlier.from) ? earlier.from : `${m.author} <${earlier.from.trim()}>`;
  }
  return [...messages, ...mails].sort((a, b) => (String(a.createdTime || "") > String(b.createdTime || "") ? 1 : -1));
}
