// server/odoo-write.test.js — run with `npm test`.
// What Care changes on a ticket that lives in Odoo: a reply, a note, a file,
// the status, the subject, putting it away. Odoo itself is played by a stand-in
// that answers the calls Care makes; no mail is sent and nothing leaves here.

import test from "node:test";
import assert from "node:assert/strict";

// read when the modules load
Object.assign(process.env, { ODOO_URL: "https://odoo.example.com", ODOO_DB: "db", ODOO_LOGIN: "care@example.com", ODOO_API_KEY: "k" });

const STAGES = [
  { id: 1, name: "New", fold: false, sequence: 0, team_ids: [1, 2] },
  { id: 2, name: "In Progress", fold: false, sequence: 1, team_ids: [1, 2] },
  { id: 3, name: "On Hold", fold: false, sequence: 2, team_ids: [1, 2] },
  { id: 4, name: "Solved", fold: true, sequence: 3, team_ids: [1, 2] },
  { id: 5, name: "Cancelled", fold: true, sequence: 4, team_ids: [1, 2] },
];

// The stand-in. `world` is what this Odoo holds; `calls` what Care asked of it.
let world;
let calls;
function fresh(over = {}) {
  calls = [];
  world = {
    tickets: [
      { id: 60, name: "RA Number Notification", stage_id: [1, "New"], team_id: [1, "Customer Care CA"], company_id: [2, "Stylish International Inc"], active: true },
      { id: 61, name: "Re: Will it fit?", stage_id: [4, "Solved"], team_id: [1, "Customer Care CA"], company_id: [2, "Stylish International Inc"], active: true },
      { id: 70, name: "No address", stage_id: [1, "New"], team_id: [2, "Customer Care USA"], company_id: [1, "Stylish USA Inc"], active: true },
    ],
    files: [
      { id: 900, name: "photo.jpg", res_model: "helpdesk.ticket", res_id: 60 },
      { id: 901, name: "other.pdf", res_model: "helpdesk.ticket", res_id: 61 },
      { id: 902, name: "invoice.pdf", res_model: "account.move", res_id: 60 },
    ],
    lastEmail: { id: 500, message_id: "<abc-1@mail.example.com>" },
    mails: new Map(),
    removedMessages: [],
    // what happens when Care asks for a mail to be sent
    onSend: (mail) => { mail.state = "sent"; },
    ...over,
  };
}

const matches = (row, domain) =>
  domain.every(([field, op, value]) => {
    const v = Array.isArray(row[field]) ? row[field][0] : row[field];
    return op === "in" ? value.includes(v) : v === value;
  });

function answer(model, method, args, kwargs) {
  const key = `${model}.${method}`;
  switch (key) {
    case "helpdesk.ticket.search_read": return world.tickets.filter((t) => matches(t, args[0].filter(([f]) => f !== "active")));
    case "helpdesk.team.search_read": return [
      { id: 1, name: "Customer Care CA", alias_email: "customer-care@stylishkb.odoo.com", alias_domain_id: [1, "stylishkb.odoo.com"] },
      { id: 2, name: "Customer Care USA", alias_email: false, alias_domain_id: [1, "stylishkb.odoo.com"] },
    ];
    case "helpdesk.stage.search_read": return STAGES;
    case "ir.model.data.search_read": return [{ res_id: { mt_comment: 1, mt_note: 2 }[args[0].find(([f]) => f === "name")[2]] }];
    case "ir.attachment.search_read": return world.files.filter((f) => matches(f, args[0]));
    case "ir.attachment.create": world.files.push({ id: 950, ...args[0] }); return 950;
    case "mail.message.search_read": return world.lastEmail ? [world.lastEmail] : [];
    case "mail.mail.create": world.mails.set(9001, { id: 9001, state: "outgoing", failure_reason: false, mail_message_id: [7001, ""], values: args[0] }); return 9001;
    case "mail.mail.send": return world.onSend(world.mails.get(args[0][0])) ?? true;
    case "mail.mail.search_read": return [...world.mails.values()].filter((m) => matches(m, args[0])).map(({ values: _v, ...m }) => m);
    case "mail.message.unlink": world.removedMessages.push(...args[0]); world.mails.clear(); return true;
    case "helpdesk.ticket.message_post": return 7100;
    case "helpdesk.ticket.write": Object.assign(world.tickets.find((t) => t.id === args[0][0]), args[1]); return true;
    default: throw new Error(`the stand-in has no answer for ${key}`);
  }
}

// An error Odoo answers with, as it comes over the wire.
class OdooSays extends Error {}
// Odoo not answering at all.
class LineDown extends Error {}

globalThis.fetch = async (_url, init) => {
  const { params } = JSON.parse(init.body);
  const reply = (body) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }), { status: 200 });
  if (params.service === "common") return reply({ result: 17 });
  const [, , , model, method, args, kwargs] = params.args;
  calls.push({ model, method, args, kwargs });
  try {
    return reply({ result: answer(model, method, args, kwargs || {}) });
  } catch (e) {
    if (e instanceof LineDown) throw new TypeError("fetch failed");
    if (e instanceof OdooSays) return reply({ error: { message: "Odoo Server Error", data: { name: "odoo.exceptions.AccessError", message: e.message } } });
    throw e;
  }
};

const desk = await import("./desk.js");
const { stageFor, textToHtml } = await import("./odoo-desk.js");
const did = (model, method) => calls.filter((c) => c.model === model && c.method === method);

// ── a reply ──────────────────────────────────────────────────
test("a reply goes to who the agent chose, from the team's own address, and only counts once Odoo says it left", async () => {
  fresh();
  const out = await desk.sendReply("odoo:60", { to: "Buyer <buyer@example.com>", cc: "boss@example.com; BUYER@example.com", content: "<p>Your RA is <b>123</b>.</p>", attachmentIds: ["900"] });
  assert.deepEqual(out, { id: "7001" }, "the id of the message on the ticket");
  const v = did("mail.mail", "create")[0].args[0];
  assert.equal(v.model, "helpdesk.ticket");
  assert.equal(v.res_id, 60);
  assert.equal(v.email_from, '"Customer Service Stylish Sinks and Faucets" <customer-care@stylishkb.odoo.com>');
  assert.equal(v.reply_to, v.email_from, "the customer's answer comes back to the ticket");
  assert.equal(v.email_to, "buyer@example.com");
  assert.equal(v.email_cc, "boss@example.com", "nobody is written to twice");
  assert.equal(v.subject, "Re: RA Number Notification");
  assert.equal(v.body, "<p>Your RA is <b>123</b>.</p>");
  assert.equal(v.body_html, v.body);
  assert.deepEqual(v.attachment_ids, [[6, 0, [900]]]);
  // it answers the customer's last email
  assert.equal(v.parent_id, 500);
  assert.equal(v.references, "<abc-1@mail.example.com>");
  assert.deepEqual(JSON.parse(v.headers), { "In-Reply-To": "<abc-1@mail.example.com>" });
  // a message the customer is meant to see, kept on the ticket with its mail
  assert.deepEqual([v.message_type, v.subtype_id, v.is_notification, v.auto_delete], ["email_outgoing", 1, true, false]);
  assert.deepEqual([v.record_alias_domain_id, v.record_company_id], [1, 2]);
  assert.deepEqual(did("mail.mail", "send")[0].args, [[9001]]);
  assert.equal(did("helpdesk.ticket", "message_post").length, 0, "the ticket's followers are not written to");
});

test("a reply in plain text is sent as it was typed; a subject that is already a reply is left alone", async () => {
  fresh({ lastEmail: null });
  await desk.sendReply("odoo:61", { to: "buyer@example.com", content: "Hi <Ana>,\nit fits.\n\nThanks & regards", contentType: "plainText" });
  const v = did("mail.mail", "create")[0].args[0];
  assert.equal(v.body_html, "<p>Hi &lt;Ana&gt;,<br>it fits.</p><p>Thanks &amp; regards</p>");
  assert.equal(v.subject, "Re: Will it fit?");
  assert.ok(!("parent_id" in v) && !("references" in v) && !("email_cc" in v) && !("attachment_ids" in v));
});

test("a file that is not on this ticket cannot be sent from it", async () => {
  for (const id of ["901", "902"]) {
    fresh();
    await assert.rejects(desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x", attachmentIds: [id] }), (e) => e.status === 404);
    assert.equal(did("mail.mail", "create").length, 0, `file ${id}`);
  }
  fresh();
  await assert.rejects(desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x", attachmentIds: ["900 or 1=1"] }), (e) => e.status === 400);
});

test("nothing is written in Odoo for a reply with no address, no text, or no address to send it from", async () => {
  fresh();
  await assert.rejects(desk.sendReply("odoo:60", { to: "not an address", content: "x" }), /Missing customer email/);
  await assert.rejects(desk.sendReply("odoo:60", { to: "buyer@example.com", content: "  " }), /Empty reply/);
  await assert.rejects(desk.sendReply("odoo:70", { to: "buyer@example.com", content: "x" }), (e) => e.status === 422 && /Customer Care USA/.test(e.message));
  await assert.rejects(desk.sendReply("odoo:999", { to: "buyer@example.com", content: "x" }), (e) => e.status === 404);
  assert.equal(did("mail.mail", "create").length, 0);
});

test("a reply Odoo could not send is taken off the ticket, and the agent is told why", async () => {
  fresh({ onSend: (mail) => { mail.state = "exception"; mail.failure_reason = "550 mailbox unavailable\nTraceback…"; } });
  await assert.rejects(desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x" }), (e) => e.message === "The reply was not sent: 550 mailbox unavailable");
  assert.deepEqual(world.removedMessages, [7001]);
});

test("a reply Odoo refused to send is taken off the ticket too", async () => {
  fresh({ onSend: () => { throw new OdooSays("You are not allowed to send mail"); } });
  await assert.rejects(desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x" }), /The reply was not sent: Odoo error: You are not allowed/);
  assert.deepEqual(world.removedMessages, [7001]);
});

test("when Odoo goes quiet while sending, the reply is left where it is: it may have gone", async () => {
  fresh({ onSend: () => { throw new LineDown(); } });
  await assert.rejects(desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x" }), /did not confirm the reply was sent/);
  assert.deepEqual(world.removedMessages, []);
  // …and when it did go, it counts
  fresh({ onSend: (mail) => { mail.state = "sent"; throw new LineDown(); } });
  assert.deepEqual(await desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x" }), { id: "7001" });
});

// ── a note, a file ───────────────────────────────────────────
test("a note is written for the team only, and does not make Care a follower of the ticket", async () => {
  fresh();
  const out = await desk.addTicketComment("odoo:60", "Approved a full refund.\n<see order>", ["900"]);
  assert.deepEqual(out, { id: "7100" });
  const { args, kwargs } = did("helpdesk.ticket", "message_post")[0];
  assert.deepEqual(args, [[60]]);
  assert.equal(kwargs.subtype_xmlid, "mail.mt_note");
  assert.equal(kwargs.body, "<p>Approved a full refund.<br>&lt;see order&gt;</p>");
  assert.equal(kwargs.body_is_html, true);
  assert.deepEqual(kwargs.attachment_ids, [900]);
  assert.deepEqual(kwargs.context, { mail_post_autofollow_author_skip: true, mail_create_nosubscribe: true });
  assert.equal(did("mail.mail", "create").length, 0, "nobody is emailed");
  await assert.rejects(desk.addTicketComment("odoo:60", "  ", []), /Empty note/);
  await assert.rejects(desk.addTicketComment("odoo:60", "x", ["901"]), (e) => e.status === 404);
});

test("a file is put on the ticket it was uploaded for", async () => {
  fresh();
  const out = await desk.uploadTicketAttachment("odoo:60", { buffer: Buffer.from("hello"), filename: "label.pdf", mime: "application/pdf; charset=binary" });
  assert.deepEqual(out, { id: "950", name: "label.pdf", size: 5 });
  assert.deepEqual(did("ir.attachment", "create")[0].args[0], { name: "label.pdf", datas: "aGVsbG8=", res_model: "helpdesk.ticket", res_id: 60, mimetype: "application/pdf" });
  // and can then go out on a reply
  await desk.sendReply("odoo:60", { to: "buyer@example.com", content: "x", attachmentIds: [out.id] });
  assert.deepEqual(did("mail.mail", "create")[0].args[0].attachment_ids, [[6, 0, [950]]]);
  await assert.rejects(desk.uploadTicketAttachment("odoo:999", { buffer: Buffer.from("x"), filename: "a" }), (e) => e.status === 404);
});

// ── status, subject, putting away ────────────────────────────
test("Care's status moves the ticket to the Odoo stage that says the same, and only when it has to", () => {
  const stages = STAGES.map((s) => ({ id: s.id, name: s.name, closed: s.fold }));
  const move = (status, from) => stageFor(status, stages, from);
  // closing: Solved, never Cancelled; a closed ticket stays where it is
  assert.deepEqual([move("Closed", 1), move("Closed Wayfair", 3), move("Closed", 4), move("Closed", 5)], [4, 4, null, null]);
  // junk was never a case to solve: Cancelled, where the team has such a stage
  assert.deepEqual([move("Closed Spam", 1), move("Closed Spam", 4), stageFor("Closed Spam", stages.filter((x) => x.id !== 5), 1)], [5, null, 4]);
  // waiting on the customer
  assert.deepEqual([move("Awaiting Response", 1), move("On Hold", 2), move("Pending Return", 4), move("Awaiting Response", 3)], [3, 3, 3, null]);
  // being worked on: a ticket that is open already is not moved
  assert.deepEqual([move("Open", 1), move("Escalated", 2), move("Open", 4), move("Open", 3), move("Wayfair", 5)], [null, null, 2, 2, 2]);
  // a team with stages of its own names
  const odd = [{ id: 10, name: "Inbox", closed: false }, { id: 11, name: "Doing", closed: false }, { id: 12, name: "Done", closed: true }];
  assert.deepEqual([stageFor("Closed", odd, 10), stageFor("Open", odd, 12), stageFor("Awaiting Response", odd, 10), stageFor("Closed", [], 1)], [12, 11, null, null]);
});

test("changing the status, the subject, and putting a ticket away are written to Odoo", async () => {
  fresh();
  assert.deepEqual(await desk.updateTicketStatus("odoo:60", "Closed Wayfair"), { status: "Closed Wayfair" });
  assert.deepEqual(did("helpdesk.ticket", "write")[0].args, [[60], { stage_id: 4 }]);
  fresh();
  assert.deepEqual(await desk.updateTicketStatus("odoo:60", "Escalated"), { status: "Escalated" });
  assert.equal(did("helpdesk.ticket", "write").length, 0, "an open ticket stays in its stage");
  fresh();
  await desk.updateTicketSubject("odoo:60", "  RA for PO 6975955 ");
  // deleted or junk: archived, and in the stage that says there is no case — a solved one too
  await desk.moveTicketToTrash("odoo:60");
  await desk.markTicketSpam("odoo:61", true);
  assert.deepEqual(did("helpdesk.ticket", "write").map((c) => c.args), [[[60], { name: "RA for PO 6975955" }], [[60], { active: false, stage_id: 5 }], [[61], { active: false, stage_id: 5 }]]);
  await assert.rejects(desk.moveTicketToTrash("odoo:999"), (e) => e.status === 404);
  await assert.rejects(desk.updateTicketStatus("odoo:60", " "), /Missing status/);
  await assert.rejects(desk.updateTicketSubject("odoo:60", ""), /Missing subject/);
});

// (folding two Odoo tickets into one: odoo-merge.test.js)
test("a ticket kept in Odoo and one kept in Zoho are not folded into one: it says so and touches neither", async () => {
  fresh();
  await assert.rejects(desk.mergeTickets("odoo:60", ["odoo:61", "675000000042441042"]), (e) => e.status === 422 && /cannot be merged/.test(e.message));
  await assert.rejects(desk.mergeTickets("675000000042441042", ["odoo:61"]), (e) => e.status === 422);
  assert.equal(calls.length, 0);
});

test("plain text never becomes a tag", () => {
  assert.equal(textToHtml(" a\r\nb\n\n\n<script>x</script> & c "), "<p>a<br>b</p><p>&lt;script&gt;x&lt;/script&gt; &amp; c</p>");
  assert.equal(textToHtml("   "), "");
});
