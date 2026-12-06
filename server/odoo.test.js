// server/odoo.test.js — run with `npm test`.
// What Odoo's JSON turns into before a ticket is opened (parseOdooTicket):
// who the customer is, read from the two partner fields.

import test from "node:test";
import assert from "node:assert/strict";
import { parseOdooTicket } from "./odoo.js";

const who = (partner) => {
  const { name, email } = parseOdooTicket({ _id: 15, _model: "helpdesk.ticket", name: "Order question", ...partner });
  return { name, email };
};

test("both partner fields as an email header, the way Odoo sends them", () => {
  const header = '"Wayfair Operations" <WayfairOps1@wayfair.com>';
  assert.deepEqual(who({ partner_name: header, partner_email: header }), {
    name: "Wayfair Operations",
    email: "wayfairops1@wayfair.com",
  });
});

test("the name comes from partner_email when partner_name is empty", () => {
  for (const partner_name of [false, "", "   ", undefined]) {
    assert.deepEqual(who({ partner_name, partner_email: '"Jane Doe" <Jane.Doe@Example.com>' }), {
      name: "Jane Doe",
      email: "jane.doe@example.com",
    });
  }
});

test("a header with no name falls back to what the address has before its @", () => {
  assert.deepEqual(who({ partner_name: "<WayfairOps1@wayfair.com>", partner_email: "<WayfairOps1@wayfair.com>" }), {
    name: "WayfairOps1",
    email: "wayfairops1@wayfair.com",
  });
  assert.deepEqual(who({ partner_name: '"" <jane@example.com>', partner_email: false }), {
    name: "jane",
    email: "jane@example.com",
  });
});

test("quotes and spaces around the name are dropped, the name itself is kept", () => {
  assert.equal(who({ partner_name: '  "Doe, Jane"   <jane@example.com> ' }).name, "Doe, Jane");
  assert.equal(who({ partner_name: "Wayfair Operations <ops@wayfair.com>" }).name, "Wayfair Operations");
  assert.equal(who({ partner_name: "'Jane Doe' <jane@example.com>" }).name, "Jane Doe");
  assert.equal(who({ partner_name: "\"Sean O'Brien\" <sean@example.com>" }).name, "Sean O'Brien");
});

test("plain values, with no <…>, are used as they are", () => {
  assert.deepEqual(who({ partner_name: "Jane Doe", partner_email: "  Jane@Example.com " }), {
    name: "Jane Doe",
    email: "jane@example.com",
  });
  // Odoo puts the address in partner_name when it knows no name
  assert.deepEqual(who({ partner_name: "jane@example.com", partner_email: "jane@example.com" }), {
    name: "jane",
    email: "jane@example.com",
  });
});

test("several recipients: the first one is the customer", () => {
  assert.deepEqual(who({ partner_email: '"Ann Lee" <ann@example.com>, "Bob Ray" <bob@example.com>' }), {
    name: "Ann Lee",
    email: "ann@example.com",
  });
});

test("an email field that holds no address gives no email, and no failure", () => {
  assert.deepEqual(who({ partner_name: "Jane Doe", partner_email: "not an address" }), { name: "Jane Doe", email: "" });
  assert.deepEqual(who({ partner_name: false, partner_email: false }), { name: "", email: "" });
});
