-- Stylish Care App — tickets that arrive from Odoo Helpdesk (server/odoo.js).
-- Paste into the Supabase SQL Editor and run. Safe to run more than once.

-- ── the Odoo ticket a Care ticket was opened from ────────────
alter table tickets add column if not exists odoo_ticket_id bigint;
create unique index if not exists tickets_odoo_ticket_idx
  on tickets (odoo_ticket_id) where odoo_ticket_id is not null;

-- ── every Odoo ticket received ───────────────────────────────
-- One row per Odoo ticket id, written BEFORE anything is created: the primary
-- key is what stops the same ticket being handled twice, even when Odoo sends
-- it twice at the same moment. It also covers the replies, which join an
-- existing Care ticket and so cannot use the column above (one Care ticket can
-- collect several Odoo tickets).
create table if not exists odoo_inbound (
  odoo_ticket_id bigint primary key,
  care_ticket_id text,                       -- null while it is being handled
  kind           text,                       -- created | reply
  odoo_team      text,                       -- the Helpdesk team, name or id
  received_at    timestamptz not null default now()
);
create index if not exists odoo_inbound_care_idx on odoo_inbound (care_ticket_id);

-- only the server reads this (its service-role key is not bound by RLS)
alter table odoo_inbound enable row level security;
