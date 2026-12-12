// server/odoo-merge.test.js — run with `npm test`.
// Two things Care does across tickets that live in Odoo: folding tickets into
// one, and finding a ticket by words inside its messages. Odoo is played by a
// stand-in; nothing is moved, archived or searched anywhere real.

import test from "node:test";
import assert from "node:assert/strict";

// read when the modules load
Object.assign(process.env, { ODOO_URL: "https://odoo.example.com", ODOO_DB: "db", ODOO_LOGIN: "care@example.com", ODOO_API_KEY: "k" });

const NOTE = 2; // the id of Odoo's "Note" subtype in this stand-in
const msg = (id, res_id, message_type, create_date, over = {}) => ({
  id, res_id, model: "helpdesk.ticket", message_type, create_date, date: create_date, author_id: [41, "Ana Diaz"], email_from: "Ana Diaz <ana@example.com>",
  body: "<p>Hello.</p>", attachment_ids: [], partner_ids: [], subtype_id: [1, "Discussions"], is_internal: false, record_name: "", ...over,
});
const ticket = (id, create_date, over = {}) => ({
  id, ticket_ref: String(id), name: "A ticket", stage_id: [1, "New"], team_id: [1, "Customer Care CA"], partner_id: false, partner_name: "Ana Diaz", partner_email: "ana@example.com",
  partner_phone: false, description: false, create_date, write_date: create_date, close_date: false, active: true, ...over,
});
const agent = { author_id: [3, "Agent"], email_from: '"Customer Service" <customer-care@stylishkb.odoo.com>' };

// The stand-in. `world` is what this Odoo holds; `calls` what Care asked of it.
let world;
let calls;
function fresh() {
  calls = [];
  world = {
    nextMessage: 700,
    failOn: null, // "model.method" that fails, once
    tickets: [
      // opened by an email, earlier in the day
      ticket(65, "2026-12-07 15:51:43", { name: "Leaking faucet", description: "<p>My faucet leaks.</p>" }),
      // made by hand from a call, later: what was typed is its description
      ticket(70, "2026-12-07 18:29:02", { name: "Call about the faucet", description: "<p>Customer called: R&amp;D says the <b>cartridge</b> is faulty.</p>" }),
      ticket(71, "2026-12-07 19:00:00", { name: "Photos", description: "<p>Here are the photos.</p>" }),
    ],
    messages: [
      msg(501, 65, "email", "2026-12-07 15:51:43", { body: "<p>My faucet leaks.</p>", attachment_ids: [900] }),
      msg(502, 65, "email_outgoing", "2026-12-07 16:05:00", { ...agent, body: "<p>We will send a cartridge.</p>" }),
      msg(503, 65, "comment", "2026-12-07 16:06:00", { ...agent, subtype_id: [NOTE, "Note"], body: "<p>Warranty checked.</p>" }),
      msg(504, 65, "notification", "2026-12-07 16:07:00", { ...agent, subtype_id: [NOTE, "Note"], body: "<p>Stage changed</p>" }),
      msg(601, 71, "email", "2026-12-07 19:00:00", { body: "<p>Here are the photos of the faucet.</p>", attachment_ids: [910] }),
    ],
    files: [
      { id: 900, name: "leak.jpg", file_size: 10, res_model: "helpdesk.ticket", res_id: 65 },
      { id: 910, name: "photo.jpg", file_size: 20, res_model: "helpdesk.ticket", res_id: 71 },
      { id: 911, name: "invoice.pdf", file_size: 30, res_model: "account.move", res_id: 71 },
    ],
  };
}

const matches = (row, domain) =>
  domain.every(([field, op, value]) => {
    if (field === "active") return true; // archived or not, the stand-in shows it
    const v = Array.isArray(row[field]) ? row[field][0] : row[field];
    if (op === "in") return value.includes(v);
    if (op === "ilike") return String(v || "").toLowerCase().includes(String(value).toLowerCase());
    return v === value;
  });

class LineDown extends Error {}

function answer(model, method, args, kwargs) {
  const key = `${model}.${method}`;
  if (world.failOn === key) { world.failOn = null; throw new LineDown(); }
  switch (key) {
    case "helpdesk.ticket.search_read": {
      const rows = world.tickets.filter((t) => matches(t, args[0])).sort((a, b) => (kwargs.order === "id desc" ? b.id - a.id : a.id - b.id));
      return kwargs.limit ? rows.slice(0, kwargs.limit) : rows;
    }
    case "helpdesk.ticket.write": for (const t of world.tickets) if (args[0].includes(t.id)) Object.assign(t, args[1]); return true;
    case "helpdesk.ticket.message_post": {
      const id = world.nextMessage++;
      world.messages.push(msg(id, args[0][0], kwargs.message_type, "2026-12-07 20:00:00", { ...agent, subtype_id: [NOTE, "Note"], body: kwargs.body }));
      return id;
    }
    case "mail.message.search_read": {
      const rows = world.messages.filter((m) => matches(m, args[0])).sort((a, b) => (kwargs.order === "id desc" ? b.id - a.id : a.id - b.id));
      return kwargs.limit ? rows.slice(0, kwargs.limit) : rows;
    }
    case "mail.message.write": for (const m of world.messages) if (args[0].includes(m.id)) Object.assign(m, args[1]); return true;
    case "ir.attachment.search_read": return world.files.filter((f) => matches(f, args[0]));
    case "ir.attachment.write": for (const f of world.files) if (args[0].includes(f.id)) Object.assign(f, args[1]); return true;
    case "helpdesk.team.search_read": return [{ id: 1, name: "Customer Care CA", alias_email: "customer-care@stylishkb.odoo.com", alias_domain_id: [1, "stylishkb.odoo.com"] }];
    case "ir.model.data.search_read": return [{ res_id: { mt_comment: 1, mt_note: NOTE }[args[0].find(([f]) => f === "name")[2]] }];
    case "res.users.search_read": return [{ partner_id: [3, "Agent"] }];
    case "res.partner.read": return [];
    case "mail.mail.search_read": return []; // no mail of Care's kept on these tickets
    default: throw new Error(`the stand-in has no answer for ${key}`);
  }
}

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
    throw e;
  }
};

const desk = await import("./desk.js");
const { searchOdooContent } = await import("./odoo-desk.js");
const { mergedRow } = await import("./tickets-sync.js");
const did = (model, method) => calls.filter((c) => c.model === model && c.method === method);
const on = (ticketId) => world.messages.filter((m) => m.res_id === ticketId).map((m) => m.id);
const changed = () => calls.filter((c) => /^(write|create|unlink|message_post|send)$/.test(c.method));

// ── folding tickets into one ─────────────────────────────────
test("a ticket folded into another hands over what was said on it and its files, and is archived; nobody is emailed", async () => {
  fresh();
  assert.deepEqual(await desk.mergeTickets("odoo:70", ["odoo:71"]), { merged: 1 });
  // the email is the other ticket's now, and so is the file it brought
  assert.deepEqual([world.messages.find((m) => m.id === 601).res_id, world.messages.find((m) => m.id === 601).record_name], [70, "Call about the faucet"]);
  assert.equal(world.files.find((f) => f.id === 910).res_id, 70);
  assert.equal(world.files.find((f) => f.id === 911).res_id, 71, "what is not a ticket's file is left alone");
  assert.deepEqual(world.tickets.map((t) => [t.id, t.active]), [[65, true], [70, true], [71, false]]);
  // a note on the ticket that stays says which ticket came in; nothing was typed on that one
  const note = world.messages.find((m) => m.res_id === 70 && m.message_type === "comment");
  assert.equal(note.body, '<p>Ticket #71 "Photos", from Ana Diaz (ana@example.com), was merged into this one.</p>');
  // and the emptied one says where it went, as a log line, not as something said on it
  const log = world.messages.find((m) => m.res_id === 71);
  assert.deepEqual([log.message_type, /Merged into ticket #70 "Call about the faucet"/.test(log.body)], ["notification", true]);
  assert.equal(calls.filter((c) => c.model === "mail.mail").length, 0, "no email is written");
  for (const c of did("helpdesk.ticket", "message_post")) assert.equal(c.kwargs.subtype_xmlid, "mail.mt_note");

  // the ticket that stays now reads as one conversation, with the file on its message
  const convo = await desk.getConversation("odoo:70");
  assert.deepEqual(convo.map((m) => [m.id, m.direction]), [["opening-70", "in"], ["601", "in"]]);
  assert.deepEqual(convo[1].attachments, [{ id: "910", name: "photo.jpg", size: 20 }]);
  assert.deepEqual((await desk.listTicketAttachments("odoo:70")).map((a) => a.id), ["910"]);
  assert.deepEqual(on(71), [log.id], "nothing said is left on the other");
});

test("what was typed on a ticket made by hand goes along as a note, and what was said earlier is read first", async () => {
  fresh();
  // the call's ticket (70, nothing but what was typed) into the email's
  await desk.mergeTickets("odoo:65", ["odoo:70"]);
  assert.equal(did("helpdesk.ticket", "message_post")[0].kwargs.body, '<p>Ticket #70 "Call about the faucet", from Ana Diaz (ana@example.com), was merged into this one.</p><p>It was opened with:</p><p>Customer called: R&amp;D says the cartridge is faulty.</p>');
  // and it reads back as a note of the ticket that stays
  assert.match((await desk.listTicketComments("odoo:65")).pop().content, /^Ticket #70 .* was merged into this one\.\s+It was opened with:\s+Customer called: R&D says the cartridge is faulty\.$/);

  // the other way round: the email's ticket (65, earlier) into the call's (70)
  fresh();
  await desk.mergeTickets("odoo:70", ["odoo:65"]);
  assert.deepEqual(on(65), [504, 701], "Odoo's own log of the ticket stays with it, with the line that says where it went");
  const convo = await desk.getConversation("odoo:70");
  assert.deepEqual(convo.map((m) => m.id), ["501", "502", "opening-70"], "in the order things were said");
  const notes = await desk.listTicketComments("odoo:70");
  assert.deepEqual(notes.map((n) => n.content), ["Warranty checked.", 'Ticket #65 "Leaking faucet", from Ana Diaz (ana@example.com), was merged into this one.'], "an email's ticket says it once: its email came along");
});

test("several tickets are folded in one after the other; the same one twice, or the ticket itself, counts once", async () => {
  fresh();
  assert.deepEqual(await desk.mergeTickets("odoo:70", ["odoo:65", "odoo:71", "odoo:65", "odoo:70"]), { merged: 2 });
  assert.deepEqual(world.tickets.map((t) => t.active), [false, true, false]);
  assert.deepEqual((await desk.getConversation("odoo:70")).map((m) => m.id), ["501", "502", "opening-70", "601"]);
});

test("nothing is moved unless every ticket is still in Odoo", async () => {
  fresh();
  await assert.rejects(desk.mergeTickets("odoo:70", ["odoo:71", "odoo:99"]), (e) => e.status === 404 && /#99 is not in Odoo any more: nothing was merged/.test(e.message));
  world.tickets[1].active = false; // the one to merge into was put away meanwhile
  await assert.rejects(desk.mergeTickets("odoo:70", ["odoo:71"]), (e) => e.status === 404 && /#70/.test(e.message));
  await assert.rejects(desk.mergeTickets("odoo:70", ["odoo:70"]), (e) => e.status === 400);
  assert.deepEqual(changed(), []);
  assert.deepEqual(on(71), [601]);
});

test("a merge that stopped halfway is finished by asking again", async () => {
  fresh();
  world.failOn = "mail.message.write"; // Odoo stops answering after the files have moved
  await assert.rejects(desk.mergeTickets("odoo:70", ["odoo:71"]), /did not answer/);
  assert.deepEqual([world.files.find((f) => f.id === 910).res_id, on(71), world.tickets[2].active], [70, [601], true]);
  await desk.mergeTickets("odoo:70", ["odoo:71"]);
  assert.deepEqual([world.messages.find((m) => m.id === 601).res_id, world.tickets[2].active], [70, false]);
  assert.equal(world.messages.filter((m) => m.res_id === 70 && m.message_type === "comment").length, 1, "the note is written once");

  // stopped later, once the email had moved: asked again, the note does not
  // take the email's own text for something typed when the ticket was made
  fresh();
  world.failOn = "helpdesk.ticket.message_post";
  await assert.rejects(desk.mergeTickets("odoo:70", ["odoo:71"]), /did not answer/);
  assert.deepEqual([on(71), world.tickets[2].active], [[], true]);
  await desk.mergeTickets("odoo:70", ["odoo:71"]);
  assert.equal(world.messages.find((m) => m.res_id === 70 && m.message_type === "comment").body, '<p>Ticket #71 "Photos", from Ana Diaz (ana@example.com), was merged into this one.</p>');
  assert.equal(world.tickets[2].active, false);

  // the line written on the emptied ticket is not worth failing a finished merge for
  fresh();
  let posts = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const { params } = JSON.parse(init.body);
    if (params.args?.[4] === "message_post" && ++posts === 2) throw new TypeError("fetch failed");
    return real(url, init);
  };
  const errors = [];
  const say = console.error;
  console.error = (line) => errors.push(line);
  try {
    assert.deepEqual(await desk.mergeTickets("odoo:70", ["odoo:71"]), { merged: 1 });
  } finally {
    globalThis.fetch = real;
    console.error = say;
  }
  assert.equal(world.tickets[2].active, false);
  assert.match(errors[0], /ticket 71: merged into 70, but that could not be written on it/);
});

// ── the row of the ticket that stays ─────────────────────────
test("the ticket that stays takes the newest thing a customer wrote, and is opened again if open work was folded into it", () => {
  const mine = { id: "odoo:65", status: "Closed Wayfair", customer_response_time: "2026-12-07T15:51:43+00:00" };
  const open = { id: "odoo:71", status: "Open", customer_response_time: "2026-12-07T19:00:00+00:00" };
  const closed = { id: "odoo:72", status: "Closed", customer_response_time: "2026-12-06T10:00:00+00:00" };
  assert.deepEqual(mergedRow(mine, [open, closed]), { patch: { customer_response_time: "2026-12-07T19:00:00+00:00", status: "Open", closed_time: null }, reopen: true });
  // closed into closed stays closed; nothing newer, nothing to say
  assert.deepEqual(mergedRow(mine, [closed]), { patch: {}, reopen: false });
  // an open ticket keeps the status the team gave it
  assert.deepEqual(mergedRow({ ...mine, status: "Escalated" }, [open]), { patch: { customer_response_time: "2026-12-07T19:00:00+00:00" }, reopen: false });
  // rows that could not be read change nothing
  assert.deepEqual(mergedRow(undefined, []), { patch: {}, reopen: false });
});

// ── finding a ticket by what was said on it ──────────────────
test("a search inside Odoo finds tickets by a message, a note or what was typed, the last written on first", async () => {
  fresh();
  assert.deepEqual(await searchOdooContent("FAUCET"), [71, 65]);
  assert.deepEqual(await searchOdooContent("cartridge"), [65, 70], "what was typed on a ticket made by hand counts");
  assert.deepEqual(await searchOdooContent("warranty checked"), [65], "a note counts");
  assert.deepEqual(await searchOdooContent("stage changed"), [], "Odoo's own log does not");
  assert.deepEqual(await searchOdooContent("faucet", { limit: 2 }), [71, 65]);
  // asked as Odoo keeps it: a message is HTML
  calls = [];
  assert.deepEqual(await searchOdooContent(" R&D "), [70]);
  assert.deepEqual(did("mail.message", "search_read")[0].args[0].find(([f]) => f === "body"), ["body", "ilike", "R&amp;D"]);
  // too short to mean anything: Odoo is not asked
  calls = [];
  assert.deepEqual(await searchOdooContent("fa"), []);
  assert.equal(calls.length, 0);
});
