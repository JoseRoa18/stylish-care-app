// server/spam.test.js — run with `npm test`.
// Telling junk from mail an agent must see (judgeSpam). The model is a
// stand-in here; what is tested is everything around it, which all leans one
// way: when anything is unclear, the email is NOT junk.

import test from "node:test";
import assert from "node:assert/strict";
import { judgeSpam, trustedSender, SPAM_STATUS } from "./spam.js";

const pitch = {
  subject: "Freight rates update from China Base Ports to Canada",
  name: "Lily",
  email: "lily@fastfreight.example",
  text: "Dear Sir, we are a freight forwarder offering competitive ocean freight rates from China to Canada. Please send us your shipping needs.",
};
const model = (answer) => {
  const m = async (q) => { m.asked.push(q); if (answer instanceof Error) throw answer; return answer; };
  m.asked = [];
  return m;
};

test("junk is closed, so it leaves the open list, and has a status of its own", () => {
  assert.match(SPAM_STATUS, /closed/i);
  assert.match(SPAM_STATUS, /spam/i);
});

test("what the model calls junk is junk, and it is shown who wrote, about what, and what they said", async () => {
  const ask = model({ junk: true, reason: "a cold sales pitch for freight" });
  assert.deepEqual(await judgeSpam(pitch, { ask }), { spam: true, reason: "a cold sales pitch for freight" });
  assert.deepEqual(ask.asked[0], { subject: pitch.subject, from: "Lily <lily@fastfreight.example>", text: pitch.text });
  assert.deepEqual(await judgeSpam(pitch, { ask: model({ junk: false, reason: "a customer" }) }), { spam: false, reason: "a customer" });
});

test("only a plain yes files an email as junk", async () => {
  for (const said of [{ junk: "true" }, { junk: 1 }, { spam: true }, {}, null, "junk", []]) {
    assert.equal((await judgeSpam(pitch, { ask: model(said) })).spam, false, JSON.stringify(said));
  }
});

test("when the model cannot be asked, the email is not junk", async () => {
  const down = await judgeSpam(pitch, { ask: model(new Error("Gemini spam check error (503): overloaded")) });
  assert.deepEqual(down, { spam: false, reason: "not checked: Gemini spam check error (503): overloaded" });
  assert.deepEqual(await judgeSpam(pitch, { ask: null }), { spam: false, reason: "no model to ask" });
});

test("a sender we work with is never asked about, whatever the email looks like", async () => {
  const ask = model({ junk: true, reason: "x" });
  for (const email of ["WayfairOps1@wayfair.com", "noreply@email.walmart.ca", "reports@bazaarvoice.com", "someone@stylishkb.com","alerts@mail.lowes.com"]) {
    assert.deepEqual(await judgeSpam({ ...pitch, email }, { ask }), { spam: false, reason: "a sender we work with" }, email);
  }
  assert.equal(ask.asked.length, 0);
  // a name that only looks like one of them is not one of them
  for (const email of ["sales@notwayfair.com", "x@wayfair.com.evil.example", "walmart.ca@gmail.com", "", null]) assert.equal(trustedSender(email), false, String(email));
});

test("a message too short to judge is not judged: that is how customers follow up", async () => {
  const ask = model({ junk: true, reason: "x" });
  for (const text of ["-- Do you get my mail", "Any update on my order?", "   ", "", null]) {
    assert.deepEqual(await judgeSpam({ ...pitch, text }, { ask }), { spam: false, reason: "too short to judge" }, String(text));
  }
  assert.equal(ask.asked.length, 0);
});

test("a long email is shown to the model by its beginning only", async () => {
  const ask = model({ junk: false, reason: "" });
  await judgeSpam({ ...pitch, subject: "s".repeat(500), text: `${"word ".repeat(2000)}` }, { ask });
  assert.deepEqual([ask.asked[0].subject.length, ask.asked[0].text.length], [200, 1500]);
});
