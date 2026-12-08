// server/passed-on.test.js — run with `npm test`.
// An email that came in through Odoo for a ticket kept in Zoho is stored there
// as a note (passed-on.js). These check that Care reads it back as what it is:
// a message of the conversation, and not one of the team's notes.

import test from "node:test";
import assert from "node:assert/strict";
import { passedOnNote, passedOnEmail, ownNotes, withPassedOn, noteIdOf, REPLY, LATER } from "./passed-on.js";

const note = (id, content, over = {}) => ({ id, content, contentType: "plainText", isPublic: false, author: "Stylish International", createdTime: "2026-12-07T22:04:09.000Z", attachments: [], ...over });

test("the note is written so that Zoho keeps the sender's address, and reads back as the email it holds", () => {
  const content = passedOnNote({ heading: REPLY, odooId: 80, name: "Jane Doe", email: "jane@example.com", text: "Still leaking\nplease help" });
  assert.equal(content, "Customer reply by email (Odoo ticket #80) — Jane Doe (jane@example.com):\n\nStill leaking\nplease help");
  const m = passedOnEmail(note("900", content, { attachments: [{ id: "A1", name: "leak.jpg", size: 10 }] }));
  assert.deepEqual(m, {
    id: "note-900",
    direction: "in",
    from: "Jane Doe <jane@example.com>",
    to: "",
    cc: "",
    author: "Jane Doe",
    createdTime: "2026-12-07T22:04:09.000Z",
    text: "Still leaking\nplease help",
    html: "<div>Still leaking<br>please help</div>",
    attachments: [{ id: "A1", name: "leak.jpg", size: 10 }],
    odooTicket: 80,
  });
  assert.equal(noteIdOf(m.id), "900");
  assert.equal(noteIdOf("675000000042478080"), null, "a thread's id is not a note's");
});

test("who it is from: a name and an address, either alone, or nobody known", () => {
  const from = (who) => {
    const m = passedOnEmail(note("1", passedOnNote({ heading: LATER, odooId: 15, ...who, text: "x" })));
    return [m.from, m.author];
  };
  assert.deepEqual(from({ name: "Jane Doe", email: "Jane@Example.com" }), ["Jane Doe <jane@example.com>", "Jane Doe"]);
  assert.deepEqual(from({ name: "", email: "jane@example.com" }), ["jane@example.com", "jane@example.com"]);
  assert.deepEqual(from({ name: "Jane Doe", email: "" }), ["Jane Doe", "Jane Doe"]);
  assert.deepEqual(from({ name: "", email: "" }), ["", ""]);
  assert.deepEqual(from({ name: "Jane (Purchasing)", email: "jane@example.com" }), ["Jane (Purchasing) <jane@example.com>", "Jane (Purchasing)"]);
});

test("the first notes, whose address Zoho dropped, are read too, and the email they quote is folded away", () => {
  // as Zoho gives back a note written "Kay Lee <kay@example.com>:" — the <…> gone, entities left in the text
  const content = [
    "Customer reply by email (Odoo ticket #80) — Kay Lee :",
    "",
    "Hi,",
    " I have tried ordering the grid online but cannot get the order to complete. Can I place the order with you?",
    "",
    "Kay",
    "",
    "On Dec 7, 2026, at 12:24 PM, Customer Service &lt;care@stylishkb.com&gt; wrote:",
    "",
    " Hi Kay,",
    " You can grab this last one using the link below: https://www.example.com/grid?currency=USD",
  ].join("\n");
  const m = passedOnEmail(note("901", content));
  assert.deepEqual([m.from, m.author, m.odooTicket], ["Kay Lee", "Kay Lee", 80]);
  // what the AI reads: what she wrote, not the email she was answering
  assert.equal(m.text, "Hi,\n I have tried ordering the grid online but cannot get the order to complete. Can I place the order with you?\n\nKay");
  // what the agent sees: the same, with the quoted email under "Show quoted text"
  assert.ok(m.html.startsWith("<div>Hi,<br> I have tried ordering the grid online"));
  assert.match(m.html, /<\/div><blockquote>On Dec 7, 2026, at 12:24 PM, Customer Service &lt;care@stylishkb\.com&gt; wrote:<br>/);
  assert.match(m.html, /<a href="https:\/\/www\.example\.com\/grid\?currency=USD">https:\/\/www\.example\.com\/grid\?currency=USD<\/a><\/blockquote>$/);

  // an email that is nothing but a quote is shown whole rather than empty
  const only = passedOnEmail(note("902", "Customer reply by email (Odoo ticket #81) — Kay Lee :\n\nOn Dec 7, 2026, at 12:24 PM, Customer Service wrote:\n\nHi Kay"));
  assert.equal(only.text, "On Dec 7, 2026, at 12:24 PM, Customer Service wrote:\n\nHi Kay");
  assert.ok(!only.html.includes("<blockquote>"));
});

test("what a customer wrote can never become a tag", () => {
  const m = passedOnEmail(note("903", passedOnNote({ heading: REPLY, odooId: 82, name: "Eve", email: "eve@example.com", text: 'see &lt;script&gt;alert(1)&lt;/script&gt; & "this" <b>now</b>' })));
  assert.equal(m.text, 'see <script>alert(1)</script> & "this" <b>now</b>');
  assert.equal(m.html, "<div>see &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;this&quot; &lt;b&gt;now&lt;/b&gt;</div>");
});

test("the team's own notes stay notes", () => {
  const notes = [
    note("1", "Approved a full refund."),
    note("2", "Website chat — Jane: is it in stock?"),
    note("3", passedOnNote({ heading: REPLY, odooId: 80, name: "Jane Doe", email: "jane@example.com", text: "Thanks" })),
    note("4", "FYI the customer said:\nCustomer reply by email (Odoo ticket #80) — Jane Doe (jane@example.com):"), // not on the first line
    note("5", "Customer reply by email — I called her back."), // an agent's own words
    note("6", passedOnNote({ heading: LATER, odooId: 80, name: "Jane Doe", email: "jane@example.com", text: "One more thing" })),
  ];
  assert.deepEqual(ownNotes(notes).map((n) => n.id), ["1", "2", "4", "5"]);
  assert.equal(passedOnEmail(notes[0]), null);
  assert.equal(passedOnEmail({}), null);
  assert.deepEqual(ownNotes(undefined), []);
});

test("in the conversation each email is in its place by time, and a nameless address is taken from what the same person wrote before", () => {
  const messages = [
    { id: "T1", direction: "in", from: '"Kay Lee" <kay@example.com>', author: "Kay Lee", createdTime: "2026-12-06T20:41:45.000Z", text: "Price?" },
    { id: "T2", direction: "out", from: "care@stylishkb.com", author: "Agent", createdTime: "2026-12-07T16:24:09.000Z", text: "It is $80." },
    { id: "T3", direction: "out", from: "care@stylishkb.com", author: "Agent", createdTime: "2026-12-08T15:00:00.000Z", text: "Order placed." },
  ];
  const notes = [
    note("N2", "Customer reply by email (Odoo ticket #92) — Kay Lee :\n\nPlease place it.", { createdTime: "2026-12-08T14:30:44.000Z" }),
    note("N0", "Called her: no answer.", { createdTime: "2026-12-07T18:00:00.000Z" }),
    note("N1", "Customer reply by email (Odoo ticket #80) — Kay Lee :\n\nCan I order with you?", { createdTime: "2026-12-07T22:04:09.000Z" }),
    note("N3", passedOnNote({ heading: LATER, odooId: 92, name: "Lowes", email: "noreply@lowes.example", text: "Automatic reply" }), { createdTime: "2026-12-08T14:31:00.000Z" }),
  ];
  const all = withPassedOn(messages, notes);
  assert.deepEqual(all.map((m) => [m.id, m.direction]), [["T1", "in"], ["T2", "out"], ["note-N1", "in"], ["note-N2", "in"], ["note-N3", "in"], ["T3", "out"]]);
  assert.equal(all[2].from, '"Kay Lee" <kay@example.com>');
  assert.equal(all[4].from, "Lowes <noreply@lowes.example>", "one that has its own address keeps it");
  // nothing to add: the conversation is given back as it came
  assert.equal(withPassedOn(messages, [notes[1]]), messages);
  // somebody who never wrote before keeps just the name
  assert.equal(withPassedOn([], [notes[0]])[0].from, "Kay Lee");
});
