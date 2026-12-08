// server/odoo-stages.test.js — run with `npm test`.
// Odoo's stage for a ticket, kept saying what Care says of it (odoo-stages.js):
// told at once when Care changes a ticket kept in Zoho, and put right by
// comparing the two. An in-memory database and stand-ins for Odoo and Zoho:
// nothing real is asked or changed.

import test from "node:test";
import assert from "node:assert/strict";
import { matchStages, tellOdoo } from "./odoo-stages.js";
import { stageFor, stageWhenGone } from "./odoo-desk.js";
import { tellStages } from "./odoo-sync.js";

const STAGES = [
  { id: 1, name: "New", closed: false },
  { id: 2, name: "In Progress", closed: false },
  { id: 3, name: "On Hold", closed: false },
  { id: 4, name: "Solved", closed: true },
  { id: 5, name: "Cancelled", closed: true },
];
const NEW = 1, PROGRESS = 2, HOLD = 3, SOLVED = 4, CANCELLED = 5;

// Just enough of the Supabase client for what odoo-stages.js asks of it.
function fakeDb({ tickets = [], odoo_inbound = [] } = {}) {
  const tables = { tickets, odoo_inbound };
  return {
    asked: [],
    from(name) {
      const tests = [];
      let range = null;
      this.asked.push(name);
      const b = {
        select() { return b; },
        eq(c, v) { tests.push((r) => String(r[c]) === String(v)); return b; },
        in(c, vs) { tests.push((r) => vs.map(String).includes(String(r[c]))); return b; },
        not(c, _op, p) { tests.push((r) => !String(r[c] || "").toLowerCase().includes(p.replace(/%/g, "").toLowerCase())); return b; },
        range(a, z) { range = [a, z]; return b; },
        then(res, rej) {
          const rows = tables[name].filter((r) => tests.every((t) => t(r))).map((r) => ({ ...r }));
          return Promise.resolve({ data: range ? rows.slice(range[0], range[1] + 1) : rows, error: null }).then(res, rej);
        },
      };
      return b;
    },
  };
}

// Odoo: `tickets` are { id, stageId, assigned, archived }. It refuses any write that names a ticket in `refuse`.
function fakeOdoo(tickets, { refuse = [], down = false, slow = 0 } = {}) {
  const stage = (id) => STAGES.find((s) => s.id === id);
  return {
    looked: [],
    writes: [],
    stageOf: (id) => stage(tickets.find((t) => t.id === id).stageId).name,
    async odooStandings({ ids, open = false } = {}) {
      if (down) throw new Error("Odoo did not answer (timed out)");
      if (slow) await new Promise((r) => setTimeout(r, slow));
      this.looked.push(ids ? [...ids] : open ? "open" : "all");
      const hit = tickets.filter((t) => (!ids || ids.includes(t.id)) && (!open || !stage(t.stageId).closed)).sort((a, b) => a.id - b.id); // in Odoo's order
      return new Map(hit.map((t) => [t.id, { id: t.id, stageId: t.stageId, stage: stage(t.stageId).name, closed: stage(t.stageId).closed, teamId: 1, assigned: Boolean(t.assigned), archived: Boolean(t.archived) }]));
    },
    async odooStagesOf() { return STAGES; },
    async moveOdooTickets(ids, stageId) {
      if (ids.some((id) => refuse.includes(id))) throw new Error("Odoo error: Record does not exist or has been deleted.");
      this.writes.push([ids, stageId]);
      for (const t of tickets) if (ids.includes(t.id)) t.stageId = stageId;
    },
  };
}

// Zoho: what it answers about a ticket by id — a ticket, null (gone), or an error to throw.
const fakeZoho = (answers = {}) => ({
  asked: [],
  async getTicketForLearning(id) {
    this.asked.push(id);
    const a = answers[id];
    if (a instanceof Error) throw a;
    return a ?? null;
  },
});

const NOW = Date.parse("2026-12-08T18:00:00Z");
const OLD = "2026-12-06T12:00:00+00:00";
const line = (odooTicketId, careTicketId, over = {}) => ({ odoo_ticket_id: odooTicketId, care_ticket_id: careTicketId, kind: "created", received_at: OLD, ...over });
const row = (id, status) => ({ id, status });
const quiet = async (fn) => { const e = console.error; const said = []; console.error = (m) => said.push(String(m)); try { return [await fn(), said]; } finally { console.error = e; } };
const brief = (out) => out.moved.map((m) => `${m.odooId}: ${m.from} → ${m.to}`);

// ── which stage a status is ──────────────────────────────────
test("an open ticket stays in New until somebody is assigned to it in Odoo, or it comes back from waiting or closed", () => {
  const move = (status, from, assigned = false) => stageFor(status, STAGES, from, { assigned });
  assert.deepEqual([move("Open", NEW), move("Escalated", NEW), move("Open", PROGRESS)], [null, null, null]);
  assert.deepEqual([move("Open", NEW, true), move("Escalated", NEW, true), move("Open", PROGRESS, true)], [PROGRESS, PROGRESS, null]);
  assert.deepEqual([move("Open", HOLD), move("Open", SOLVED), move("Open", CANCELLED)], [PROGRESS, PROGRESS, PROGRESS], "reopened");
  // being assigned changes nothing for a ticket that is waiting or closed
  assert.deepEqual([move("Awaiting Response", NEW, true), move("Closed", NEW, true), move("Closed Best Buy", HOLD, true)], [HOLD, SOLVED, SOLVED]);
});

test("a ticket that is no longer one goes to Cancelled, wherever it was", () => {
  assert.deepEqual([NEW, PROGRESS, HOLD, SOLVED, CANCELLED].map((from) => stageWhenGone(STAGES, from)), [CANCELLED, CANCELLED, CANCELLED, CANCELLED, null]);
  // a team with no such stage: put away at least
  const odd = [{ id: 10, name: "Inbox", closed: false }, { id: 12, name: "Done", closed: true }];
  assert.deepEqual([stageWhenGone(odd, 10), stageWhenGone(odd, 12), stageWhenGone([{ id: 10, name: "Inbox", closed: false }], 10)], [12, null, null]);
});

// ── comparing the two ────────────────────────────────────────
test("what a Zoho ticket left in Odoo is moved to the stage its status asks for, the emails added to it later too", async () => {
  const od = fakeOdoo([
    { id: 2, stageId: NEW }, { id: 4, stageId: NEW }, { id: 5, stageId: NEW }, { id: 8, stageId: NEW },
    { id: 9, stageId: NEW, assigned: true }, { id: 80, stageId: NEW }, { id: 92, stageId: NEW }, { id: 60, stageId: HOLD }, { id: 61, stageId: SOLVED },
  ]);
  const db = fakeDb({
    tickets: [row("Z2", "Closed"), row("Z4", "Closed Wayfair"), row("Z5", "Open"), row("Z8", "Awaiting Response"), row("Z9", "Escalated"), row("Z60", "Awaiting Response"), row("Z61", "Closed Best Buy")],
    odoo_inbound: [line(2, "Z2"), line(4, "Z4"), line(5, "Z5"), line(8, "Z8"), line(9, "Z9"), line(60, "Z60"), line(61, "Z61"), line(80, "Z2", { kind: "reply" }), line(92, "Z8", { kind: "reply" })],
  });
  const zoho = fakeZoho();
  const out = await matchStages({ db, od, zoho, now: NOW });
  assert.deepEqual(brief(out), ["2: New → Solved", "4: New → Solved", "8: New → On Hold", "9: New → In Progress", "80: New → Solved", "92: New → On Hold"]);
  assert.deepEqual(out.moved.find((m) => m.odooId === 80), { odooId: 80, from: "New", fromId: NEW, to: "Solved", toId: SOLVED, careTicketId: "Z2", why: "Closed" });
  // one write for each stage, and the tickets that were in place are not written
  assert.deepEqual(od.writes, [[[2, 4, 80], SOLVED], [[8, 92], HOLD], [[9], PROGRESS]]);
  assert.deepEqual([od.stageOf(5), od.stageOf(60), od.stageOf(61)], ["New", "On Hold", "Solved"]);
  assert.deepEqual([out.looked, out.failed, out.skipped, zoho.asked], [8, [], {}, []], "only what is not put away in Odoo is looked at, and Zoho is not asked about a ticket Care lists");
  // asked again, there is nothing left to do
  od.writes.length = 0;
  assert.deepEqual([(await matchStages({ db, od, zoho, now: NOW })).moved, od.writes], [[], []]);
});

test("a ticket reopened in Care comes back out of Solved or Cancelled in Odoo", async () => {
  const od = fakeOdoo([{ id: 2, stageId: SOLVED }, { id: 3, stageId: CANCELLED }, { id: 4, stageId: SOLVED }, { id: 80, stageId: SOLVED }, { id: 7, stageId: SOLVED }]);
  const db = fakeDb({
    tickets: [row("Z2", "Open"), row("Z3", "Awaiting Response"), row("Z4", "Closed"), row("Z7", "Open")],
    odoo_inbound: [line(2, "Z2"), line(80, "Z2", { kind: "reply" }), line(3, "Z3"), line(4, "Z4"), line(7, "Z7")],
  });
  const out = await matchStages({ db, od, zoho: fakeZoho(), now: NOW });
  assert.deepEqual(brief(out), ["2: Solved → In Progress", "3: Cancelled → On Hold", "7: Solved → In Progress", "80: Solved → In Progress"]);
  assert.deepEqual(od.looked, ["open", [2, 80, 3, 7]], "of the tickets Odoo has put away, only those Care has open are read");
  assert.equal(od.stageOf(4), "Solved");
});

test("a ticket kept in Odoo: Care's status is told, but one closed in Odoo itself is not reopened from here", async () => {
  const od = fakeOdoo([
    { id: 70, stageId: NEW }, // filed as junk; the write to Odoo failed at the time
    { id: 71, stageId: PROGRESS }, // closed in Care, the write failed
    { id: 72, stageId: SOLVED }, // somebody closed it in Odoo: reconcileOdoo closes it here
    { id: 73, stageId: NEW, archived: true }, // deleted from Care
    { id: 74, stageId: NEW }, // in Odoo, but Care's list has no row for it
    { id: 75, stageId: HOLD }, // the customer answered: open again
    { id: 76, stageId: NEW }, // open, nobody has it
    { id: 77, stageId: NEW }, // no line in the ledger: not Care's yet
  ]);
  const db = fakeDb({
    tickets: [row("odoo:70", "Closed Spam"), row("odoo:71", "Closed Wayfair"), row("odoo:72", "Open"), row("odoo:75", "Open"), row("odoo:76", "Open")],
    odoo_inbound: [70, 71, 72, 73, 74, 75, 76].map((n) => line(n, `odoo:${n}`)).concat([{ odoo_ticket_id: 78, care_ticket_id: null, received_at: OLD }]),
  });
  const zoho = fakeZoho();
  const out = await matchStages({ db, od, zoho, now: NOW });
  assert.deepEqual(brief(out), ["70: New → Cancelled", "71: In Progress → Solved", "73: New → Cancelled", "75: On Hold → In Progress"]);
  assert.equal(out.moved.find((m) => m.odooId === 73).why, "deleted, junk or merged in Care");
  assert.deepEqual(out.skipped, { "closed in Odoo itself": 1, "in Odoo but not in Care's list": 1, "not taken in by Care": 1 });
  assert.deepEqual([od.stageOf(72), od.stageOf(74), od.stageOf(76), od.stageOf(77)], ["Solved", "New", "New", "New"]);
  assert.deepEqual(zoho.asked, [], "Zoho knows nothing about a ticket kept in Odoo");
});

test("a Zoho ticket Care no longer lists: Zoho is asked what became of it before its Odoo ticket is cancelled", async () => {
  const od = fakeOdoo([{ id: 10, stageId: NEW }, { id: 11, stageId: NEW }, { id: 12, stageId: NEW }, { id: 13, stageId: NEW }, { id: 14, stageId: NEW }, { id: 15, stageId: NEW }]);
  const db = fakeDb({
    odoo_inbound: [line(10, "Z10"), line(11, "Z11"), line(12, "Z12"), line(13, "Z13"), line(14, "Z14"), line(15, "Z15", { received_at: new Date(NOW - 5 * 60_000).toISOString() })],
  });
  const zoho = fakeZoho({
    Z11: { id: "Z11", status: "Open", isSpam: true }, // Zoho's own spam filter
    Z12: { id: "Z12", status: "Closed", isSpam: false }, // still a ticket there: the list is behind
    Z13: Object.assign(new Error("Zoho token refresh failed"), { auth: true }),
    Z14: { id: "Z14", status: "Open", isSpam: false },
  });
  const [out, said] = await quiet(() => matchStages({ db, od, zoho, now: NOW }));
  assert.deepEqual(out.moved.map((m) => [m.odooId, m.to, m.why]), [
    [10, "Cancelled", "in the bin, deleted or merged away in Zoho"],
    [11, "Cancelled", "spam in Zoho"],
    [12, "Solved", "Closed, not in Care's list"],
  ]);
  assert.deepEqual(out.skipped, { "Zoho could not be asked": 1, "too new to judge": 1 });
  assert.deepEqual(zoho.asked, ["Z10", "Z11", "Z12", "Z13", "Z14"], "one just taken in may not be in the list yet: Zoho is not even asked");
  assert.match(said.join(" "), /ticket 13: Care does not list its ticket and Zoho could not be asked why \(Zoho token refresh failed\)/);
  assert.deepEqual([od.stageOf(13), od.stageOf(14), od.stageOf(15)], ["New", "New", "New"], "nothing is cancelled on a guess");

  // only so many are asked about in one look: the rest wait for the next
  const many = fakeOdoo([20, 21, 22, 23].map((id) => ({ id, stageId: NEW })));
  const few = await matchStages({ db: fakeDb({ odoo_inbound: [20, 21, 22, 23].map((n) => line(n, `Z${n}`)) }), od: many, zoho: fakeZoho(), now: NOW, askAtMost: 3 });
  assert.deepEqual([few.moved.map((m) => m.odooId), few.skipped], [[20, 21, 22], { "left for the next look": 1 }]);
});

test("the one-time catch-up looks at every ticket Odoo has, and a dry run writes nothing", async () => {
  const tickets = () => [{ id: 2, stageId: NEW }, { id: 3, stageId: SOLVED }, { id: 4, stageId: SOLVED, archived: true }, { id: 5, stageId: CANCELLED }, { id: 6, stageId: SOLVED }];
  const db = fakeDb({ tickets: [row("Z2", "Closed"), row("Z3", "Closed"), row("Z6", "Awaiting Response")], odoo_inbound: [line(2, "Z2"), line(3, "Z3"), line(4, "Z4"), line(5, "Z5"), line(6, "Z6")] });
  const od = fakeOdoo(tickets());
  const dry = await matchStages({ db, od, zoho: fakeZoho(), all: true, dryRun: true, now: NOW });
  assert.deepEqual(brief(dry), ["2: New → Solved", "4: Solved → Cancelled", "6: Solved → On Hold"]);
  assert.deepEqual([dry.looked, od.writes, od.looked], [5, [], ["all"]]);
  const real = fakeOdoo(tickets());
  const zoho = fakeZoho();
  const out = await matchStages({ db, od: real, zoho, all: true, now: NOW });
  assert.deepEqual(brief(out), brief(dry), "what the dry run said is what is done");
  assert.deepEqual([real.stageOf(2), real.stageOf(3), real.stageOf(4), real.stageOf(5), real.stageOf(6)], ["Solved", "Solved", "Cancelled", "Cancelled", "On Hold"]);
  assert.deepEqual(zoho.asked, ["Z4", "Z5"], "every one Care does not list is asked about, however many");
});

test("a ticket Odoo will not move does not hold the others, and nothing is thrown", async () => {
  const od = fakeOdoo([{ id: 2, stageId: NEW }, { id: 3, stageId: NEW }, { id: 4, stageId: NEW }, { id: 8, stageId: NEW }], { refuse: [3, 8] });
  const db = fakeDb({ tickets: [row("Z2", "Closed"), row("Z3", "Closed"), row("Z4", "Closed"), row("Z8", "Awaiting Response")], odoo_inbound: [line(2, "Z2"), line(3, "Z3"), line(4, "Z4"), line(8, "Z8")] });
  const [out, said] = await quiet(() => matchStages({ db, od, zoho: fakeZoho(), now: NOW }));
  assert.deepEqual([brief(out), out.failed.map((m) => m.odooId)], [["2: New → Solved", "4: New → Solved"], [3, 8]]);
  assert.deepEqual(od.writes, [[[2], SOLVED], [[4], SOLVED]]);
  assert.match(said.join(" | "), /ticket 3: its stage was not changed to Solved \(Odoo error: Record does not exist/);
  assert.match(said.join(" | "), /ticket 8: its stage was not changed to On Hold/);
});

// ── told at once ─────────────────────────────────────────────
test("what Care does to a ticket kept in Zoho is told to every ticket of Odoo's behind it", async () => {
  const world = () => fakeOdoo([{ id: 2, stageId: NEW }, { id: 80, stageId: HOLD }, { id: 92, stageId: SOLVED }, { id: 3, stageId: NEW }]);
  const db = fakeDb({ odoo_inbound: [line(2, "Z2"), line(80, "Z2", { kind: "reply" }), line(92, "Z2", { kind: "reply" }), line(3, "Z3")] });
  const brief2 = (moves) => moves.map((m) => `${m.odooId}: ${m.from} → ${m.to}`);

  let od = world();
  assert.deepEqual(brief2(await tellOdoo("Z2", { status: "Closed Wayfair" }, { db, od })), ["2: New → Solved", "80: On Hold → Solved"]);
  assert.deepEqual([od.looked, od.writes], [[[2, 80, 92]], [[[2, 80], SOLVED]]]);
  od = world();
  assert.deepEqual(brief2(await tellOdoo("Z2", { status: "Awaiting Response" }, { db, od })), ["2: New → On Hold", "92: Solved → On Hold"]);
  od = world();
  assert.deepEqual(brief2(await tellOdoo("Z2", { status: "Open" }, { db, od })), ["80: On Hold → In Progress", "92: Solved → In Progress"], "reopened; the one nobody has touched stays in New");
  od = world();
  assert.deepEqual(brief2(await tellOdoo("Z2", { gone: true }, { db, od })), ["2: New → Cancelled", "80: On Hold → Cancelled", "92: Solved → Cancelled"]);
  assert.equal(od.stageOf(3), "New", "another ticket's is not touched");

  // most tickets in Zoho have nothing in Odoo: the ledger is read and Odoo is not asked
  od = world();
  assert.deepEqual([await tellOdoo("Z999", { status: "Closed" }, { db, od }), od.looked, db.asked.at(-1)], [[], [], "odoo_inbound"]);
  // nothing to tell
  assert.deepEqual([await tellOdoo("Z2", null, { db, od }), await tellOdoo("Z2", {}, { db, od }), await tellOdoo("Z2", { status: "Closed" }, { db: null, od })], [[], [], []]);
});

test("Odoo failing, or being slow, never gets in the way of what was done in Care", async () => {
  const db = fakeDb({ odoo_inbound: [line(2, "Z2"), line(3, "Z2")] });
  // Odoo does not answer
  const [none, said] = await quiet(() => tellOdoo("Z2", { status: "Closed" }, { db, od: fakeOdoo([{ id: 2, stageId: NEW }], { down: true }) }));
  assert.deepEqual(none, []);
  assert.match(said[0], /ticket Z2: Odoo was not told that it is Closed \(Odoo did not answer \(timed out\)\)/);
  // the database does not answer
  const broken = { from() { return { select() { return this; }, eq() { return Promise.resolve({ data: null, error: { message: "connection reset" } }); } }; } };
  const [none2, said2] = await quiet(() => tellOdoo("Z2", { gone: true }, { db: broken, od: fakeOdoo([]) }));
  assert.deepEqual(none2, []);
  assert.match(said2[0], /Odoo was not told that it is gone \(connection reset\)/);
  // one of its two tickets is refused: the other is still moved
  const od = fakeOdoo([{ id: 2, stageId: NEW }, { id: 3, stageId: NEW }], { refuse: [3] });
  const [some] = await quiet(() => tellOdoo("Z2", { status: "Closed" }, { db, od }));
  assert.deepEqual([some.map((m) => m.odooId), od.stageOf(2), od.stageOf(3)], [[2], "Solved", "New"]);
  // slow: the change in Care does not wait for it
  const slow = fakeOdoo([{ id: 2, stageId: NEW }, { id: 3, stageId: NEW }], { slow: 60 });
  const started = Date.now();
  assert.equal(await tellOdoo("Z2", { status: "Closed" }, { db, od: slow, wait: 10 }), null);
  assert.ok(Date.now() - started < 50);
  await new Promise((r) => setTimeout(r, 90)); // what was started still finishes
  assert.equal(slow.stageOf(2), "Solved");
});

// ── as a step of the sync ────────────────────────────────────
test("the sync's step says what it moved and reports only numbers", async () => {
  const log = console.log;
  const said = [];
  console.log = (m) => said.push(String(m));
  try {
    const moved = [{ odooId: 2, careTicketId: "Z2", from: "New", to: "Solved", toId: SOLVED, why: "Closed" }];
    assert.deepEqual(await tellStages({ match: async () => ({ looked: 3, moved, failed: [], skipped: {} }) }), { stages: 1 });
    assert.deepEqual(await tellStages({ match: async () => ({ looked: 3, moved: [], failed: [moved[0]], skipped: {} }) }), { stages: 0, stagesFailed: 1 });
    assert.deepEqual(said, ["[odoo] ticket 2: stage New → Solved (Closed)"]);
  } finally { console.log = log; }
});
