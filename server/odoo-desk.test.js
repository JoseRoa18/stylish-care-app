// server/odoo-desk.test.js — run with `npm test`.
// An Odoo ticket and its messages, turned into the shapes Care shows
// (toCareTicket, statusFor, toCareMessage). Nothing here calls Odoo.

import test from "node:test";
import assert from "node:assert/strict";

// the Odoo address is read when the module loads
process.env.ODOO_URL = "https://odoo.example.com/";
const { isOdooId, careId, statusFor, toCareTicket, toCareMessage } = await import("./odoo-desk.js");
const { odooTime } = await import("./odoo-rpc.js");

const open = { id: 1, name: "New", closed: false };
const hold = { id: 3, name: "On Hold", closed: false };
const solved = { id: 4, name: "Solved", closed: true };

test("Care's id for an Odoo ticket", () => {
  assert.equal(careId(55), "odoo:55");
  assert.ok(isOdooId("odoo:55"));
  for (const id of ["55", "bb:55", "675000000042441042", "odoo:", "odoo:5a", "", null]) assert.ok(!isOdooId(id), String(id));
});

test("Odoo's datetimes are UTC", () => {
  assert.equal(odooTime("2026-12-07 12:19:10"), "2026-12-07T12:19:10.000Z");
  for (const v of [false, "", null, undefined, "not a date"]) assert.equal(odooTime(v), null);
});

test("the stage only decides open or closed; Care's own status is kept when it agrees", () => {
  assert.equal(statusFor(open, undefined), "Open");
  assert.equal(statusFor(hold, undefined), "Awaiting Response");
  assert.equal(statusFor(solved, undefined), "Closed");
  // Care says more than the stage does
  assert.equal(statusFor(solved, "Closed Wayfair"), "Closed Wayfair");
  assert.equal(statusFor(open, "Escalated"), "Escalated");
  assert.equal(statusFor(hold, "Open"), "Open");
  // the stage moved to the other side: it wins
  assert.equal(statusFor(solved, "Open"), "Closed");
  assert.equal(statusFor(open, "Closed Wayfair"), "Open");
  assert.equal(statusFor(hold, "Closed"), "Awaiting Response");
});

test("an Odoo ticket as Care lists it", () => {
  const record = {
    id: 55, ticket_ref: "55", name: " Will the A-04 colander fit? ", stage_id: [1, "New"],
    partner_name: '"Nick Dahl" <Nick.Dahl@Example.com>', partner_email: '"Nick Dahl" <Nick.Dahl@Example.com>',
    create_date: "2026-12-07 12:19:10", write_date: "2026-12-07 12:19:11", close_date: false, active: true,
  };
  const t = toCareTicket(record, open);
  assert.equal(t.id, "odoo:55");
  assert.equal(t.number, "55");
  assert.equal(t.subject, "Will the A-04 colander fit?");
  assert.equal(t.status, "Open");
  assert.equal(t.customerName, "Nick Dahl");
  assert.equal(t.customerEmail, "nick.dahl@example.com");
  assert.equal(t.createdTime, "2026-12-07T12:19:10.000Z");
  assert.equal(t.customerResponseTime, "2026-12-07T12:19:10.000Z");
  assert.equal(t.closedTime, null);
  assert.match(t.webUrl, /id=55&model=helpdesk\.ticket/);
});

test("a ticket with nothing filled in still lists", () => {
  const t = toCareTicket({ id: 50, ticket_ref: false, name: "", partner_name: false, partner_email: false, create_date: "2026-12-07 09:09:36" }, undefined);
  assert.deepEqual([t.number, t.subject, t.customerName, t.customerEmail, t.status], ["50", "(no subject)", "Customer", "", "Open"]);
});

test("a closed ticket takes its closing time from Odoo, an open one has none", () => {
  const record = { id: 7, name: "x", create_date: "2026-12-01 10:00:00", write_date: "2026-12-02 10:00:00", close_date: "2026-12-02 09:00:00" };
  assert.equal(toCareTicket(record, solved).closedTime, "2026-12-02T09:00:00.000Z");
  assert.equal(toCareTicket({ ...record, close_date: false }, solved).closedTime, "2026-12-02T10:00:00.000Z");
  assert.equal(toCareTicket(record, open).closedTime, null);
});

test("what Care already knows about the ticket is kept", () => {
  const record = { id: 7, name: "x", create_date: "2026-12-01 10:00:00", write_date: "2026-12-02 10:00:00" };
  const t = toCareTicket(record, open, { status: "Escalated", customerResponseTime: "2026-12-03T00:00:00.000Z", modifiedTime: "2026-12-03T01:00:00.000Z" });
  assert.deepEqual([t.status, t.customerResponseTime, t.modifiedTime], ["Escalated", "2026-12-03T00:00:00.000Z", "2026-12-03T01:00:00.000Z"]);
});

const ctx = {
  note: 2,
  staff: new Set([17]),
  files: new Map([[900, { id: "900", name: "photo.jpg", size: 1234 }]]),
  addresses: new Map([[21588, "nick@example.com"]]),
};
const base = { id: 924163, date: "2026-12-07 12:19:04", subtype_id: [1, "Discussions"], author_id: false, email_from: '"Nick Dahl" <nick@example.com>', attachment_ids: [], partner_ids: [], is_internal: false };

test("an email that came in is the customer's message", () => {
  const { message, note } = toCareMessage({ ...base, message_type: "email", body: "<div>Hi team,<br>does it fit?</div>", attachment_ids: [900, 901] }, ctx);
  assert.equal(note, undefined);
  assert.equal(message.id, "924163");
  assert.equal(message.direction, "in");
  assert.equal(message.author, "Nick Dahl");
  assert.equal(message.from, '"Nick Dahl" <nick@example.com>');
  assert.equal(message.createdTime, "2026-12-07T12:19:04.000Z");
  assert.equal(message.text, "Hi team,\ndoes it fit?");
  assert.match(message.html, /does it fit\?/);
  // a file that is not this ticket's (901 was not found on it) is not listed
  assert.deepEqual(message.attachments, [{ id: "900", name: "photo.jpg", size: 1234 }]);
});

test("what the team sends went out, and says who it went to", () => {
  const sent = { ...base, message_type: "comment", author_id: [17, "Jose Rodriguez"], email_from: '"Jose Rodriguez" <jose@example.com>', partner_ids: [21588], body: "<p>Yes, it fits.</p>" };
  const { message } = toCareMessage(sent, ctx);
  assert.deepEqual([message.direction, message.author, message.to], ["out", "Jose Rodriguez", "nick@example.com"]);
  // an agent answering from their own mailbox is still the team
  assert.equal(toCareMessage({ ...sent, message_type: "email" }, ctx).message.direction, "out");
  assert.equal(toCareMessage({ ...sent, message_type: "email_outgoing" }, ctx).message.direction, "out");
});

test("a reply Care sent says who it went to and who was copied, as the mail that left says", () => {
  const sent = { ...base, id: 945356, message_type: "email_outgoing", author_id: [17, "Jose Rodriguez"], email_from: '"Customer Service" <customer-care@stylishkb.odoo.com>', partner_ids: [], body: "<p>Full refund.</p>" };
  const withMail = { ...ctx, sent: new Map([[945356, { to: "spencer@chervin.example", cc: "boss@chervin.example, ops@example.com" }]]) };
  const { message } = toCareMessage(sent, withMail);
  assert.deepEqual([message.direction, message.to, message.cc], ["out", "spencer@chervin.example", "boss@chervin.example, ops@example.com"]);
  // no mail kept for it: the contacts Odoo wrote to, and no Cc
  assert.deepEqual([toCareMessage({ ...sent, partner_ids: [21588] }, ctx).message.to, toCareMessage(sent, ctx).message.cc], ["nick@example.com", ""]);
});

test("an email that came in says who it was written to and who was copied, as far as Odoo knows", () => {
  const known = {
    ...ctx,
    addresses: new Map([[3, '"Customer Service" <care@stylishkb.com>'], [7, '"Bo Lee" <bo@example.com>'], [8, "nick@example.com"], [9, "dee@example.com"]]),
    ticketCc: '"Bo Lee" <bo@example.com>, "Al Fox" <al@example.com>',
    opening: 924163,
    teamAddress: '"Customer Service" <customer-care@stylishkb.odoo.com>',
  };
  // the email that opened the ticket: its Cc is the ticket's, whole — Al too, whom Odoo does not know
  const first = toCareMessage({ ...base, message_type: "email", body: "<p>Hi</p>", partner_ids: [3, 7, 8] }, known).message;
  assert.deepEqual([first.to, first.cc], ['"Customer Service" <care@stylishkb.com>', '"Bo Lee" <bo@example.com>, "Al Fox" <al@example.com>']);
  // a later one: only who Odoo knows among its recipients, each where they were
  const later = toCareMessage({ ...base, id: 930000, message_type: "email", body: "<p>Again</p>", partner_ids: [3, 9, 7, 3] }, known).message;
  assert.deepEqual([later.to, later.cc], ['"Customer Service" <care@stylishkb.com>, dee@example.com', '"Bo Lee" <bo@example.com>']);
  // a later one with nobody it knows answered the team: it was written to the team's own address
  const answer = toCareMessage({ ...base, id: 930001, message_type: "email", body: "<p>x</p>" }, known).message;
  assert.deepEqual([answer.to, answer.cc], ['"Customer Service" <customer-care@stylishkb.odoo.com>', ""]);
  // the one that opened the ticket with nobody it knows: nothing is made up
  const opened = toCareMessage({ ...base, message_type: "email", body: "<p>x</p>" }, { ...known, ticketCc: "" }).message;
  assert.deepEqual([opened.to, opened.cc], ["", ""]);
});

test("a note is a note, however it was written", () => {
  for (const m of [
    { ...base, message_type: "comment", subtype_id: [2, "Note"], author_id: [17, "Jose Rodriguez"], body: "<p>Approved a <b>full refund</b>.</p>" },
    { ...base, message_type: "comment", is_internal: true, author_id: [17, "Jose Rodriguez"], body: "<p>Approved a <b>full refund</b>.</p>" },
  ]) {
    const { note, message } = toCareMessage(m, ctx);
    assert.equal(message, undefined);
    assert.deepEqual([note.content, note.isPublic, note.author], ["Approved a full refund .", false, "Jose Rodriguez"]);
  }
});

test("scripts are dropped from a body, and Odoo's signed inline images get its address", () => {
  const body = '<p>See<script>alert(1)</script></p><img src="/web/image/35/x.png?access_token=abc"><img src="/web/image/36/y.png">';
  const { message } = toCareMessage({ ...base, message_type: "email", body }, ctx);
  assert.ok(!/script/i.test(message.html));
  assert.ok(message.html.includes('<img src="https://odoo.example.com/web/image/35/x.png?access_token=abc">'), message.html);
  assert.ok(!/image\/36/.test(message.html), "an image nobody outside Odoo can open is not shown");
});
