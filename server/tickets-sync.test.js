// server/tickets-sync.test.js — run with `npm test`.
// Writing tickets into Care's list (upsertTickets): when the customer last
// wrote only ever moves forward. An in-memory database; nothing real.

import test from "node:test";
import assert from "node:assert/strict";
import { upsertTickets } from "./tickets-sync.js";

function fakeDb(rows = [], { failRead = null } = {}) {
  const db = {
    rows,
    reads: 0,
    from() {
      const q = { ids: null, upsert: null, opts: null };
      const b = {
        select() { return b; },
        in(_c, ids) { q.ids = ids; return b; },
        upsert(batch, opts) { q.upsert = batch; q.opts = opts; return b; },
        then(res, rej) {
          if (q.upsert) {
            for (const r of q.upsert) {
              const old = db.rows.find((x) => x.id === r.id);
              if (old && q.opts.ignoreDuplicates) continue;
              if (old) Object.assign(old, r); else db.rows.push({ ...r });
            }
            return Promise.resolve({ data: null, error: null }).then(res, rej);
          }
          db.reads++;
          if (failRead) return Promise.resolve({ data: null, error: { message: failRead } }).then(res, rej);
          return Promise.resolve({ data: db.rows.filter((r) => q.ids.includes(r.id)).map(({ id, customer_response_time }) => ({ id, customer_response_time })), error: null }).then(res, rej);
        },
      };
      return b;
    },
  };
  return db;
}

const ticket = (id, customerResponseTime, over = {}) => ({ id, number: id, subject: "s", status: "Open", channel: "Email", customerName: "c", customerEmail: "c@example.com", createdTime: "2026-11-20T10:00:00Z", modifiedTime: "2026-12-11T15:43:46Z", customerResponseTime, ...over });

test("Zoho's older time does not write over a customer's answer that came in through Odoo", async () => {
  const db = fakeDb([
    { id: "42202", status: "Escalated", customer_response_time: "2026-12-11T15:24:47.000Z" }, // the answer, kept by Care
    { id: "42203", status: "Open", customer_response_time: "2026-12-01T10:00:00.000Z" },
    { id: "bb:9", status: "Open", customer_response_time: "2026-12-10T10:00:00.000Z" },
  ]);
  await upsertTickets([
    ticket("42202", "2026-11-27T21:26:23.000Z", { status: "Escalated" }), // what Zoho says
    ticket("42203", "2026-12-05T08:00:00.000Z"), // Zoho has a newer one: it is taken
    ticket("42204", "2026-12-02T08:00:00.000Z"), // new to the list
    ticket("bb:9", "2026-12-09T10:00:00.000Z"), // a Best Buy thread keeps its own rule
  ], undefined, { db });
  const time = (id) => db.rows.find((r) => r.id === id).customer_response_time;
  assert.deepEqual(["42202", "42203", "42204", "bb:9"].map(time), ["2026-12-11T15:24:47.000Z", "2026-12-05T08:00:00.000Z", "2026-12-02T08:00:00.000Z", "2026-12-09T10:00:00.000Z"]);
  assert.equal(db.rows.find((r) => r.id === "42202").modified_time, "2026-12-11T15:43:46Z", "the rest of the row is Zoho's as always");
  assert.equal(db.reads, 1);
});

test("only adding tickets that are new reads nothing, and a row that cannot be read is not written over", async () => {
  const db = fakeDb([{ id: "42202", customer_response_time: "2026-12-11T15:24:47.000Z" }]);
  await upsertTickets([ticket("42202", "2026-11-27T21:26:23.000Z"), ticket("42205", "2026-12-03T08:00:00.000Z")], undefined, { db, onlyNew: true });
  assert.deepEqual([db.reads, db.rows.length, db.rows[0].customer_response_time], [0, 2, "2026-12-11T15:24:47.000Z"]);
  const broken = fakeDb([{ id: "42202", customer_response_time: "2026-12-11T15:24:47.000Z" }], { failRead: "connection reset" });
  await assert.rejects(upsertTickets([ticket("42202", "2026-11-27T21:26:23.000Z")], undefined, { db: broken }), /connection reset/);
  assert.equal(broken.rows[0].customer_response_time, "2026-12-11T15:24:47.000Z");
});
