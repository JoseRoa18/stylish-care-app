// server/odoo-create.test.js — run with `npm test`.
// A ticket made from Care itself (the "New ticket" form, the website chat)
// when new tickets are kept in Odoo, and what follows from a ticket no email
// opened: how its conversation reads, and which of its emails are answers.
// Odoo is played by a stand-in; nothing is created anywhere.

import test from "node:test";
import assert from "node:assert/strict";

// read when the modules load
Object.assign(process.env, { ODOO_URL: "https://odoo.example.com", ODOO_DB: "db", ODOO_LOGIN: "care@example.com", ODOO_API_KEY: "k" });

const STAGES = [
  { id: 1, name: "New", fold: false, sequence: 0, team_ids: [1, 2] },
  { id: 4, name: "Solved", fold: true, sequence: 3, team_ids: [1, 2] },
];
const msg = (id, res_id, message_type, create_date, over = {}) => ({
  id, res_id, model: "helpdesk.ticket", message_type, create_date, date: create_date, author_id: [41, "Ana Diaz"], email_from: "Ana Diaz <ana@example.com>",
  body: "<p>Hello.</p>", attachment_ids: [], partner_ids: [], subtype_id: [1, "Discussions"], is_internal: false, ...over,
});
const ticket = (id, create_date, over = {}) => ({
  id, ticket_ref: String(id), name: "A ticket", stage_id: [1, "New"], team_id: [1, "Customer Care CA"], partner_id: false, partner_name: "Ana Diaz", partner_email: "ana@example.com",
  partner_phone: false, description: false, create_date, write_date: create_date, close_date: false, active: true, ...over,
});

// The stand-in. `world` is what this Odoo holds; `calls` what Care asked of it.
let world;
let calls;
function fresh() {
  calls = [];
  world = {
    nextId: 90,
    tickets: [
      // opened by an email: Odoo files the ticket and its email in one go, at one time
      ticket(65, "2026-12-07 15:51:43", { name: "PO Count", description: "<p>The report.</p>" }),
      // made by hand, from a call
      ticket(80, "2026-12-07 16:00:00", { name: "Call: leaking faucet", description: "<p>Customer called: the <b>faucet</b> leaks.</p>" }),
    ],
    messages: [
      msg(501, 65, "email", "2026-12-07 15:51:43", { body: "<p>The report.</p>" }),
      msg(502, 65, "email", "2026-12-07 15:58:07", { body: "<p>One more thing.</p>" }),
      msg(510, 80, "email_outgoing", "2026-12-07 16:05:00", { author_id: [3, "Agent"], email_from: '"Customer Service" <customer-care@stylishkb.odoo.com>', body: "<p>We will send a cartridge.</p>" }),
      msg(511, 80, "email", "2026-12-07 16:30:00", { body: "<p>Thank you!</p>" }),
    ],
  };
}

const matches = (row, domain) =>
  domain.every(([field, op, value]) => {
    if (field === "active") return true; // archived or not, the stand-in shows it
    const v = Array.isArray(row[field]) ? row[field][0] : row[field];
    if (op === "in") return value.includes(v);
    if (op === ">") return v > value;
    if (op === "<") return v < value;
    return v === value;
  });

function answer(model, method, args, kwargs) {
  const key = `${model}.${method}`;
  switch (key) {
    case "helpdesk.ticket.search_read": return world.tickets.filter((t) => matches(t, args[0]));
    case "helpdesk.ticket.create": {
      const id = world.nextId++;
      world.tickets.push(ticket(id, "2026-12-07 18:30:00", { ...args[0], team_id: [args[0].team_id, "Customer Care CA"] }));
      return id;
    }
    case "helpdesk.team.search_read": return [
      { id: 2, name: "Customer Care USA", alias_email: false, alias_domain_id: [1, "stylishkb.odoo.com"] },
      { id: 1, name: "Customer Care CA", alias_email: "customer-care@stylishkb.odoo.com", alias_domain_id: [1, "stylishkb.odoo.com"] },
    ];
    case "helpdesk.stage.search_read": return STAGES;
    case "ir.model.data.search_read": return [{ res_id: { mt_comment: 1, mt_note: 2 }[args[0].find(([f]) => f === "name")[2]] }];
    case "res.users.search_read": return [{ partner_id: [3, "Agent"] }];
    case "res.partner.read": return [];
    case "mail.mail.search_read": return []; // no mail of Care's kept on these tickets
    case "ir.attachment.search_read": return [];
    case "mail.message.search_read": {
      const rows = world.messages.filter((m) => matches(m, args[0])).sort((a, b) => (kwargs.order === "id desc" ? b.id - a.id : a.id - b.id));
      return kwargs.limit ? rows.slice(0, kwargs.limit) : rows;
    }
    default: throw new Error(`the stand-in has no answer for ${key}`);
  }
}

globalThis.fetch = async (_url, init) => {
  const { params } = JSON.parse(init.body);
  const reply = (body) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }), { status: 200 });
  if (params.service === "common") return reply({ result: 17 });
  const [, , , model, method, args, kwargs] = params.args;
  calls.push({ model, method, args, kwargs });
  return reply({ result: answer(model, method, args, kwargs || {}) });
};

const desk = await import("./desk.js");
const { odooEmailsAfter, readOdooRecord, toCareTicket } = await import("./odoo-desk.js");
const did = (model, method) => calls.filter((c) => c.model === model && c.method === method);
const withSwitch = async (value, fn) => {
  const before = process.env.ODOO_DESK;
  process.env.ODOO_DESK = value;
  try { return await fn(); } finally { if (before === undefined) delete process.env.ODOO_DESK; else process.env.ODOO_DESK = before; }
};

// ── making the ticket ────────────────────────────────────────
test("a ticket made from Care is opened in Odoo, in the team that has an address, with what was typed", async () => {
  fresh();
  const t = await withSwitch("on", () => desk.createTicket({
    subject: "  Website chat: do you ship to Quebec?  ", description: "Do you ship\nto <Quebec>?", email: " Ana.Diaz@Example.com ", name: "Ana Diaz", phone: " 613 555 0100 ", channel: "Chat",
  }));
  assert.deepEqual(did("helpdesk.ticket", "create")[0].args[0], {
    name: "Website chat: do you ship to Quebec?",
    team_id: 1, // the one a reply can be sent from
    partner_name: "Ana Diaz",
    description: "<p>Do you ship<br>to &lt;Quebec&gt;?</p>",
    partner_email: "ana.diaz@example.com",
    partner_phone: "613 555 0100",
  });
  // it comes back as Care lists a ticket, with the channel Care gave it
  assert.deepEqual([t.id, t.number, t.subject, t.status, t.channel, t.customerName, t.customerEmail, t.createdTime], ["odoo:90", "90", "Website chat: do you ship to Quebec?", "Open", "Chat", "Ana Diaz", "ana.diaz@example.com", "2026-12-07T18:30:00.000Z"]);
  assert.deepEqual(desk.ticketRowExtra(t), { odoo_ticket_id: 90 });
  assert.equal(desk.ticketRowExtra({ id: "675000000042441042" }), undefined, "a Zoho ticket's row needs nothing more");
});

test("a ticket with no address and no name is still made, as a call; one with no subject is not", async () => {
  fresh();
  const t = await withSwitch("on", () => desk.createTicket({ subject: "Asked about delivery times", description: "" }));
  assert.deepEqual(did("helpdesk.ticket", "create")[0].args[0], { name: "Asked about delivery times", team_id: 1, partner_name: "Customer", description: "" });
  assert.deepEqual([t.id, t.channel], ["odoo:90", "Phone"]);
  fresh();
  await withSwitch("on", () => assert.rejects(desk.createTicket({ subject: "   ", description: "x" }), /Missing subject/));
  assert.equal(calls.length, 0);
});

test("Odoo keeps no channel: Care's own is kept, and a ticket Care knows nothing about came by email", () => {
  const t = world.tickets[0];
  assert.equal(toCareTicket(t, null).channel, "Email");
  assert.equal(toCareTicket(t, null, { channel: "Chat" }).channel, "Chat");
  assert.equal(toCareTicket(t, null, { channel: "  " }).channel, "Email");
});

// ── a ticket no email opened ─────────────────────────────────
test("what was typed when a ticket was made by hand is the first thing said on it", async () => {
  fresh();
  const conv = await desk.getConversation("odoo:80");
  assert.deepEqual(conv.map((m) => [m.id, m.direction]), [["opening-80", "in"], ["510", "out"], ["511", "in"]]);
  const first = conv[0];
  assert.deepEqual([first.author, first.from, first.text, first.html, first.createdTime, first.attachments], ["Ana Diaz", "Ana Diaz <ana@example.com>", "Customer called: the faucet leaks.", "<p>Customer called: the <b>faucet</b> leaks.</p>", "2026-12-07T16:00:00.000Z", []]);
  // a ticket an email opened says it once: the email, not its copy in the description
  const mailed = await desk.getConversation("odoo:65");
  assert.deepEqual(mailed.map((m) => [m.id, m.direction]), [["501", "in"], ["502", "in"]]);
  // made by hand with nothing typed: nothing to show
  world.tickets[1].description = "<p><br></p>";
  assert.deepEqual((await desk.getConversation("odoo:80")).map((m) => m.id), ["510", "511"]);
});

test("the email a ticket was opened with is told from one that came in later, by when Odoo filed it", async () => {
  fresh();
  const emails = await odooEmailsAfter(500);
  assert.deepEqual(emails.map((m) => [m.id, m.odooId, m.ticketId, m.first, m.incoming]), [
    [501, 65, "odoo:65", true, true],
    [502, 65, "odoo:65", false, true],
    // the first email on a ticket made by hand is the customer's answer, not what opened it
    [511, 80, "odoo:80", false, true],
  ]);
  assert.equal(emails[1].time, "2026-12-07T15:58:07.000Z");
  assert.deepEqual(await odooEmailsAfter(511), []);
});

test("reading a ticket back says whether an email opened it", async () => {
  fresh();
  assert.equal((await readOdooRecord(65)).opened_by_email, true);
  assert.equal((await readOdooRecord(80)).opened_by_email, false, "its only email came half an hour after it was made");
  world.tickets.push(ticket(81, "2026-12-07 17:00:00", { description: "<p>Made in Odoo.</p>" }));
  const r = await readOdooRecord(81);
  assert.deepEqual([r.opened_by_email, r.description], [false, "<p>Made in Odoo.</p>"]);
  assert.equal(await readOdooRecord(999), null);
});
