// Odoo's stages, caught up once with what Care says of every ticket Odoo has
// (odoo-stages.js). Until now only a ticket kept in Odoo had its stage moved:
// what the tickets kept in Zoho left in Odoo stayed in "New", whatever became
// of them. From here on the app keeps them in step itself.
//
//   node server/scripts/odoo-stages-catchup.mjs
//       what would change. Nothing is written.
//   node server/scripts/odoo-stages-catchup.mjs --apply --save <file>
//       change it. Where each ticket was is written to <file> first.
//   node server/scripts/odoo-stages-catchup.mjs --undo <file>
//       put the tickets of that run back in the stage they were in.
//
// A change of stage is written on the ticket's history in Odoo and emails
// nobody (no stage there has an email of its own).

import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { matchStages } from "../odoo-stages.js";
import { odooStandings, moveOdooTickets } from "../odoo-desk.js";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : null;
};
const APPLY = process.argv.includes("--apply");
const SAVE = arg("save");
const UNDO = arg("undo");

const tally = (list, key) => {
  const groups = new Map();
  for (const x of list) groups.set(key(x), [...(groups.get(key(x)) || []), x]);
  return [...groups].sort((a, b) => b[1].length - a[1].length);
};

function show(result, verb) {
  console.log(`\nOdoo has ${result.looked} tickets. ${result.moved.length} ${verb}:`);
  for (const [move, group] of tally(result.moved, (m) => `${m.from} → ${m.to}`)) {
    console.log(`\n  ${move}: ${group.length}`);
    for (const [why, some] of tally(group, (m) => m.why)) console.log(`      ${why}: ${some.length}  [${some.map((m) => m.odooId).join(", ")}]`);
  }
  const left = Object.entries(result.skipped);
  if (left.length) console.log(`\nLeft alone: ${left.map(([why, n]) => `${why}: ${n}`).join(" · ")}`);
  if (result.failed.length) console.log(`\nNOT changed, Odoo refused: ${result.failed.map((m) => `${m.odooId} (${m.from} → ${m.to})`).join(", ")}`);
}

const saved = (moves) => JSON.stringify(moves.map((m) => ({ odooId: m.odooId, stageId: m.fromId, stage: m.from, movedTo: m.to, why: m.why })), null, 2);

if (UNDO) {
  const before = JSON.parse(readFileSync(UNDO, "utf8"));
  const now = await odooStandings({ ids: before.map((b) => b.odooId) });
  const back = before.filter((b) => now.has(b.odooId) && now.get(b.odooId).stageId !== b.stageId);
  for (const [stageId, group] of tally(back, (b) => b.stageId)) {
    await moveOdooTickets(group.map((b) => b.odooId), stageId);
    console.log(`back to ${group[0].stage}: ${group.length}  [${group.map((b) => b.odooId).join(", ")}]`);
  }
  console.log(`${back.length} of ${before.length} put back; the rest were already there or are gone from Odoo.`);
  process.exit(0);
}

if (APPLY && !SAVE) {
  console.error("--apply needs --save <file>: where each ticket was is written there first, so that --undo can put it back.");
  process.exit(1);
}

const plan = await matchStages({ all: true, dryRun: true });
if (!APPLY) {
  show(plan, "would change");
  console.log("\nNothing was written. To change them: --apply --save <file>");
  process.exit(0);
}

writeFileSync(SAVE, saved(plan.moved));
const done = await matchStages({ all: true });
// what was really moved is what the file has to say
writeFileSync(SAVE, saved(done.moved));
show(done, "changed");
console.log(`\nWhere each one was: ${SAVE}`);
process.exit(done.failed.length ? 1 : 0);
