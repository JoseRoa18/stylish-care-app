// server/odoo-stages.js
// Odoo's stage for a ticket, kept saying what Care says of that ticket.
//
// Care's statuses are what the team works with. Odoo's stages (New, In
// Progress, On Hold, Solved, Cancelled) are what somebody looking at Odoo
// sees; odoo-desk.js says which stage a status is (stageFor, stageWhenGone).
// This is about WHEN Odoo is told. A ticket of Odoo's is one of two things to
// Care, and odoo_inbound says which:
//
//   · the ticket itself, kept in Odoo ("odoo:<n>"). Its stage is written the
//     moment its status is changed in Care (setOdooStatus), and when it is
//     deleted or marked as junk (archiveOdooTicket);
//   · what a ticket kept in Zoho left behind: one opened there before tickets
//     were kept in Odoo, or an email that answered an older ticket and was
//     added to it. Nobody works on these in Odoo, and nothing used to move
//     them: they stayed in "New" whatever became of the ticket. They are now
//     told what Care does to the Zoho ticket (tellOdoo, called from desk.js).
//
// What Care is not there to see is caught by comparing the two (matchStages),
// with the inbox's refresh: a status changed in Zoho itself, a ticket Zoho
// filed as spam, one deleted or merged there, a write to Odoo that failed.
// Zoho does not tell Care anything: a ticket gone from Zoho is one that Care's
// own list has dropped (tickets-sync.js, reconcileActive), and before its Odoo
// ticket is cancelled Zoho is asked what became of it.
//
// None of this may get in Care's way: tellOdoo never throws and does not wait
// long, and matchStages is one step of a sync whose steps fail on their own.

import { supabase } from "./supabase.js";
import * as odooDesk from "./odoo-desk.js";
import * as zohoDesk from "./zoho.js";
import { stageFor, stageWhenGone, isOdooId } from "./odoo-desk.js";

const SETTLE_MS = 30 * 60_000; // a copy this new may not be in Care's list yet
const TELL_WAIT_MS = 4000; // how long a change made in Care waits for Odoo to hear of it
const ASK_AT_MOST = 5; // tickets Zoho is asked about in one look

const isClosed = (status) => /closed/i.test(status || "");
const at = (t) => (t ? new Date(t).getTime() : 0);
const check = ({ data, error }) => {
  if (error) throw new Error(error.message);
  return data || [];
};
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

// `what` Care says of a ticket: { status }, or { gone: true } for one that is
// no longer a ticket there. → the move its Odoo ticket needs, or null.
async function moveFor(standing, what, od) {
  const stageList = await od.odooStagesOf(standing.teamId);
  const toId = what.gone ? stageWhenGone(stageList, standing.stageId) : stageFor(what.status, stageList, standing.stageId, { assigned: standing.assigned });
  if (!toId || toId === standing.stageId) return null;
  return { odooId: standing.id, from: standing.stage, fromId: standing.stageId, to: stageList.find((s) => s.id === toId)?.name || String(toId), toId };
}

// The tickets going to the same stage are written in one call. When Odoo
// refuses that, one ticket at a time: one it will not move must not hold the
// others. → the moves that were not made.
async function carryOut(moves, od) {
  const failed = [];
  const failedOne = (m, e) => {
    failed.push(m);
    console.error(`[odoo] ticket ${m.odooId}: its stage was not changed to ${m.to} (${e.message})`);
  };
  const byStage = new Map();
  for (const m of moves) byStage.set(m.toId, [...(byStage.get(m.toId) || []), m]);
  for (const [toId, group] of byStage) {
    try {
      await od.moveOdooTickets(group.map((m) => m.odooId), toId);
    } catch (e) {
      if (group.length === 1) { failedOne(group[0], e); continue; }
      for (const m of group) {
        try { await od.moveOdooTickets([m.odooId], toId); } catch (e1) { failedOne(m, e1); }
      }
    }
  }
  return failed;
}

/**
 * Odoo is told what Care has just done to a ticket kept in Zoho: `what` is
 * { status } for a change of status, { gone: true } for one deleted or marked
 * as junk. Every ticket of Odoo's behind it moves to the stage that says so.
 * A ticket with none (most of Zoho's) costs one look at the ledger.
 *
 * Never throws, and gives up waiting after `wait` ms: whatever is missed is
 * put right by matchStages. → the moves made, or null when it did not wait.
 */
export async function tellOdoo(careTicketId, what, { db = supabase, od = odooDesk, wait = TELL_WAIT_MS } = {}) {
  if (!db || !what || (!what.gone && !what.status)) return [];
  const work = (async () => {
    const lines = check(await db.from("odoo_inbound").select("odoo_ticket_id").eq("care_ticket_id", careTicketId));
    if (!lines.length) return [];
    const moves = [];
    for (const standing of (await od.odooStandings({ ids: lines.map((l) => Number(l.odoo_ticket_id)) })).values()) {
      const move = await moveFor(standing, what, od);
      if (move) moves.push(move);
    }
    const failed = await carryOut(moves, od);
    return moves.filter((m) => !failed.includes(m));
  })().catch((e) => {
    console.error(`[odoo] ticket ${careTicketId}: Odoo was not told that it is ${what.gone ? "gone" : what.status} (${e.message})`);
    return [];
  });
  let timer;
  const patience = new Promise((done) => { timer = setTimeout(() => done(null), wait); });
  try { return await Promise.race([work, patience]); } finally { clearTimeout(timer); }
}

/**
 * Odoo's stages compared with what Care says, and moved where they differ.
 *
 * Looked at: the tickets Odoo has in a stage that is not a closed one, and the
 * ones it has put away whose ticket Care has open — reopened. With `all`,
 * every ticket Odoo has (the one-time catch-up). For each:
 *   · Care lists the ticket: the stage its status asks for. Except a ticket
 *     kept in Odoo that is closed there and open here: that is Odoo telling
 *     Care (odoo-sync.js, reconcileOdoo), not the other way round;
 *   · Care does not list it, and it is kept in Odoo: deleting it, marking it
 *     as junk and folding it into another all archive it there, so an archived
 *     one is cancelled. One Odoo still shows is missing from the list, not
 *     gone: left alone;
 *   · Care does not list it, and its copy is in Zoho: Zoho is asked. Spam,
 *     in the bin, deleted, merged away, moved to another department: cancelled.
 *     Still a ticket there: the stage its status asks for. Zoho not answering:
 *     left for the next look.
 *
 * With `dryRun` nothing is written. → { looked, moved, failed, skipped }: each
 * move is { odooId, careTicketId, from, fromId, to, toId, why }; `skipped`
 * counts the tickets left alone, by reason.
 */
export async function matchStages({ db = supabase, od = odooDesk, zoho = zohoDesk, all = false, dryRun = false, now = Date.now(), askAtMost = all ? Infinity : ASK_AT_MOST } = {}) {
  const board = await od.odooStandings(all ? {} : { open: true });
  const lines = new Map(); // Odoo's ticket id → { careTicketId, receivedAt }
  const keep = (rows) => {
    for (const l of rows) lines.set(Number(l.odoo_ticket_id), { careTicketId: l.care_ticket_id, receivedAt: l.received_at });
  };
  const LEDGER = "odoo_ticket_id,care_ticket_id,received_at";
  if (!all) {
    const open = [];
    for (let from = 0; ; from += 1000) {
      const page = check(await db.from("tickets").select("id").not("status", "ilike", "%closed%").range(from, from + 999));
      open.push(...page);
      if (page.length < 1000) break;
    }
    for (const ids of chunks(open.map((r) => r.id), 150)) keep(check(await db.from("odoo_inbound").select(LEDGER).in("care_ticket_id", ids)));
    const putAway = [...lines.keys()].filter((id) => !board.has(id));
    for (const [id, standing] of await od.odooStandings({ ids: putAway })) board.set(id, standing);
  }
  for (const ids of chunks([...board.keys()].filter((id) => !lines.has(id)), 200)) keep(check(await db.from("odoo_inbound").select(LEDGER).in("odoo_ticket_id", ids)));

  const inCare = new Map(); // Care's ticket id → its status
  const careIds = [...new Set([...board.keys()].map((id) => lines.get(id)?.careTicketId).filter(Boolean))];
  for (const ids of chunks(careIds, 150)) {
    for (const r of check(await db.from("tickets").select("id,status").in("id", ids))) inCare.set(r.id, r.status);
  }

  const moves = [];
  const skipped = {};
  const skip = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };
  let asked = 0;
  for (const standing of board.values()) {
    const line = lines.get(standing.id);
    if (!line?.careTicketId) { skip("not taken in by Care"); continue; }
    const kept = isOdooId(line.careTicketId);
    let what, why;
    if (inCare.has(line.careTicketId)) {
      const status = inCare.get(line.careTicketId);
      if (!status) { skip("no status in Care"); continue; }
      if (kept && standing.closed && !isClosed(status)) { skip("closed in Odoo itself"); continue; }
      what = { status };
      why = status;
    } else if (kept) {
      if (!standing.archived) { skip("in Odoo but not in Care's list"); continue; }
      what = { gone: true };
      why = "deleted, junk or merged in Care";
    } else {
      if (now - at(line.receivedAt) < SETTLE_MS) { skip("too new to judge"); continue; }
      if (asked >= askAtMost) { skip("left for the next look"); continue; }
      asked++;
      let became;
      try {
        became = await zoho.getTicketForLearning(line.careTicketId);
      } catch (e) {
        console.error(`[odoo] ticket ${standing.id}: Care does not list its ticket and Zoho could not be asked why (${e.message})`);
        skip("Zoho could not be asked");
        continue;
      }
      if (!became) { what = { gone: true }; why = "in the bin, deleted or merged away in Zoho"; }
      else if (became.isSpam) { what = { gone: true }; why = "spam in Zoho"; }
      else { what = { status: became.status }; why = `${became.status}, not in Care's list`; }
    }
    const move = await moveFor(standing, what, od);
    if (move) moves.push({ ...move, careTicketId: line.careTicketId, why });
  }

  const failed = dryRun ? [] : await carryOut(moves, od);
  return { looked: board.size, moved: moves.filter((m) => !failed.includes(m)), failed, skipped };
}
