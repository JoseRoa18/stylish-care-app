// server/passed-on.test.js — run with `npm test`.
// An email that came in through Odoo for a ticket kept in Zoho is stored there
// as a note (passed-on.js). These check that Care reads it back as what it is:
// a message of the conversation, and not one of the team's notes.

import test from "node:test";
import assert from "node:assert/strict";
import { passedOnNote, passedOnEmail, ownNotes, withPassedOn, withCorrespondents, tidy, noteIdOf, REPLY, LATER } from "./passed-on.js";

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
  assert.equal(m.text, "Hi,\nI have tried ordering the grid online but cannot get the order to complete. Can I place the order with you?\n\nKay");
  // what the agent sees: the same, with the quoted email under "Show quoted text"
  assert.ok(m.html.startsWith("<div>Hi,<br>I have tried ordering the grid online"));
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

test("an email's text loses the line breaks of its markup, and keeps the ones that were written", () => {
  // as an email written in Outlook comes out of its HTML: a break after every tag, on top of the file's own
  const raw = "Hi Eddy, \n\r\n \n\r\n\n\r\n Thank you for your response. \n\r\n \n\r\n\n\r\n Thanks, \n\r\n \n\r\n\n\r\n Tanner \n\r\n \u00a0\r\n \ufeff\r\n From: Customer Service\n\r\n Sent: December 7";
  assert.equal(tidy(raw), "Hi Eddy,\n\nThank you for your response.\n\nThanks,\n\nTanner\n\nFrom: Customer Service\n\nSent: December 7");
  assert.equal(tidy("One\nTwo\n\nThree"), "One\nTwo\n\nThree", "what was already as written is left alone");
  assert.deepEqual([tidy(""), tidy(undefined), tidy(" \n \ufeff\n ")], ["", "", ""]);
  // the first notes were stored with those breaks, as Zoho gives them back: read, they are as written
  const m = passedOnEmail(note("904", "Customer reply by email (Odoo ticket #91) — Tanner Poulin :\n\nHi Eddy, \n\n \n\n\n\n Thank you for your response. \n\n \n\n\n\n Thanks, \n\n \n\n\n\n Tanner"));
  assert.equal(m.text, "Hi Eddy,\n\nThank you for your response.\n\nThanks,\n\nTanner");
  assert.equal(m.html, "<div>Hi Eddy,<br><br>Thank you for your response.<br><br>Thanks,<br><br>Tanner</div>");
});

test("who sent an email that came through Odoo, who it was addressed to and who was copied, are taken from what Odoo still holds of it", () => {
  const at = (iso) => ({ createdTime: iso });
  const messages = [
    { id: "T1", direction: "in", from: '"Ari Jay" <ari@example.com>', to: "care@example.com", cc: "", author: "Ari Jay" },
    { id: "T2", direction: "out", from: "care@example.com", to: "tanner@builder.example", cc: "allie@example.com", author: "Agent" },
    // the address Zoho dropped from the first notes
    passedOnEmail(note("N1", "Customer reply by email (Odoo ticket #91) — Tanner Poulin :\n\nPlease proceed.", at("2026-12-08T14:12:11.000Z"))),
    passedOnEmail(note("N2", passedOnNote({ heading: LATER, odooId: 91, name: "Allie Z", email: "allie@example.com", text: "Thanks all" }), at("2026-12-08T16:00:00.000Z"))),
    // Tanner again, later on: his second email, not his first
    passedOnEmail(note("N5", passedOnNote({ heading: LATER, odooId: 91, name: "Tanner Poulin", email: "tanner@builder.example", text: "Any news?" }), at("2026-12-09T10:00:30.000Z"))),
    passedOnEmail(note("N3", passedOnNote({ heading: REPLY, odooId: 95, name: "Gordon R", email: "", text: "Noted" }), at("2026-12-09T11:00:00.000Z"))), // Odoo no longer has ticket 95
    passedOnEmail(note("N4", "Customer reply by email (Odoo ticket #96) — Sam Poe :\n\nOk", at("2026-12-09T12:00:00.000Z"))), // somebody else wrote to ticket 96
  ];
  const CARE = '"Customer Service" <care@example.com>';
  const known = new Map([
    [91, { cc: '"Allie Z" <allie@example.com>, "Gordon R" <gordon@builder.example>', emails: [
      { name: "Tanner Poulin", email: "tanner@builder.example", time: "2026-12-08T14:11:57.000Z", to: [CARE] },
      { name: "Allie Z", email: "allie@example.com", time: "2026-12-08T15:59:00.000Z", to: [] }, // to nobody Odoo knows
      { name: "tanner poulin", email: "tanner@builder.example", time: "2026-12-09T10:00:00.000Z", to: [CARE, "boss@builder.example"] },
    ] }],
    [96, { cc: "", emails: [{ name: "Jo Poe", email: "jo@example.com", time: "2026-12-09T11:59:00.000Z", to: [CARE] }] }],
  ]);
  const out = withCorrespondents(messages, known);
  assert.deepEqual(out.map((m) => [m.id, m.from, m.to, m.cc]), [
    ["T1", '"Ari Jay" <ari@example.com>', "care@example.com", ""],
    ["T2", "care@example.com", "tanner@builder.example", "allie@example.com"],
    ["note-N1", "Tanner Poulin <tanner@builder.example>", CARE, '"Allie Z" <allie@example.com>, "Gordon R" <gordon@builder.example>'],
    ["note-N2", "Allie Z <allie@example.com>", "", '"Allie Z" <allie@example.com>, "Gordon R" <gordon@builder.example>'],
    ["note-N5", "Tanner Poulin <tanner@builder.example>", `${CARE}, boss@builder.example`, '"Allie Z" <allie@example.com>, "Gordon R" <gordon@builder.example>'],
    ["note-N3", "Gordon R", "", ""],
    ["note-N4", "Sam Poe", "", ""],
  ]);
  assert.equal(out[0], messages[0], "a message Zoho has is not touched");
  assert.equal(messages[2].from, "Tanner Poulin", "and nothing is changed in place");
  // a note written before any email of that sender came in (clocks a little apart): the first is taken
  const early = withCorrespondents([passedOnEmail(note("N6", "Customer reply by email (Odoo ticket #91) — Tanner Poulin :\n\nx", at("2026-12-08T14:00:00.000Z")))], known);
  assert.equal(early[0].to, CARE);
  // Odoo knows nothing, or was not asked: the conversation as it was
  assert.equal(withCorrespondents(messages, new Map()), messages);
  assert.equal(withCorrespondents(messages, undefined), messages);
});
