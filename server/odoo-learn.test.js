// server/odoo-learn.test.js — run with `npm test`.
// What the KB learner (resolved-tickets.js) is given to read of a closed
// ticket that lives in Odoo, and whom it takes each message to be for. Odoo
// is played by a stand-in; nothing is learned, written or sent to a model.

import test from "node:test";
import assert from "node:assert/strict";

// read when the modules load
Object.assign(process.env, { ODOO_URL: "https://odoo.example.com", ODOO_DB: "db", ODOO_LOGIN: "care@example.com", ODOO_API_KEY: "k" });

const STAGES = [
  { id: 1, name: "New", fold: false, sequence: 0, team_ids: [1] },
  { id: 4, name: "Solved", fold: true, sequence: 3, team_ids: [1] },
];
const NOTE = 2;
const CARE = '"Customer Service Stylish Sinks and Faucets" <customer-care@stylishkb.odoo.com>';
const msg = (id, res_id, message_type, create_date, over = {}) => ({
  id, res_id, model: "helpdesk.ticket", message_type, create_date, date: create_date, author_id: [41, "Ana Diaz"], email_from: "Ana Diaz <ana@example.com>",
  body: "<p>Hello.</p>", attachment_ids: [], partner_ids: [], subtype_id: [1, "Discussions"], is_internal: false, ...over,
});
const sent = (id, res_id, create_date, body) => msg(id, res_id, "email_outgoing", create_date, { author_id: [3, "Agent"], email_from: CARE, body });
const ticket = (id, create_date, over = {}) => ({
  id, ticket_ref: String(id), name: "A ticket", stage_id: [4, "Solved"], team_id: [1, "Customer Care CA"], partner_id: false, partner_name: "Ana Diaz", partner_email: "ana@example.com",
  partner_phone: false, description: false, create_date, write_date: create_date, close_date: "2026-12-08 15:00:00", active: true, ...over,
});

let world;
function fresh() {
  world = {
    tickets: [
      // an email from a customer, answered, closed
      ticket(74, "2026-12-07 19:22:01", { name: "Faucet drips", description: "<p>My faucet drips.</p>" }),
      // the website's form: it comes from the form service, in a visitor's name
      ticket(72, "2026-12-07 18:52:40", { name: "New form submission", partner_name: "Wix Forms", partner_email: "no-reply@crm.wix-forms.com", description: "<p>Name: Bo. Email: bo@visitor.example. Do you ship to Quebec?</p>" }),
      // a call, written down by an agent: no address, no email
      ticket(80, "2026-12-08 10:00:00", { name: "Call: warranty", partner_name: "Cy", partner_email: false, description: "<p>Customer called to ask how long the warranty of a sink is.</p>" }),
    ],
    messages: [
      msg(801, 74, "email", "2026-12-07 19:22:01", { body: "<p>My faucet drips. What can I do?</p>" }),
      sent(802, 74, "2026-12-07 19:40:00", "<p>We will send you a new cartridge, free under the warranty.</p>"),
      sent(803, 74, "2026-12-07 19:45:00", "<p>Please ship one cartridge at our cost price.</p>"),
      msg(804, 74, "comment", "2026-12-07 19:46:00", { author_id: [3, "Agent"], email_from: CARE, subtype_id: [NOTE, "Note"], body: "<p>Warranty checked: bought in March.</p>" }),
      msg(805, 74, "notification", "2026-12-08 15:00:00", { body: "<p>Stage changed</p>" }),
      sent(806, 74, "2026-12-08 15:00:05", '<p>Hi Ana,</p><p>We\'ve just wrapped up your case. Would you tell us how we did?</p><p><a href="https://stylish-care-app.vercel.app/survey.html?t=abc">open the short form</a></p>'),
      msg(807, 74, "email", "2026-12-08 16:00:00", { body: "<p>It arrived, thank you!</p>" }),
      msg(810, 72, "email", "2026-12-07 18:52:40", { author_id: false, email_from: "Wix Forms <no-reply@crm.wix-forms.com>", body: "<p>Name: Bo. Email: bo@visitor.example. Do you ship to Quebec?</p>" }),
      sent(811, 72, "2026-12-07 19:00:00", "<p>Yes, we ship to every province.</p>"),
      sent(820, 80, "2026-12-08 10:05:00", "<p>As discussed on the phone, the warranty of our sinks is for life.</p>"),
    ],
    // what Care sent keeps its own addresses; the mail of 820 was not kept
    mails: [
      { id: 9002, mail_message_id: [802, ""], email_to: "ana@example.com" },
      { id: 9003, mail_message_id: [803, ""], email_to: "Parts Co <orders@parts.example>" },
      { id: 9006, mail_message_id: [806, ""], email_to: "ana@example.com" },
      { id: 9011, mail_message_id: [811, ""], email_to: "bo@visitor.example" },
    ],
  };
}

const matches = (row, domain) =>
  domain.every(([field, op, value]) => {
    if (field === "active") return op === "=" ? row.active === value : true;
    const v = Array.isArray(row[field]) ? row[field][0] : row[field];
    return op === "in" ? value.includes(v) : v === value;
  });

function answer(model, method, args, kwargs) {
  const key = `${model}.${method}`;
  switch (key) {
    case "helpdesk.ticket.search_read": return world.tickets.filter((t) => matches(t, args[0]));
    case "helpdesk.team.search_read": return [{ id: 1, name: "Customer Care CA", alias_email: "customer-care@stylishkb.odoo.com", alias_domain_id: [1, "stylishkb.odoo.com"] }];
    case "helpdesk.stage.search_read": return STAGES;
    case "mail.message.search_read": return world.messages.filter((m) => matches(m, args[0])).sort((a, b) => a.id - b.id);
    case "mail.mail.search_read": return world.mails.filter((m) => matches(m, args[0]));
    case "ir.model.data.search_read": return [{ res_id: { mt_comment: 1, mt_note: NOTE }[args[0].find(([f]) => f === "name")[2]] }];
    case "res.users.search_read": return [{ partner_id: [3, "Agent"] }];
    case "res.partner.read": return (world.partners || []).filter((p) => args[0].includes(p.id));
    case "ir.attachment.search_read": return [];
    default: throw new Error(`the stand-in has no answer for ${key}`);
  }
}

let calls = [];
globalThis.fetch = async (_url, init) => {
  const { params } = JSON.parse(init.body);
  const reply = (body) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }), { status: 200 });
  if (params.service === "common") return reply({ result: 17 });
  const [, , , model, method, args, kwargs] = params.args;
  calls.push({ model, method });
  return reply({ result: answer(model, method, args, kwargs || {}) });
};

const desk = await import("./desk.js");
const { labelTurns } = await import("./resolved-tickets.js");
// as resolved-tickets.js passes it: the survey mail is not something to learn from
const isSurvey = (th) => th.direction === "out" && /wrapped up your case|survey\.html\?t=/i.test(th.summary || "");
const sides = (turns) => turns.map((t) => `${t.direction === "out" ? "→" : "←"}${t.side}`);

test("a closed ticket kept in Odoo is handed to the learner as a Zoho one is", async () => {
  fresh();
  const t = await desk.getTicketForLearning("odoo:74");
  assert.deepEqual(t, {
    id: "odoo:74", number: "74", subject: "Faucet drips", status: "Closed", isSpam: false,
    closedTime: null, // Care's own row says when
    threadCount: 5, commentCount: 1, email: "ana@example.com",
    webUrl: "https://odoo.example.com/web#id=74&model=helpdesk.ticket&view_type=form",
  });
  // reopened in Odoo itself: not a closed ticket any more
  world.tickets[0].stage_id = [1, "New"];
  assert.equal((await desk.getTicketForLearning("odoo:74")).status, "Open");
  // put away in Odoo: gone for the learner
  world.tickets[0].active = false;
  assert.equal(await desk.getTicketForLearning("odoo:74"), null);
});

test("each message says who it went to, the survey is left out, and only what was said is read", async () => {
  fresh();
  const { threads, total } = await desk.getThreadsForLearning("odoo:74", { skip: isSurvey });
  assert.equal(total, 4);
  assert.deepEqual(threads.map((t) => [t.id, t.direction, t.to]), [
    ["801", "in", ""],
    ["802", "out", "ana@example.com"],
    ["803", "out", "Parts Co <orders@parts.example>"],
    // her answer to the team's reply went to the team's own address
    ["807", "in", '"Customer Service Stylish Sinks and Faucets" <customer-care@stylishkb.odoo.com>'],
  ]);
  assert.equal(threads[1].text, "We will send you a new cartridge, free under the warranty.");
  assert.deepEqual(threads[0], { id: "801", direction: "in", from: "Ana Diaz <ana@example.com>", to: "", isForward: false, createdTime: "2026-12-07T19:22:01.000Z", text: "My faucet drips. What can I do?" });
  // the note is the notes' (desk.listTicketComments), and Odoo's log is nobody's
  assert.deepEqual((await desk.listTicketComments("odoo:74")).map((n) => n.content), ["Warranty checked: bought in March."]);

  // a reply to a supplier is told from what the customer was told
  const turns = labelTurns(await desk.getTicketForLearning("odoo:74"), threads);
  assert.deepEqual(sides(turns), ["←customer", "→customer", "→third_party", "←customer"]);
});

test("a long text is cut, and a long ticket keeps the question and the newest messages", async () => {
  fresh();
  world.messages = [
    msg(900, 74, "email", "2026-12-07 19:22:01", { body: `<p>${"word ".repeat(900)}</p>` }),
    ...Array.from({ length: 30 }, (_v, i) => msg(901 + i, 74, "email", "2026-12-07 20:00:00", { body: `<p>message ${i + 1}</p>` })),
  ];
  const { threads, total } = await desk.getThreadsForLearning("odoo:74", { maxThreads: 6, clip: 100 });
  assert.equal(total, 31);
  assert.deepEqual(threads.map((t) => t.id), ["900", "901", "927", "928", "929", "930"]);
  assert.equal(threads[0].text.length, 100 + " […]".length);
  assert.ok(threads[0].text.endsWith(" […]"));
});

test("a website form is the visitor's question, and the reply to the visitor is what the customer was told", async () => {
  fresh();
  const t = await desk.getTicketForLearning("odoo:72");
  const { threads } = await desk.getThreadsForLearning("odoo:72", { skip: isSurvey });
  assert.equal(t.email, "no-reply@crm.wix-forms.com");
  assert.deepEqual(sides(labelTurns(t, threads)), ["←request", "→customer"]);
  // had the reply gone to someone else as well, only the visitor is the customer
  world.messages.push(sent(812, 72, "2026-12-07 19:05:00", "<p>Can you quote freight to Quebec?</p>"));
  world.mails.push({ id: 9012, mail_message_id: [812, ""], email_to: "quotes@carrier.example" });
  const again = await desk.getThreadsForLearning("odoo:72");
  assert.deepEqual(sides(labelTurns(t, again.threads)), ["←request", "→customer", "→third_party"]);
});

test("a call written down by an agent is the request, and the reply after it the answer", async () => {
  fresh();
  const t = await desk.getTicketForLearning("odoo:80");
  assert.deepEqual([t.threadCount, t.commentCount, t.email], [2, 0, ""]);
  const { threads } = await desk.getThreadsForLearning("odoo:80");
  assert.deepEqual(threads.map((x) => [x.id, x.direction, x.text.slice(0, 15)]), [["opening-80", "in", "Customer called"], ["820", "out", "As discussed on"]]);
  assert.deepEqual(sides(labelTurns(t, threads)), ["←request", "→customer"]);
});

test("reading for the learner changes nothing in Odoo", async () => {
  fresh();
  calls = [];
  await desk.getTicketForLearning("odoo:74");
  await desk.getThreadsForLearning("odoo:74", { skip: isSurvey });
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((c) => !["search_read", "read"].includes(c.method)), []);
});

test("mail the team's own Odoo address appears in is ours, as Zoho's is", () => {
  const t = { email: "ana@example.com" };
  const turns = labelTurns(t, [
    { id: "1", direction: "in", from: "ana@example.com", to: "" },
    { id: "2", direction: "out", from: "customer-care@stylishkb.odoo.com", to: "customer-care@stylishkb.odoo.com, pricing@stylishkb.com" },
  ]);
  assert.deepEqual(sides(turns), ["←customer", "→colleague"]);
});

// ── for an email of a Zoho ticket that reached Odoo (desk.js, zohoConversation) ──
test("Odoo says which emails reached a ticket, from whom, to which of the people it knows, and who they were copied to", async () => {
  fresh();
  const { odooCorrespondents } = await import("./odoo-desk.js");
  world.tickets[0].email_cc = '"Bo Lee" <bo@example.com>, cy@example.com';
  world.tickets[2].active = false; // an archived ticket is still read
  world.partners = [
    { id: 3, name: "Customer Service", email: "care@example.com" },
    { id: 7, name: "Bo Lee", email: "BO@example.com" }, // in the Cc: not in To
    { id: 8, name: "Ana Diaz", email: "ana@example.com" }, // the sender herself
    { id: 9, name: "dee@example.com", email: '"Dee" <dee@example.com>' },
    { id: 10, name: "Nobody", email: false },
  ];
  world.messages.find((m) => m.id === 801).partner_ids = [3, 7, 8, 9, 10, 3];
  world.messages.push(msg(830, 80, "email", "2026-12-08 11:00:00", { email_from: '"Cy Fox" <Cy@Example.com>', partner_ids: [3] }), msg(831, 80, "email", "2026-12-08 11:05:00", { email_from: false }));
  calls = [];
  const known = await odooCorrespondents([74, "80", 74, 999, "x", 0]);
  assert.deepEqual([...known], [
    [74, { cc: '"Bo Lee" <bo@example.com>, cy@example.com', emails: [
      { name: "Ana Diaz", email: "ana@example.com", time: "2026-12-07T19:22:01.000Z", to: ['"Customer Service" <care@example.com>', "dee@example.com"] },
      { name: "Ana Diaz", email: "ana@example.com", time: "2026-12-08T16:00:00.000Z", to: [] },
    ] }],
    // what the team sent is not an email that came in, nor one with no sender
    [80, { cc: "", emails: [{ name: "Cy Fox", email: "cy@example.com", time: "2026-12-08T11:00:00.000Z", to: ['"Customer Service" <care@example.com>'] }] }],
  ]);
  assert.deepEqual(calls, [{ model: "helpdesk.ticket", method: "search_read" }, { model: "mail.message", method: "search_read" }, { model: "res.partner", method: "read" }]);
  // nothing to ask about: Odoo is not asked
  calls = [];
  assert.deepEqual([(await odooCorrespondents([])).size, (await odooCorrespondents(undefined)).size, calls.length], [0, 0, 0]);
});
