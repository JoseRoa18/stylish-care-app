// server/odoo-sync.test.js — run with `npm test`.
// Keeping Care's list in step with the tickets that live in Odoo (odoo-sync.js):
// a customer's answer, a ticket the webhook never delivered, and what was done
// in Odoo itself. An in-memory database and a stand-in for Odoo: nothing real
// is asked or changed.

import test from "node:test";
import assert from "node:assert/strict";
import { followAnswers, adoptMissed, reconcileOdoo } from "./odoo-sync.js";

// Just enough of the Supabase client for what odoo-sync.js asks of it.
function fakeDb(seed = {}) {
  const tables = { app_state: [], tickets: [], odoo_inbound: [], ...seed };
  const pk = { app_state: "key", tickets: "id", odoo_inbound: "odoo_ticket_id" };
  return {
    tables,
    from(name) {
      const q = { op: "select", tests: [], patch: null, row: null, single: false, range: null };
      const hit = () => tables[name].filter((r) => q.tests.every((t) => t(r)));
      const run = async () => {
        if (q.op === "upsert") {
          const old = tables[name].find((r) => r[pk[name]] === q.row[pk[name]]);
          if (old) Object.assign(old, q.row); else tables[name].push({ ...q.row });
          return { data: null, error: null };
        }
        if (q.op === "update") { hit().forEach((r) => Object.assign(r, q.patch)); return { data: null, error: null }; }
        const rows = hit().map((r) => ({ ...r }));
        const out = q.range ? rows.slice(q.range[0], q.range[1] + 1) : rows;
        return { data: q.single ? out[0] ?? null : out, error: null };
      };
      const b = {
        select() { return b; },
        upsert(row) { q.op = "upsert"; q.row = row; return b; },
        update(patch) { q.op = "update"; q.patch = patch; return b; },
        eq(c, v) { q.tests.push((r) => r[c] === v); return b; },
        in(c, vs) { q.tests.push((r) => vs.map(String).includes(String(r[c]))); return b; },
        like(c, p) { q.tests.push((r) => String(r[c]).startsWith(p.replace(/%$/, ""))); return b; },
        not(c, _op, p) { q.tests.push((r) => !String(r[c] || "").toLowerCase().includes(p.replace(/%/g, "").toLowerCase())); return b; },
        range(a, z) { q.range = [a, z]; return b; },
        maybeSingle() { q.single = true; return b; },
        then(res, rej) { return run().then(res, rej); },
      };
      return b;
    },
  };
}

const cursor = (db) => db.tables.app_state.find((r) => r.key === "odoo_sync")?.value?.lastMessageId;
const withCursor = (n, tickets) => fakeDb({ app_state: [{ key: "odoo_sync", value: { lastMessageId: n } }], tickets });
const fakeDesk = (fail = null) => ({ statuses: [], async updateTicketStatus(id, status) { if (fail) throw fail; this.statuses.push([id, status]); return { status }; } });
const row = (id, over = {}) => ({ id, status: "Open", modified_time: "2026-12-07T10:00:00+00:00", closed_time: null, customer_response_time: "2026-12-07T09:00:00+00:00", ...over });
const mail = (id, ticketId, time, incoming = true) => ({ id, ticketId, time, incoming });
const silent = async (fn) => { const e = console.error; const said = []; console.error = (m) => said.push(String(m)); try { return [await fn(), said]; } finally { console.error = e; } };

// ── a customer's answer ──────────────────────────────────────
test("the first time, what Odoo already holds is not news: only the starting point is kept", async () => {
  const db = fakeDb({ tickets: [row("odoo:60", { status: "Closed" })] });
  const od = { asked: 0, async lastOdooMessageId() { return 500; }, async odooEmailsAfter() { this.asked++; return []; } };
  assert.deepEqual(await followAnswers({ db, od, desk: fakeDesk() }), { answers: 0 });
  assert.deepEqual([cursor(db), od.asked, db.tables.tickets[0].status], [500, 0, "Closed"]);
});

test("a customer's answer puts a waiting ticket back in front of the team", async () => {
  const db = withCursor(500, [row("odoo:60", { status: "Awaiting Response" }), row("odoo:61", { status: "Awaiting Response" }), row("Z1", { status: "Awaiting Response" })]);
  const desk = fakeDesk();
  const od = {
    from: null,
    async odooEmailsAfter(after) {
      this.from = after;
      return [
        mail(501, "odoo:60", "2026-12-07T11:00:00.000Z"),
        mail(502, "odoo:61", "2026-12-07T11:01:00.000Z", false), // one of the team writing from their own mailbox
        mail(503, "odoo:62", "2026-12-07T11:02:00.000Z"), // a ticket Care does not list
        mail(504, "odoo:60", "2026-12-07T11:03:00.000Z"),
      ];
    },
  };
  assert.deepEqual(await followAnswers({ db, od, desk }), { answers: 1 });
  assert.equal(od.from, 500);
  const [a, b] = db.tables.tickets;
  assert.deepEqual([a.status, a.customer_response_time, a.modified_time], ["Open", "2026-12-07T11:03:00.000Z", "2026-12-07T11:03:00.000Z"]);
  assert.deepEqual(desk.statuses, [["odoo:60", "Open"]], "and Odoo is told, so its stage agrees");
  assert.deepEqual([b.status, b.customer_response_time], ["Awaiting Response", "2026-12-07T09:00:00+00:00"]);
  assert.equal(cursor(db), 504, "the next look starts after the last email seen, whoever sent it");
});

test("an answer reopens a closed ticket, and leaves one that is being worked on as it is", async () => {
  const db = withCursor(500, [row("odoo:60", { status: "Closed Wayfair", closed_time: "2026-12-07T10:00:00+00:00" }), row("odoo:61", { status: "Escalated" })]);
  const desk = fakeDesk();
  const od = { async odooEmailsAfter() { return [mail(501, "odoo:60", "2026-12-07T12:00:00.000Z"), mail(502, "odoo:61", "2026-12-07T12:00:00.000Z")]; } };
  assert.deepEqual(await followAnswers({ db, od, desk }), { answers: 2 });
  assert.deepEqual([db.tables.tickets[0].status, db.tables.tickets[0].closed_time], ["Open", null]);
  assert.deepEqual([db.tables.tickets[1].status, db.tables.tickets[1].customer_response_time], ["Escalated", "2026-12-07T12:00:00.000Z"]);
  assert.deepEqual(desk.statuses, [["odoo:60", "Open"]]);
});

test("an answer that came in before the last thing done to the ticket in Care does not reopen it", async () => {
  const db = withCursor(500, [row("odoo:60", { status: "Closed", modified_time: "2026-12-07T10:00:00+00:00" })]);
  const desk = fakeDesk();
  const od = { async odooEmailsAfter() { return [mail(501, "odoo:60", "2026-12-07T09:58:00.000Z")]; } };
  await followAnswers({ db, od, desk });
  const t = db.tables.tickets[0];
  assert.deepEqual([t.status, t.modified_time, t.customer_response_time, desk.statuses.length], ["Closed", "2026-12-07T10:00:00+00:00", "2026-12-07T09:58:00.000Z", 0]);
});

test("a ticket that could not be reopened in Odoo is tried again: the starting point does not move", async () => {
  const od = { async odooEmailsAfter() { return [mail(501, "odoo:60", "2026-12-07T12:00:00.000Z")]; } };
  const db = withCursor(500, [row("odoo:60", { status: "Closed" })]);
  await assert.rejects(followAnswers({ db, od, desk: fakeDesk(new Error("Odoo did not answer (timed out)")) }), /did not answer/);
  assert.deepEqual([cursor(db), db.tables.tickets[0].status], [500, "Closed"]);
  // one that is gone from Odoo does not hold the others up
  const gone = withCursor(500, [row("odoo:60", { status: "Closed" })]);
  await followAnswers({ db: gone, od, desk: fakeDesk(Object.assign(new Error("That ticket is not in Odoo any more"), { status: 404 })) });
  assert.deepEqual([cursor(gone), gone.tables.tickets[0].status], [501, "Closed"]);
});

// ── a ticket the webhook never delivered ─────────────────────
test("a recent ticket Care was never told about is taken in; one being handled, or just made, is left alone", async () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const ago = (min) => new Date(now - min * 60_000).toISOString();
  const od = { since: null, async odooTicketsSince(since) { this.since = since; return [70, 71, 72, 73, 74].map((odooId) => ({ odooId, createdTime: ago(odooId === 72 ? 1 : 10) })); } };
  const db = fakeDb({ odoo_inbound: [
    { odoo_ticket_id: 70, care_ticket_id: "odoo:70", received_at: ago(10) }, // done
    { odoo_ticket_id: 73, care_ticket_id: null, received_at: ago(1) }, // a call has it right now
    { odoo_ticket_id: 74, care_ticket_id: null, received_at: ago(10) }, // a call that died
  ] });
  const received = [];
  const receive = async (payload) => { received.push(payload); if (payload._id === 74) throw new Error("Zoho Desk error: boom"); return { action: "created" }; };
  const [out, said] = await silent(() => adoptMissed({ db, od, receive, now }));
  assert.deepEqual(received, [{ _id: 71, _model: "helpdesk.ticket" }, { _id: 74, _model: "helpdesk.ticket" }]);
  assert.deepEqual(out, { adopted: 1 });
  assert.equal(od.since, "2026-12-04T12:00:00.000Z", "three days back");
  assert.match(said.join(" "), /ticket 74: Care was never told about it and could not take it in/);
});

test("with nothing recent in Odoo, the ledger is not even read", async () => {
  const db = { from() { throw new Error("not expected"); } };
  assert.deepEqual(await adoptMissed({ db, od: { async odooTicketsSince() { return []; } }, receive: async () => ({}) }), { adopted: 0 });
});

// ── what was done in Odoo itself ─────────────────────────────
const inCare = () => fakeDb({ tickets: [row("odoo:60"), row("odoo:61", { status: "Escalated" }), row("odoo:62"), row("odoo:63", { status: "Closed" }), row("bb:9"), row("Z1")] });

test("a ticket closed in Odoo is closed here, one archived there leaves the list, the rest are not written", async () => {
  const db = inCare();
  const asked = [];
  const od = {
    async fetchOdooTickets(ids, known) {
      asked.push([ids, known.get("odoo:61")]);
      return new Map([["odoo:60", { id: "odoo:60", status: "Open" }], ["odoo:61", { id: "odoo:61", status: "Closed" }]]); // 62 is gone
    },
  };
  const upserted = [], removed = [];
  const out = await reconcileOdoo({ db, od, upsert: async (ts) => upserted.push(...ts), remove: async (id) => removed.push(id) });
  assert.deepEqual(out, { active: 3, removed: 1, changed: 1 });
  // only Care's open tickets that live in Odoo are asked about, with what Care knows of them
  assert.deepEqual(asked[0][0], ["odoo:60", "odoo:61", "odoo:62"]);
  assert.equal(asked[0][1].status, "Escalated");
  assert.deepEqual(removed, ["odoo:62"]);
  assert.deepEqual(upserted, [{ id: "odoo:61", status: "Closed" }]);
});

test("Odoo showing none of Care's tickets is not believed: nothing is removed", async () => {
  const removed = [];
  await assert.rejects(reconcileOdoo({ db: inCare(), od: { async fetchOdooTickets() { return new Map(); } }, upsert: async () => {}, remove: async (id) => removed.push(id) }), /nothing was removed/);
  assert.deepEqual(removed, []);
  // with no ticket of Odoo's in the list, Odoo is not asked at all
  const od = { async fetchOdooTickets() { throw new Error("not expected"); } };
  assert.deepEqual(await reconcileOdoo({ db: fakeDb({ tickets: [row("Z1"), row("bb:9")] }), od }), { active: 0, removed: 0, changed: 0 });
});
