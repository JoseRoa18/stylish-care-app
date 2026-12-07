// server/odoo-rpc.js
// Calls into Odoo (the ticket system that replaces Zoho Desk) through its
// external API: JSON-RPC on /jsonrpc, signed with a user's API key. Everything
// Care does there is done as that user.
//
// Odoo answers 200 even when the call failed: the failure comes in the body,
// with the Python exception's name. Those are turned into errors that carry
// `status` (404 for a record that is gone, 403 for one the user may not touch)
// and `auth` (the key or login was refused), as the Zoho client's do.

const { ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY } = process.env;

export const ODOO_BASE = String(ODOO_URL || "").trim().replace(/\/+$/, "");

export function odooConfigured() {
  return Boolean(ODOO_BASE && ODOO_DB && ODOO_LOGIN && ODOO_API_KEY);
}

// Whether a new ticket is kept in Odoo itself (ODOO_DESK=on) instead of being
// opened in Zoho Desk. Asked each time, and off unless it is said.
export function odooIsDesk() {
  return odooConfigured() && /^(1|on|true|yes)$/i.test(String(process.env.ODOO_DESK || "").trim());
}

const STATUS = {
  "odoo.exceptions.MissingError": 404,
  "odoo.exceptions.AccessError": 403,
  "odoo.exceptions.AccessDenied": 401,
  "odoo.exceptions.UserError": 422,
  "odoo.exceptions.ValidationError": 422,
};

async function rpc(service, method, args, { timeoutMs = 25_000 } = {}) {
  let res;
  try {
    res = await fetch(`${ODOO_BASE}/jsonrpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Odoo did not answer (${e.name === "TimeoutError" ? "timed out" : e.message})`);
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* an error page, not JSON */ }
  if (!body) throw Object.assign(new Error(`Odoo error: HTTP ${res.status}`), { status: res.status });
  if (body.error) {
    const name = body.error.data?.name || "";
    // the first line is the message; the rest of a UserError is advice
    const message = String(body.error.data?.message || body.error.message || "unknown error").split("\n")[0].slice(0, 300);
    throw Object.assign(new Error(`Odoo error: ${message}`), { status: STATUS[name] || 502, auth: name.endsWith("AccessDenied"), odoo: name });
  }
  return body.result;
}

// The user's numeric id: asked for once per instance, it never changes.
let _uid = null;
async function uid() {
  if (_uid) return _uid;
  if (!odooConfigured()) {
    throw Object.assign(new Error("Odoo is not configured. Set ODOO_URL, ODOO_DB, ODOO_LOGIN and ODOO_API_KEY in .env"), { auth: true });
  }
  const id = await rpc("common", "authenticate", [ODOO_DB, ODOO_LOGIN, String(ODOO_API_KEY).trim(), {}]);
  if (!id) throw Object.assign(new Error("Odoo refused the login or the API key"), { status: 401, auth: true });
  _uid = id;
  return id;
}

/** odoo("helpdesk.ticket", "search_read", [domain], { fields, limit }) */
export async function odoo(model, method, args = [], kwargs = {}, opts) {
  return rpc("object", "execute_kw", [ODOO_DB, await uid(), String(ODOO_API_KEY).trim(), model, method, args, kwargs], opts);
}

// Odoo writes its datetimes as "2026-12-07 12:19:10", always in UTC.
export function odooTime(v) {
  if (!v || typeof v !== "string") return null;
  const d = new Date(`${v.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// A many2one comes as [id, "Name"], or false when it is empty.
export const refId = (v) => (Array.isArray(v) ? v[0] : typeof v === "number" ? v : null);
export const refName = (v) => (Array.isArray(v) ? String(v[1] ?? "") : "");
