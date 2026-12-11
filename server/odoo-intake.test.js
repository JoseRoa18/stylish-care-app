// server/odoo-intake.test.js — run with `npm test`.
// A ticket arriving from Odoo (receiveOdooTicket), against an in-memory
// database, a fake Zoho and a fake Odoo: nothing real is touched or waited for.

import test from "node:test";
import assert from "node:assert/strict";
import { receiveOdooTicket, receiveOdooEmail, parseOdooTicket } from "./odoo.js";

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

// Just enough of the Supabase client for what odoo.js asks of it.
function fakeDb(seed = {}) {
  const tables = { odoo_inbound: [], tickets: [], ...seed };
  const pk = { odoo_inbound: "odoo_ticket_id", tickets: "id" };
  return {
    tables,
    from(name) {
      const q = { op: "select", filters: [], patch: null, row: null, returning: false, single: false, n: null };
      const match = (r) => q.filters.every(([c, v]) => (v === null ? r[c] == null : String(r[c]) === String(v)));
      const run = async () => {
        await tick();
        const rows = tables[name];
        if (!rows) return { data: null, error: { code: "PGRST205", message: `Could not find the table 'public.${name}'` } };
        if (q.op === "insert") {
          if (rows.some((r) => r[pk[name]] === q.row[pk[name]])) return { data: null, error: { code: "23505", message: "duplicate key" } };
          rows.push({ care_ticket_id: null, kind: null, received_at: new Date().toISOString(), ...q.row });
          return { data: null, error: null };
        }
        const hit = rows.filter(match);
        if (q.op === "update") { hit.forEach((r) => Object.assign(r, q.patch)); return { data: q.returning ? hit.map((r) => ({ ...r })) : null, error: null }; }
        if (q.op === "delete") { tables[name] = rows.filter((r) => !match(r)); return { data: null, error: null }; }
        const out = hit.slice(0, q.n ?? hit.length).map((r) => ({ ...r }));
        return { data: q.single ? out[0] ?? null : out, error: null };
      };
      const b = {
        insert(row) { q.op = "insert"; q.row = row; return b; },
        update(patch) { q.op = "update"; q.patch = patch; return b; },
        delete() { q.op = "delete"; return b; },
        select() { if (q.op !== "select") q.returning = true; return b; },
        eq(c, v) { q.filters.push([c, v]); return b; },
        is(c, v) { q.filters.push([c, v]); return b; },
        limit(n) { q.n = n; return b; },
        maybeSingle() { q.single = true; return b; },
        then(res, rej) { return run().then(res, rej); },
      };
      return b;
    },
  };
}

function fakeDesk({ failCreate = 0, failComment = null, failFile = null } = {}) {
  const d = {
    created: [], comments: [], statuses: [], attached: [], uploaded: [],
    async createTicket(a) {
      await tick(15);
      if (failCreate-- > 0) throw new Error("Zoho Desk error: boom");
      const n = d.created.length + 1;
      d.created.push(a);
      return { id: `Z${n}`, number: String(50000 + n), subject: a.subject, status: "Open", channel: a.channel, customerName: a.name, customerEmail: a.email };
    },
    async addTicketComment(id, content, attachmentIds) { await tick(5); if (failComment) throw failComment; d.comments.push({ id, content, attachmentIds }); },
    async updateTicketStatus(id, status) { await tick(5); d.statuses.push({ id, status }); },
    async addTicketAttachment(id, f) { if (f.filename === failFile) throw new Error("Zoho attachment failed (500)"); d.attached.push({ id, name: f.filename, bytes: f.buffer.length, mime: f.mime }); return { id: `A${d.attached.length}` }; },
    async uploadTicketAttachment(id, f) { if (f.filename === failFile) throw new Error("Zoho upload failed (500)"); d.uploaded.push({ id, name: f.filename }); return { id: `U${d.uploaded.length}` }; },
  };
  return d;
}

// Odoo as it behaves: a ticket it has just announced cannot be read until it
// is saved, `afterAsks` questions later.
function fakeOdoo({ record = null, afterAsks = 0, files = [], skipped = [], fail = null, failFiles = null } = {}) {
  const o = {
    asks: 0, fileAsks: 0,
    async record() { o.asks++; if (fail) throw fail; return record && o.asks > afterAsks ? { ...record } : null; },
    async files() { o.fileAsks++; if (failFiles) throw failFiles; return { files, skipped }; },
  };
  return o;
}

const setup = (opts = {}, seed, odoo = null) => {
  const db = fakeDb(seed), desk = fakeDesk(opts), mirrored = [], pauses = [];
  const mirror = async (tickets, extra) => { mirrored.push({ tickets, extra }); db.tables.tickets.push({ id: tickets[0].id, number: tickets[0].number, status: "Open", ...extra }); };
  return { db, desk, mirrored, pauses, odoo, deps: { db, desk, mirror, source: odoo, pause: async (ms) => { pauses.push(ms); } } };
};

const body = (over = {}) => ({
  _id: 15, _model: "helpdesk.ticket", _action: "Send to WeCare(#7)", name: "Sink arrived damaged", ticket_ref: "15",
  partner_name: "Jane Doe", partner_email: "Jane@Example.com",
  description: '<p onclick="x()">Hello <b>team</b></p><script>alert(1)</script><img src="data:image/png;base64,AAAA"><img src="/web/image/9">',
  team_id: [1, "Customer Care CA"], create_date: "2026-12-04 15:30:00", ...over,
});
// what Odoo holds for that ticket once it is saved
const saved = (over = {}) => ({
  id: 15, name: "Sink arrived damaged", ticket_ref: "15", partner_name: '"Jane Doe" <Jane@Example.com>', partner_email: '"Jane Doe" <Jane@Example.com>',
  description: "<p>The sink arrived <b>dented</b>.</p>", team_id: [1, "Customer Care CA"], ...over,
});
const photo = { name: "dent.jpg", mime: "image/jpeg", buffer: Buffer.from("jpeg bytes") };
const invoice = { name: "invoice.pdf", mime: "application/pdf", buffer: Buffer.from("pdf") };
const silent = async (fn) => { const e = console.error; const said = []; console.error = (m) => said.push(String(m)); try { return [await fn(), said]; } finally { console.error = e; } };

// ── with only what the webhook says (no Odoo login) ──────────
test("creates the ticket as an email one, sanitized, with the Odoo id on the row and in the ledger", async () => {
  const s = setup();
  const r = await receiveOdooTicket(body(), s.deps);
  assert.deepEqual(r, { careTicketId: "Z1", number: "50001", action: "created" });
  const c = s.desk.created[0];
  assert.deepEqual([c.channel, c.name, c.email, c.subject], ["Email", "Jane Doe", "jane@example.com", "Sink arrived damaged"]);
  assert.equal(c.description, "<p>Hello <b>team</b></p>"); // script, handler, data: and relative images gone
  assert.deepEqual(s.mirrored[0].extra, { odoo_ticket_id: 15 });
  assert.deepEqual(s.db.tables.odoo_inbound.map((x) => [x.odoo_ticket_id, x.care_ticket_id, x.kind, x.odoo_team]), [[15, "Z1", "created", "Customer Care CA"]]);

  // the same id again creates nothing and answers with the first ticket
  assert.deepEqual(await receiveOdooTicket(body({ name: "changed" }), s.deps), { careTicketId: "Z1", action: "duplicate" });
  assert.equal(s.desk.created.length, 1);
});

test("five simultaneous arrivals of one _id open exactly one ticket", async () => {
  const s = setup();
  const rs = await Promise.all(Array.from({ length: 5 }, () => receiveOdooTicket(body(), s.deps)));
  assert.equal(s.desk.created.length, 1);
  assert.equal(rs.filter((r) => r.action === "created").length, 1);
  assert.ok(rs.filter((r) => r.action !== "created").every((r) => r.action === "in progress" && r.careTicketId === null));
});

test("[## 42345 ##] joins ticket 42345 as a note, reopens it, and is not added twice", async () => {
  const s = setup({}, { tickets: [{ id: "900", number: "42345", status: "Closed" }] });
  const r = await receiveOdooTicket(body({ _id: 16, name: "RE: Your sink [## 42345 ##]", description: "<div>Still <b>leaking</b><br>please help</div>" }), s.deps);
  assert.deepEqual(r, { careTicketId: "900", number: "42345", action: "reply" });
  assert.equal(s.desk.created.length, 0);
  assert.deepEqual(s.desk.comments[0], { id: "900", content: "Customer reply by email (Odoo ticket #16) — Jane Doe (jane@example.com):\n\nStill leaking\nplease help", attachmentIds: undefined });
  assert.deepEqual(s.desk.statuses, [{ id: "900", status: "Open" }]);
  assert.equal(s.db.tables.tickets[0].status, "Open");
  assert.equal(s.db.tables.tickets[0].odoo_ticket_id, undefined); // the original's Odoo id is not overwritten
  assert.deepEqual(s.db.tables.odoo_inbound.map((x) => [x.odoo_ticket_id, x.care_ticket_id, x.kind]), [[16, "900", "reply"]]);
  await receiveOdooTicket(body({ _id: 16, name: "RE: Your sink [## 42345 ##]" }), s.deps);
  assert.equal(s.desk.comments.length, 1);
});

test("an Open/Escalated ticket keeps its status; tag spacing is tolerated", async () => {
  const s = setup({}, { tickets: [{ id: "901", number: "42346", status: "Escalated" }] });
  await receiveOdooTicket(body({ _id: 17, name: "Re: x [##42346##]" }), s.deps);
  assert.deepEqual([s.desk.comments.length, s.desk.statuses.length], [1, 0]);
});

test("an unknown number, or a Best Buy thread, opens a new ticket instead", async () => {
  const s = setup({}, { tickets: [{ id: "bb:77", number: "55555", status: "Open" }] });
  const a = await receiveOdooTicket(body({ _id: 18, name: "RE: [## 99999 ##]" }), s.deps);
  const b = await receiveOdooTicket(body({ _id: 19, name: "RE: [## 55555 ##]" }), s.deps);
  assert.deepEqual([a.action, b.action, s.desk.comments.length], ["created", "created", 0]);
});

test("a ticket that cannot be joined becomes a new one; a Zoho login failure fails and frees the id", async () => {
  const s = setup({ failComment: new Error("Zoho Desk error: not found") }, { tickets: [{ id: "902", number: "42347", status: "Closed" }] });
  const [r] = await silent(() => receiveOdooTicket(body({ _id: 20, name: "RE: [## 42347 ##]" }), s.deps));
  assert.equal(r.action, "created");
  const s2 = setup({ failComment: Object.assign(new Error("Zoho Desk error: INVALID_OAUTH"), { auth: true }) }, { tickets: [{ id: "903", number: "42348", status: "Closed" }] });
  await assert.rejects(() => receiveOdooTicket(body({ _id: 21, name: "RE: [## 42348 ##]" }), s2.deps), /INVALID_OAUTH/);
  assert.deepEqual([s2.desk.created.length, s2.db.tables.odoo_inbound.length], [0, 0]);
});

test("a failed creation frees the id, and sending it again works", async () => {
  const s = setup({ failCreate: 1 });
  await assert.rejects(() => receiveOdooTicket(body(), s.deps), /boom/);
  assert.equal(s.db.tables.odoo_inbound.length, 0);
  assert.equal((await receiveOdooTicket(body(), s.deps)).action, "created");
});

test("a 20-second-old claim is left alone; a 5-minute-old one is taken over, by one caller only", async () => {
  const old = new Date(Date.now() - 5 * 60_000).toISOString(), fresh = new Date(Date.now() - 20_000).toISOString();
  const s = setup({}, { odoo_inbound: [{ odoo_ticket_id: 15, care_ticket_id: null, received_at: old }, { odoo_ticket_id: 30, care_ticket_id: null, received_at: fresh }] });
  assert.equal((await receiveOdooTicket(body({ _id: 30 }), s.deps)).action, "in progress");
  const rs = await Promise.all([receiveOdooTicket(body(), s.deps), receiveOdooTicket(body(), s.deps)]);
  assert.deepEqual(rs.map((r) => r.action).sort(), ["created", "in progress"]);
  assert.equal(s.desk.created.length, 1);
});

test("empty (false) fields, every team shape and bad payloads (400) are handled", async () => {
  assert.equal(parseOdooTicket(body({ team_id: 1 })).team, "1");
  assert.equal(parseOdooTicket(body({ team_id: { id: 1, name: "Customer Care US" } })).team, "Customer Care US");
  assert.equal(parseOdooTicket(body({ team_id: { id: 4 } })).team, "4");
  assert.equal(parseOdooTicket(body({ team_id: false })).team, "");
  const p = parseOdooTicket(body({ _id: "22", name: false, partner_name: false, partner_email: false, description: false, team_id: false }));
  assert.deepEqual(p, { odooId: 22, subject: "Odoo ticket #15", name: "", email: "", html: "", team: "" });
  assert.equal(parseOdooTicket(body({ name: "x".repeat(400) })).subject.length, 255);
  for (const b of [{}, null, body({ _id: 0 }), body({ _id: "abc" }), body({ _id: 1.5 }), body({ _model: "res.partner" })]) {
    assert.throws(() => parseOdooTicket(b), (e) => e.status === 400);
  }
  const s = setup();
  await receiveOdooTicket(body({ name: false, partner_name: false, partner_email: false, description: false, team_id: 3 }), s.deps);
  assert.deepEqual(s.desk.created[0], { subject: "Odoo ticket #15", description: "", email: undefined, name: undefined, channel: "Email" });
});

test("an oversized body falls back to clipped text; a pasted base64 image is dropped", async () => {
  const s = setup();
  await receiveOdooTicket(body({ description: `<div>${"<p>line of text</p>".repeat(8000)}</div>` }), s.deps); // ~152k of markup
  const d = s.desk.created[0].description;
  assert.ok(d.length < 140_000 && !d.includes("<p>") && d.includes("<br>") && d.includes("[cut here: the whole message is in Odoo ticket #15]"));
  const s2 = setup();
  await receiveOdooTicket(body({ description: `<p>hi</p><img src="data:image/png;base64,${"A".repeat(300_000)}">` }), s2.deps);
  assert.equal(s2.desk.created[0].description, "<p>hi</p>");
});

test("without supabase/odoo.sql it says so and creates nothing", async () => {
  const db = fakeDb();
  delete db.tables.odoo_inbound;
  const desk = fakeDesk();
  await assert.rejects(() => receiveOdooTicket(body(), { db, desk, mirror: async () => {}, source: null }), /run supabase\/odoo\.sql/);
  assert.equal(desk.created.length, 0);
});

// ── reading the ticket back from Odoo ────────────────────────
test("an email's webhook comes empty: the text is what Odoo saved a moment later", async () => {
  // the first two questions find nothing (not saved yet), the third finds it
  const s = setup({}, undefined, fakeOdoo({ record: saved(), afterAsks: 2 }));
  const r = await receiveOdooTicket(body({ description: false, partner_name: '"Jane Doe" <Jane@Example.com>' }), s.deps);
  assert.equal(r.action, "created");
  assert.deepEqual(s.pauses, [1500, 1500]); // asked at once, then after each pause, and stopped as soon as it was there
  const c = s.desk.created[0];
  assert.equal(c.description, "<p>The sink arrived <b>dented</b>.</p>");
  assert.deepEqual([c.name, c.email, c.subject], ["Jane Doe", "jane@example.com", "Sink arrived damaged"]);
});

test("a ticket sent by hand is already saved: no waiting", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: saved() }));
  await receiveOdooTicket(body(), s.deps);
  assert.deepEqual([s.pauses.length, s.odoo.asks], [0, 1]);
  assert.equal(s.desk.created[0].description, "<p>The sink arrived <b>dented</b>.</p>"); // Odoo's, not the webhook's
});

test("Odoo never saves it: after every wait the ticket is opened from the webhook, not lost", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: null }));
  const [r, said] = await silent(() => receiveOdooTicket(body(), s.deps));
  assert.equal(r.action, "created");
  assert.deepEqual(s.pauses, [1500, 1500, 2000, 3000]);
  assert.equal(s.desk.created[0].description, "<p>Hello <b>team</b></p>");
  assert.equal(s.odoo.fileAsks, 0); // a ticket that was never saved has no files to ask for
  assert.match(said.join(" "), /had not saved it after 8 s/);
});

test("Odoo cannot be read: the webhook's fields are used at once", async () => {
  const s = setup({}, undefined, fakeOdoo({ fail: new Error("Odoo did not answer (timed out)") }));
  const [r, said] = await silent(() => receiveOdooTicket(body(), s.deps));
  assert.deepEqual([r.action, s.pauses.length, s.desk.created[0].description], ["created", 0, "<p>Hello <b>team</b></p>"]);
  assert.match(said.join(" "), /could not be read back/);
});

test("the email's files are copied onto the new ticket, after the ledger says it exists", async () => {
  const s = setup({ failFile: "invoice.pdf" }, undefined, fakeOdoo({ record: saved(), files: [photo, invoice, { ...photo, name: "box.jpg" }], skipped: ["video.mov"] }));
  let ledgerWhenCopying = null;
  const add = s.desk.addTicketAttachment;
  s.desk.addTicketAttachment = async (...a) => { ledgerWhenCopying ??= s.db.tables.odoo_inbound[0].care_ticket_id; return add(...a); };
  const [r, said] = await silent(() => receiveOdooTicket(body({ description: false }), s.deps));
  assert.deepEqual(r, { careTicketId: "Z1", number: "50001", action: "created" });
  assert.equal(ledgerWhenCopying, "Z1");
  // one file failing costs that file only
  assert.deepEqual(s.desk.attached, [{ id: "Z1", name: "dent.jpg", bytes: 10, mime: "image/jpeg" }, { id: "Z1", name: "box.jpg", bytes: 10, mime: "image/jpeg" }]);
  assert.match(said.join(" "), /1 file\(s\) left in Odoo/);
  assert.match(said.join(" "), /a file was not copied to #50001/);
});

test("files that cannot be read from Odoo cost the files, not the ticket", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: saved(), failFiles: new Error("Odoo error: boom") }));
  const [r] = await silent(() => receiveOdooTicket(body(), s.deps));
  assert.deepEqual([r.action, s.desk.attached.length, s.db.tables.odoo_inbound[0].care_ticket_id], ["created", 0, "Z1"]);
});

test("a reply's text is read from Odoo too, and its files go on the note", async () => {
  const record = saved({ id: 16, name: "RE: Your sink [## 42345 ##]", description: "<div>Still leaking, photo attached</div>" });
  const s = setup({}, { tickets: [{ id: "900", number: "42345", status: "Open" }] }, fakeOdoo({ record, afterAsks: 1, files: [photo] }));
  const r = await receiveOdooTicket(body({ _id: 16, name: "RE: Your sink [## 42345 ##]", description: false }), s.deps);
  assert.equal(r.action, "reply");
  assert.deepEqual(s.desk.uploaded, [{ id: "900", name: "dent.jpg" }]);
  assert.deepEqual(s.desk.comments[0], { id: "900", content: "Customer reply by email (Odoo ticket #16) — Jane Doe (jane@example.com):\n\nStill leaking, photo attached", attachmentIds: ["U1"] });
  assert.equal(s.desk.attached.length, 0); // on the note, not a second time on the ticket
});

test("the customer answering starts the ticket's clock again from when they wrote, even on a ticket that stays open", async () => {
  // Zoho counts only the emails it received itself; this one is a note there
  const record = saved({ id: 16, name: "RE: Your sink [## 42345 ##]", description: "<div>Following up</div>", create_date: "2026-12-11 15:24:47" });
  for (const status of ["Escalated", "Awaiting Response"]) {
    const s = setup({}, { tickets: [{ id: "900", number: "42345", status, customer_response_time: "2026-11-27T21:26:23+00:00" }] }, fakeOdoo({ record }));
    await receiveOdooTicket(body({ _id: 16, name: "RE: Your sink [## 42345 ##]" }), s.deps);
    const row = s.db.tables.tickets[0];
    assert.equal(row.customer_response_time, "2026-12-11T15:24:47.000Z", status);
    assert.equal(row.status, status === "Escalated" ? "Escalated" : "Open");
  }
  // with nothing but what the webhook said, the time it came
  const s = setup({}, { tickets: [{ id: "900", number: "42345", status: "Open", customer_response_time: "2026-11-27T21:26:23+00:00" }] });
  const before = Date.now();
  await receiveOdooTicket(body({ _id: 16, name: "RE: Your sink [## 42345 ##]" }), s.deps);
  assert.ok(Date.parse(s.db.tables.tickets[0].customer_response_time) >= before);
});

// ── with ODOO_DESK on: a new ticket stays in Odoo ────────────
// Odoo as the place tickets are kept: what Care would list for ticket n.
const odooHome = ({ gone = false, fail = null } = {}) => ({
  asked: [],
  async ticket(id) {
    this.asked.push(id);
    if (fail) throw fail;
    return gone ? null : { id, number: id.slice(5), subject: "Sink arrived damaged", status: "Open", channel: "Email", customerName: "Jane Doe", customerEmail: "jane@example.com" };
  },
});

test("kept in Odoo: nothing is opened in Zoho, and Care lists the ticket under its Odoo id", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: saved(), afterAsks: 1, files: [photo] }));
  const home = odooHome();
  const r = await receiveOdooTicket(body({ description: false }), { ...s.deps, home });
  assert.deepEqual(r, { careTicketId: "odoo:15", number: "15", action: "created" });
  assert.deepEqual(home.asked, ["odoo:15"]);
  assert.equal(s.desk.created.length, 0);
  assert.deepEqual([s.mirrored[0].tickets[0].id, s.mirrored[0].extra], ["odoo:15", { odoo_ticket_id: 15 }]);
  assert.deepEqual(s.db.tables.odoo_inbound.map((x) => [x.odoo_ticket_id, x.care_ticket_id, x.kind]), [[15, "odoo:15", "created"]]);
  // its files are in Odoo already: none is copied anywhere
  assert.deepEqual([s.odoo.fileAsks, s.desk.attached.length], [0, 0]);
  // the same id again changes nothing
  assert.deepEqual(await receiveOdooTicket(body(), { ...s.deps, home }), { careTicketId: "odoo:15", action: "duplicate" });
  assert.equal(s.mirrored.length, 1);
});

test("kept in Odoo: an answer to an email Zoho sent still joins its Zoho ticket", async () => {
  const record = saved({ id: 16, name: "RE: Your sink [## 42345 ##]", description: "<div>Still leaking</div>" });
  const s = setup({}, { tickets: [{ id: "900", number: "42345", status: "Open" }] }, fakeOdoo({ record }));
  const home = odooHome();
  const r = await receiveOdooTicket(body({ _id: 16, name: "RE: Your sink [## 42345 ##]" }), { ...s.deps, home });
  assert.deepEqual([r.action, r.careTicketId, home.asked.length, s.mirrored.length], ["reply", "900", 0, 0]);
});

test("kept in Odoo: a ticket Odoo cannot show is opened in Zoho instead of being lost", async () => {
  for (const [why, odoo, home] of [
    ["never saved", fakeOdoo({ record: null }), odooHome()],
    ["archived or deleted by then", fakeOdoo({ record: saved() }), odooHome({ gone: true })],
    ["unreadable for the list", fakeOdoo({ record: saved() }), odooHome({ fail: new Error("Odoo error: boom") })],
  ]) {
    const s = setup({}, undefined, odoo);
    const [r] = await silent(() => receiveOdooTicket(body(), { ...s.deps, home }));
    assert.deepEqual([r.action, r.careTicketId, s.desk.created.length], ["created", "Z1", 1], why);
  }
});

test("kept in Odoo: a ticket that could not be listed gives its claim back, to be taken in again", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: saved() }));
  const deps = { ...s.deps, home: odooHome(), mirror: async () => { throw new Error("database is down"); } };
  await assert.rejects(receiveOdooTicket(body(), deps), /database is down/);
  assert.equal(s.db.tables.odoo_inbound.length, 0);
  assert.equal(s.desk.created.length, 0, "and it is not opened in Zoho behind Odoo's back");
  // the next attempt works
  const r = await receiveOdooTicket(body(), { ...s.deps, home: odooHome() });
  assert.deepEqual([r.careTicketId, s.db.tables.odoo_inbound[0].care_ticket_id], ["odoo:15", "odoo:15"]);
});

// ── with ODOO_DESK on: junk is filed, not hidden ─────────────
const pitch = () => saved({ description: "<p>Dear Sir, we are a freight forwarder offering competitive ocean freight rates from China to Canada. Send us your needs.</p>" });
const withStatus = (home, fail = null) => Object.assign(home, { statuses: [], async status(id, status) { if (fail) throw fail; this.statuses.push([id, status]); } });

test("kept in Odoo: junk is listed closed, under its own status, as automated mail — and Odoo's stage is told", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: pitch() }));
  const home = withStatus(odooHome());
  const screened = [];
  const screen = async (mail) => { screened.push(mail); return { spam: true, reason: "a cold sales pitch for freight" }; };
  const log = console.log; console.log = () => {};
  let r;
  try { r = await receiveOdooTicket(body(), { ...s.deps, home, screen }); } finally { console.log = log; }
  assert.deepEqual(r, { careTicketId: "odoo:15", number: "15", action: "created", spam: true });
  // screened on what Odoo saved: who wrote, about what, and the text without its markup
  assert.deepEqual(screened, [{ subject: "Sink arrived damaged", name: "Jane Doe", email: "jane@example.com", text: "Dear Sir, we are a freight forwarder offering competitive ocean freight rates from China to Canada. Send us your needs." }]);
  const { tickets, extra } = s.mirrored[0];
  assert.equal(tickets[0].status, "Closed Spam");
  assert.ok(!Number.isNaN(Date.parse(tickets[0].closedTime)));
  assert.deepEqual([extra.odoo_ticket_id, extra.category], [15, "notification"]);
  assert.deepEqual(home.statuses, [["odoo:15", "Closed Spam"]]);
  assert.equal(s.desk.created.length, 0);
});

test("kept in Odoo: a ticket that is not junk is listed open, with no label put on it", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: saved() }));
  const home = withStatus(odooHome());
  const r = await receiveOdooTicket(body(), { ...s.deps, home, screen: async () => ({ spam: false, reason: "a customer" }) });
  assert.deepEqual(r, { careTicketId: "odoo:15", number: "15", action: "created" });
  assert.deepEqual([s.mirrored[0].tickets[0].status, s.mirrored[0].extra, home.statuses.length], ["Open", { odoo_ticket_id: 15 }, 0]);
});

test("kept in Odoo: a screening that fails, or answers anything but a plain yes, leaves the ticket for an agent", async () => {
  for (const screen of [async () => { throw new Error("boom"); }, async () => ({ spam: "yes" }), async () => null]) {
    const s = setup({}, undefined, fakeOdoo({ record: pitch() }));
    const home = withStatus(odooHome());
    const [r] = await silent(() => receiveOdooTicket(body(), { ...s.deps, home, screen }));
    assert.deepEqual([r.careTicketId, r.spam, s.mirrored[0].tickets[0].status, home.statuses.length], ["odoo:15", undefined, "Open", 0]);
  }
});

test("kept in Odoo: junk is filed in Care even when Odoo's stage could not be changed", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: pitch() }));
  const home = withStatus(odooHome(), new Error("Odoo did not answer (timed out)"));
  const log = console.log; console.log = () => {};
  let out;
  try { out = await silent(() => receiveOdooTicket(body(), { ...s.deps, home, screen: async () => ({ spam: true, reason: "pitch" }) })); } finally { console.log = log; }
  const [r, said] = out;
  assert.deepEqual([r.spam, s.mirrored[0].tickets[0].status, s.db.tables.odoo_inbound[0].care_ticket_id], [true, "Closed Spam", "odoo:15"]);
  assert.match(said.join(" "), /its stage in Odoo was not changed/);
});

test("opened in Zoho, as today, a ticket is not screened here: Zoho decides what is spam", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: pitch() }));
  let asked = 0;
  const r = await receiveOdooTicket(body(), { ...s.deps, screen: async () => { asked++; return { spam: true, reason: "pitch" }; } });
  assert.deepEqual([r.careTicketId, asked], ["Z1", 0]);
});

// ── an email Odoo filed on a ticket it already had ───────────
const later = (over = {}) => ({
  id: 902, odooId: 15, subject: "Re: Sink arrived damaged", name: "Jane Doe", email: "jane@example.com",
  html: "<p>I forgot the photos, here they are.</p>", time: "2026-12-07T15:58:02.000Z", files: [photo], skipped: [], ...over,
});
const twin = (status = "Awaiting Response") => ({ tickets: [{ id: "Z1", number: "50001", status }], odoo_inbound: [{ odoo_ticket_id: 15, care_ticket_id: "Z1", kind: "created" }] });

test("an email that came later on the same Odoo ticket joins its Zoho copy, with its files, and reopens it", async () => {
  const s = setup({}, twin());
  const r = await receiveOdooEmail(later(), "Z1", s.deps);
  assert.deepEqual(r, { careTicketId: "Z1", number: "50001", action: "reply" });
  assert.deepEqual(s.desk.comments, [{ id: "Z1", content: "Another email on this conversation (Odoo ticket #15) — Jane Doe (jane@example.com):\n\nI forgot the photos, here they are.", attachmentIds: ["U1"] }]);
  assert.deepEqual(s.desk.uploaded, [{ id: "Z1", name: "dent.jpg" }]);
  assert.deepEqual(s.desk.statuses, [{ id: "Z1", status: "Open" }]);
  assert.equal(s.db.tables.tickets[0].status, "Open");
  assert.equal(s.desk.created.length, 0, "no second ticket");
});

test("a later email starts the clock again from when it came, and never turns it back", async () => {
  const at = (status, customer_response_time) => ({ tickets: [{ id: "Z1", number: "50001", status, customer_response_time }], odoo_inbound: [{ odoo_ticket_id: 15, care_ticket_id: "Z1", kind: "created" }] });
  const s = setup({}, at("Escalated", "2026-12-01T10:00:00+00:00"));
  await receiveOdooEmail(later({ files: [] }), "Z1", s.deps);
  assert.deepEqual([s.db.tables.tickets[0].customer_response_time, s.desk.statuses.length], ["2026-12-07T15:58:02.000Z", 0]);
  // passed on after a newer one: the newer time stays
  const s2 = setup({}, at("Open", "2026-12-08T09:00:00+00:00"));
  await receiveOdooEmail(later({ files: [] }), "Z1", s2.deps);
  assert.equal(s2.db.tables.tickets[0].customer_response_time, "2026-12-08T09:00:00+00:00");
  // a mailbox answering by itself is not the customer writing
  const s3 = setup({}, at("Awaiting Response", "2026-12-01T10:00:00+00:00"));
  await receiveOdooEmail(later({ subject: "Automatic reply: Re: Sink", files: [] }), "Z1", s3.deps);
  assert.equal(s3.db.tables.tickets[0].customer_response_time, "2026-12-01T10:00:00+00:00");
});

test("a mailbox answering by itself is noted on the ticket without putting it back in front of the team", async () => {
  for (const subject of ["Automatic reply: [EXTERNAL] Re: PO Count", "Out of office: back Monday", "Respuesta automática: Re: pedido"]) {
    const s = setup({}, twin());
    await receiveOdooEmail(later({ subject, files: [] }), "Z1", s.deps);
    assert.deepEqual([s.desk.comments.length, s.desk.statuses.length, s.db.tables.tickets[0].status], [1, 0, "Awaiting Response"], subject);
  }
});

test("a later email that cannot be added to the ticket says so, so that it is tried again", async () => {
  const s = setup({ failComment: new Error("Zoho Desk error: boom") }, twin());
  await assert.rejects(receiveOdooEmail(later(), "Z1", s.deps), /boom/);
  assert.deepEqual([s.desk.created.length, s.db.tables.tickets[0].status], [0, "Awaiting Response"]);
});

test("when the Zoho copy is not in Care's list, the later email is a ticket of its own, and what follows goes there", async () => {
  // Zoho took the first email for spam: its ticket is in the ledger but not in the list
  const s = setup({}, { tickets: [], odoo_inbound: [{ odoo_ticket_id: 15, care_ticket_id: "Zspam", kind: "created" }] });
  const [r, said] = await silent(() => receiveOdooEmail(later({ files: [photo, invoice], skipped: ["video.mov"] }), "Zspam", s.deps));
  assert.deepEqual(r, { careTicketId: "Z1", number: "50001", action: "created" });
  const c = s.desk.created[0];
  assert.deepEqual([c.subject, c.name, c.email, c.channel, c.description], ["Re: Sink arrived damaged", "Jane Doe", "jane@example.com", "Email", "<p>I forgot the photos, here they are.</p>"]);
  assert.deepEqual(s.desk.attached.map((f) => [f.id, f.name]), [["Z1", "dent.jpg"], ["Z1", "invoice.pdf"]]);
  assert.equal(s.desk.comments.length, 0);
  assert.equal(s.db.tables.odoo_inbound[0].care_ticket_id, "Z1");
  assert.match(said.join(" "), /1 file\(s\) of a later email left in Odoo/);
});

// ── with ODOO_DESK on: a ticket no email opened ──────────────
test("kept in Odoo: a ticket one of the team made is not screened, is listed as a call, and never written over", async () => {
  const s = setup({}, undefined, fakeOdoo({ record: saved({ opened_by_email: false }) }));
  const home = withStatus(odooHome());
  const known = [];
  const ticket = home.ticket.bind(home);
  home.ticket = async (id, k) => { known.push(k); return { ...(await ticket(id)), channel: k?.channel || "Email" }; };
  let asked = 0;
  const modes = [];
  const mirror = async (tickets, extra, mode) => { modes.push(mode); return s.deps.mirror(tickets, extra); };
  const r = await receiveOdooTicket(body(), { ...s.deps, mirror, home, screen: async () => { asked++; return { spam: true, reason: "would have been junk" }; } });
  assert.deepEqual(r, { careTicketId: "odoo:15", number: "15", action: "created" });
  assert.equal(asked, 0, "what the team writes down is not junk");
  assert.deepEqual(known, [{ channel: "Phone" }]);
  assert.deepEqual([s.mirrored[0].tickets[0].status, s.mirrored[0].tickets[0].channel, s.mirrored[0].extra, home.statuses.length], ["Open", "Phone", { odoo_ticket_id: 15 }, 0]);
  // Care's own form stores the row too, with the channel the agent chose: this one only fills a gap
  assert.deepEqual(modes, [{ onlyNew: true }]);
});

test("kept in Odoo: a ticket an email opened is screened and written as before", async () => {
  for (const flag of [true, undefined]) {
    const s = setup({}, undefined, fakeOdoo({ record: saved(flag === undefined ? {} : { opened_by_email: flag }) }));
    const home = withStatus(odooHome());
    let asked = 0;
    const modes = [];
    const mirror = async (tickets, extra, mode) => { modes.push(mode); return s.deps.mirror(tickets, extra); };
    await receiveOdooTicket(body(), { ...s.deps, mirror, home, screen: async () => { asked++; return { spam: false, reason: "a customer" }; } });
    assert.deepEqual([asked, modes], [1, [undefined]], String(flag));
  }
});
