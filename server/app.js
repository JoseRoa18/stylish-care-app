// server/app.js
// Builds the Express app with all API routes. Used by BOTH the local server
// (server/index.js, which adds static hosting + listen) and the Vercel
// serverless function (api/index.js, which just exports this app).
//
// There is NO background polling here (serverless has no always-on process).
// Instead a short-lived in-memory TTL cache de-dupes Zoho fetches across
// requests on a warm instance; the first request after the TTL refreshes it.

import crypto from "node:crypto";
import express from "express";
import cors from "cors";

import ticketsRouter from "./routes/tickets.js";
import kbRouter from "./routes/kb.js";
import translateRouter from "./routes/translate.js";
import { zohoConfigured, searchTicketsContent } from "./zoho.js";
// a ticket made here, or noted, goes to whichever system keeps it (desk.js)
import { createTicket, addTicketComment, ticketRowExtra } from "./desk.js";
import { upsertTickets } from "./tickets-sync.js";
import { listManuals, dropboxConfigured } from "./dropbox.js";
import { sourceCounts } from "./kb.js";
import { learnPending } from "./resolved-tickets.js";
import { geminiConfigured } from "./gemini.js";
import { supabase } from "./supabase.js";
import { maybeSync, queryTickets, ticketCounts, ticketsOfOdoo } from "./tickets-sync.js";
import { searchOdooContent } from "./odoo-desk.js";
import { odooConfigured } from "./odoo-rpc.js";
import { feedbackMetrics } from "./feedback.js";
import { answerVisitorChat } from "./chatbot.js";
import { wixConfigured, searchOrdersByEmail, searchProducts } from "./wix.js";
import { shipstationConfigured, lookupOrder } from "./shipstation.js";
import { wayfairConfigured, lookupWayfairPos, getRecentCancellations } from "./wayfair.js";
import { sendChatMessage } from "./wix.js";
import { bestbuyConfigured, listThreads, getThread, draftThreadReply, replyToThread } from "./bestbuy.js";
import { walmartConfigured, lookupWalmartOrders } from "./walmart.js";
import { categorizePending, CATEGORIES } from "./categorize.js";
import { getSettings } from "./settings.js";
import { dashboardData, allPeriods, customPeriod, memo } from "./dashboard.js";
import { detectPending, modelReport } from "./models.js";
import { sendSurvey, getSurvey, answerSurvey, surveyMetrics, QUESTIONS } from "./surveys.js";
import { parseRanges, scorecardTotals } from "./pim.js";
import { receiveOdooTicket } from "./odoo.js";
import {
  ringcentralConfigured,
  getMedia,
  recordingPath,
  voicemailAudioPath,
  sendSms,
  ringOut,
  getRecentCalls,
  getRecentVoicemails,
  getCallsPerDay,
} from "./ringcentral.js";
import {
  authEnabled,
  checkPassword,
  isAuthed,
  requireAuth,
  setSessionCookie,
  clearSessionCookie,
} from "./auth.js";
import { businessMs } from "../shared/business-hours.js";

// Monday (UTC) of the week containing `d`.
function weekStartUTC(d) {
  const dt = new Date(d);
  const dow = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - dow);
  dt.setUTCHours(0, 0, 0, 0);
  return dt;
}

// Average resolution time (working hours) bucketed by the week a ticket was
// CLOSED, last N weeks.
function weeklyResolution(rows, weeks) {
  const now = Date.now();
  const buckets = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const ws = weekStartUTC(new Date(now - i * 7 * 86400000));
    buckets.push({ start: ws, key: ws.toISOString().slice(0, 10), sum: 0, n: 0 });
  }
  const byKey = new Map(buckets.map((b) => [b.key, b]));
  for (const r of rows) {
    if (!r.closed_time || !r.created_time) continue;
    const b = byKey.get(weekStartUTC(r.closed_time).toISOString().slice(0, 10));
    if (!b) continue;
    const ms = businessMs(r.created_time, r.closed_time);
    if (ms != null) { b.sum += ms; b.n += 1; }
  }
  return buckets.map((b) => ({
    label: b.start.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
    avgMs: b.n ? Math.round(b.sum / b.n) : null,
    count: b.n,
  }));
}

export function createApp() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "2mb" }));

  // ── auth (shared team password) ──────────────────────────────
  // Public endpoints first, then everything under /api requires a session.
  app.post("/api/login", (req, res) => {
    if (!authEnabled()) return res.json({ ok: true }); // gate disabled
    if (checkPassword(req.body?.password)) {
      setSessionCookie(req, res);
      return res.json({ ok: true });
    }
    res.status(401).json({ error: "Incorrect password" });
  });

  app.post("/api/logout", (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get("/api/me", (req, res) =>
    res.json({ authed: isAuthed(req), authEnabled: authEnabled() })
  );

  app.get("/api/health", (_req, res) =>
    res.json({
      ok: true,
      zoho: zohoConfigured(),
      dropbox: dropboxConfigured(),
      gemini: geminiConfigured(),
      wix: wixConfigured(),
      shipstation: shipstationConfigured(),
      ringcentral: ringcentralConfigured(),
      wayfair: wayfairConfigured(),
      bestbuy: bestbuyConfigured(),
      walmart: walmartConfigured(),
    })
  );

  // Daily keep-alive (Vercel cron) — runs a tiny DB query so the free Supabase
  // project never pauses after 7 idle days, and piggybacks a sync+reconcile so
  // the tickets table stays fresh even on days nobody opens the app. Public so
  // the cron can reach it; if CRON_SECRET is set, Vercel's Bearer is required.
  app.get("/api/cron/keepalive", async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers.authorization !== `Bearer ${secret}`) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const { count, error } = await supabase
        .from("tickets")
        .select("*", { count: "exact", head: true });
      if (error) throw new Error(error.message);
      try { await maybeSync(0); } catch { /* keepalive still counts as alive */ }
      res.json({ ok: true, pinged: "tickets", count: count ?? null, at: new Date().toISOString() });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // Learn from newly closed tickets (server/resolved-tickets.js), three times a
  // day (vercel.json). Unlike keepalive this spends Gemini and Zoho calls, so
  // it FAILS CLOSED: with no CRON_SECRET set, nobody can run it. Vercel sends
  // the secret as a Bearer token by itself once it is set on the project.
  app.get("/api/cron/learn", async (req, res) => {
    const secret = process.env.CRON_SECRET;
    // compared as fixed-length digests, so the time taken says nothing about the secret
    const digest = (s) => crypto.createHash("sha256").update(String(s || "")).digest();
    if (!secret || !crypto.timingSafeEqual(digest(req.headers.authorization), digest(`Bearer ${secret}`))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const t0 = Date.now();
    try {
      // pick up tickets closed directly in Zoho since the last sync
      try { await maybeSync(0); } catch { /* learn from what the table already has */ }
      // the function may run 300 s: stop STARTING tickets at ~200 s so the one
      // in flight can finish
      const budget = Number(process.env.LEARN_CRON_BUDGET_MS) || 200_000;
      const r = await learnPending({ budgetMs: Math.max(0, budget - (Date.now() - t0)), trigger: "cron" });
      res.json({ ok: true, ...r });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ── the PIM's EOS ScoreCard ───────────────────────────────────
  // The PIM (our product app) asks for a week's customer-care totals here, for
  // its Operations scorecard: tickets closed, average resolution, satisfaction.
  // Totals only (server/pim.js). It has no session, so the route sits above the
  // auth gate with a key of its own — PIM_API_KEY, sent as a Bearer token — and
  // FAILS CLOSED: with no key set, nobody can call it.
  //   GET /api/pim/scorecard?ranges=<fromISO>_<toISO>,<fromISO>_<toISO>
  app.get("/api/pim/scorecard", async (req, res) => {
    const key = process.env.PIM_API_KEY;
    // compared as fixed-length digests, so the time taken says nothing about the key
    const digest = (s) => crypto.createHash("sha256").update(String(s || "")).digest();
    if (!key || !crypto.timingSafeEqual(digest(req.headers.authorization), digest(`Bearer ${key}`))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      res.json({ ok: true, ranges: await scorecardTotals(parseRanges(req.query.ranges)) });
    } catch (e) {
      res.status(e.status || 502).json({ ok: false, error: e.message });
    }
  });

  // ── satisfaction survey (PUBLIC — the customer has no login) ──
  // The token in the link is the only credential, so these routes sit above the
  // auth gate and can only ever touch the one survey the token names.

  // MUST stay above /api/survey/:token — otherwise Express matches "metrics"
  // as a token and the dashboard asks for a survey that does not exist.
  app.get("/api/survey/metrics", requireAuth, async (req, res) => {
    try {
      res.json({ metrics: await surveyMetrics(Number(req.query.days) || 90) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get("/api/survey/:token", async (req, res) => {
    try {
      const s = await getSurvey(req.params.token);
      if (!s) return res.status(404).json({ error: "This survey link is not valid." });
      res.json({ survey: s, questions: QUESTIONS });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.post("/api/survey/:token", async (req, res) => {
    try {
      res.json(await answerSurvey(req.params.token, req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // One-click answer straight from the email, then land on the form to finish.
  app.get("/api/survey/:token/quick", async (req, res) => {
    const { q, v } = req.query;
    try {
      await answerSurvey(req.params.token, { [q]: v });
    } catch { /* fall through to the form either way */ }
    res.redirect(`/survey.html?t=${encodeURIComponent(req.params.token)}`);
  });

  // ── Zoho SalesIQ (website chat bot) webhook ────────────────
  // PUBLIC: SalesIQ's Zobot posts each visitor message here and replies with
  // what our AI answers. Protected by a shared token in the URL. The bot
  // "forwards" (hands off to a human operator) whenever the AI escalates.
  app.post("/api/salesiq/webhook", async (req, res) => {
    if (!process.env.SALESIQ_WEBHOOK_TOKEN || req.query.token !== process.env.SALESIQ_WEBHOOK_TOKEN) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const b = req.body || {};
      const handler = b.handler || b.operation || "message";
      const visitor = b.visitor || {};
      const convId =
        visitor.active_conversation_id || b.chat?.id || b.conversation_id || visitor.uuid || visitor.id || "anon";
      // greeting when the bot is triggered (visitor just opened the chat)
      if (handler === "trigger") {
        const name = (visitor.name || "").trim();
        return res.json({
          action: "reply",
          replies: [
            `Hi${name && !/^visitor/i.test(name) ? ` ${name.split(" ")[0]}` : ""}! Welcome to Stylish Customer Care. How can I help you today?`,
          ],
        });
      }
      const text =
        (typeof b.message === "string" ? b.message : b.message?.text) || visitor.question || "";
      const { reply, escalate } = await answerVisitorChat({
        convId: String(convId),
        question: text,
        visitorName: visitor.name,
      });
      res.json({ action: escalate ? "forward" : "reply", replies: [reply] });
    } catch (err) {
      // never leave a visitor hanging — hand off to a human on any failure
      res.json({
        action: "forward",
        replies: ["Let me connect you with our team so they can help you with that."],
      });
    }
  });

  // ── Wix Inbox → app (via a Wix Automation "send HTTP request") ────
  // PUBLIC, token-protected. Configure a Wix Automation: trigger "visitor
  // sends an Inbox message" → action "Send HTTP request" POSTing
  // { name, email, message } here. First message opens a ticket
  // (channel Chat); follow-ups within 24h are appended to that ticket as
  // internal notes (they show inline in the app's thread).
  app.post("/api/wix/inbox-webhook", async (req, res) => {
    if (!process.env.WIX_WEBHOOK_TOKEN || req.query.token !== process.env.WIX_WEBHOOK_TOKEN) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const b = req.body || {};
      // deep-scan helper: find the first string value under any of these keys,
      // wherever Wix nests it ("Entire payload" shapes vary by trigger)
      const dig = (obj, keys, depth = 0) => {
        if (!obj || typeof obj !== "object" || depth > 5) return "";
        for (const [k, v] of Object.entries(obj)) {
          if (keys.some((key) => k.toLowerCase().includes(key)) && typeof v === "string" && v.trim()) return v.trim();
        }
        for (const v of Object.values(obj)) {
          const hit = dig(v, keys, depth + 1);
          if (hit) return hit;
        }
        return "";
      };
      const name = String(b.name || b.contactName || dig(b, ["name"]) || "").trim();
      const email = String(b.email || b.contactEmail || dig(b, ["email"]) || "").trim().toLowerCase();
      const message = String(b.message || b.text || b.body || dig(b, ["message", "text", "content"]) || "").trim();
      if (!message) {
        // stash the raw payload so we can inspect the shape and adapt
        try {
          await supabase.from("app_state").upsert({ key: "wix_last_webhook", value: b, updated_at: new Date().toISOString() });
        } catch { /* debug aid only */ }
        return res.json({ ok: true, skipped: "empty message" });
      }

      // recent open website-chat ticket from this visitor? append instead of duplicating
      let appended = false;
      if (email && supabase) {
        const since = new Date(Date.now() - 24 * 3600000).toISOString();
        const { data } = await supabase
          .from("tickets")
          .select("id,number")
          .eq("customer_email", email)
          .eq("channel", "Chat")
          .not("status", "ilike", "%closed%")
          .gte("modified_time", since)
          .order("modified_time", { ascending: false })
          .limit(1);
        if (data?.length) {
          await addTicketComment(data[0].id, `Website chat — ${name || email || "visitor"}: ${message}`);
          appended = true;
          res.json({ ok: true, appended, ticket: data[0].number });
        }
      }
      if (!appended) {
        const subject = `Website chat: ${message.slice(0, 60)}${message.length > 60 ? "…" : ""}`;
        const ticket = await createTicket({
          subject,
          description: message,
          email: email || undefined,
          name: name || "Website visitor",
          channel: "Chat",
        });
        try { await upsertTickets([ticket], ticketRowExtra(ticket)); } catch { /* next sync adds it */ }
        res.json({ ok: true, created: ticket.number });
      }
    } catch (err) {
      res.status(200).json({ ok: false, error: err.message }); // 200 so Wix doesn't retry-spam
    }
  });

  // ── Odoo Helpdesk → app (an Odoo automation's "Send webhook notification") ──
  // PUBLIC, token-protected. Odoo's webhook action cannot send headers, so the
  // token is in the URL; it is a key of its own (ODOO_WEBHOOK_TOKEN) and FAILS
  // CLOSED: with none set, nobody can call it. The ticket is opened in Zoho, or
  // joins the ticket its subject names (server/odoo.js).
  //   POST /api/odoo/ticket?token=<ODOO_WEBHOOK_TOKEN>
  app.post("/api/odoo/ticket", async (req, res) => {
    const token = process.env.ODOO_WEBHOOK_TOKEN;
    // compared as fixed-length digests, so the time taken says nothing about the token
    const digest = (s) => crypto.createHash("sha256").update(String(s || "")).digest();
    if (!token || !crypto.timingSafeEqual(digest(req.query.token), digest(token))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      res.json({ ok: true, ...(await receiveOdooTicket(req.body)) });
    } catch (e) {
      // the Odoo id and the reason only — never the URL, which carries the token
      console.error(`[odoo] ticket ${Number(req.body?._id) || "?"}: ${e.message}`);
      res.status(e.status || 502).json({ ok: false, error: e.message });
    }
  });

  // Everything below this line needs a valid session.
  app.use("/api", requireAuth);

  app.use("/api/tickets", ticketsRouter);
  app.use("/api/kb", kbRouter);
  app.use("/api/translate", translateRouter);

  // Inbox now reads the FULL synced history from Supabase (server-side filter,
  // search and pagination), not a capped live Zoho fetch. Per-ticket actions
  // (conversation, draft, send, status) still go live to Zoho by id.
  app.get("/api/inbox", async (req, res) => {
    const view = req.query.view || "active";
    const q = req.query.q || "";
    const sort = req.query.sort || "updated";
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(10, Number(req.query.pageSize) || 50));

    // Refresh from Zoho but NEVER let a sync hiccup break the list — the inbox
    // is served entirely from Supabase. A failed sync is a soft warning.
    let syncError = null;
    try { await maybeSync(); } catch (e) { syncError = e.message; }

    // Tickets and counts are fetched independently so one failing never blanks
    // the other (e.g. the status chips must not vanish on a transient error).
    let tickets = [], total = 0;
    let counts = { all: 0, active: 0, closed: 0, byStatus: {} };
    let error = null;
    try {
      // metadata search (fast, local) + content search (finds keywords inside
      // the email bodies) run together when the agent is searching. Each
      // system is asked about the tickets it keeps: Zoho, and Odoo.
      const inText = Boolean(q?.trim()) && page === 1;
      const [local, zohoHits, odooHits] = await Promise.all([
        queryTickets({ view, q, page, pageSize, sort }),
        inText ? searchTicketsContent(q).catch(() => []) : [],
        inText && odooConfigured() ? searchOdooContent(q).then(ticketsOfOdoo).catch(() => []) : [],
      ]);
      tickets = local.tickets;
      total = local.total;
      const contentHits = [...(Array.isArray(zohoHits) ? zohoHits : []), ...odooHits];
      if (contentHits.length) {
        const seen = new Set(tickets.map((t) => t.id));
        // once each: a ticket whose copy is in Zoho can be found by both
        const extras = contentHits.filter((t) => t.id && !seen.has(t.id) && seen.add(t.id));
        tickets = [...tickets, ...extras].sort((a, b) =>
          (a.modifiedTime || "") < (b.modifiedTime || "") ? 1 : -1
        );
        total += extras.length;
      }
    } catch (e) { error = e.message; }
    try { counts = await ticketCounts(); } catch (e) { error = error || e.message; }

    res.json({
      configured: zohoConfigured(),
      tickets, total, page, pageSize, counts,
      fetchedAt: new Date().toISOString(),
      error,
      syncWarning: syncError, // surfaced softly; data still shows
    });
  });

  // Every panel honours ?period= and ?notifications=include, so the whole page
  // answers one window instead of each card having its own (or none).
  app.get("/api/dashboard", async (req, res) => {
    try {
      // Refresh the tickets table in the BACKGROUND. Awaiting it cost 4s on
      // every call, which is what made switching periods feel broken — and the
      // dashboard reads the table, not Zoho, so at worst it is one sync behind.
      maybeSync().catch(() => {});
      const includeNotifications = req.query.notifications === "include";
      const { from, to } = req.query;
      const isCustom = /^\d{4}-\d{2}-\d{2}$/.test(from || "") && /^\d{4}-\d{2}-\d{2}$/.test(to || "");
      if (isCustom && from > to) return res.status(400).json({ error: "from is after to" });

      // Every preset window is computed from ONE read and sent together, so
      // switching period is a local swap in the browser rather than a request.
      // A custom range is the exception: it can't be precomputed.
      const [periods, kb, settings] = await Promise.all([
        isCustom
          ? customPeriod({ from, to, includeNotifications }).then((d) => ({ custom: d }))
          : allPeriods({ includeNotifications }),
        memo("kb-counts", 60_000, () => sourceCounts()).catch(() => ({ total: 0 })),
        memo("settings", 30_000, () => getSettings()).catch(() => ({ targets: null })),
      ]);
      const data = isCustom ? periods.custom : periods[String(req.query.period || "90d")] || periods["90d"];
      // label whatever arrived since the last visit, in the background
      categorizePending({ limit: 60 }).catch(() => {});
      detectPending({ limit: 200 }).catch(() => {});

      // RingCentral calls, aligned to the last 7 buckets of the ticket series
      const tail = data.perDay.slice(-7);
      const callsByDay = ringcentralConfigured()
        ? await memo("calls-7d", 60_000, () => getCallsPerDay({ days: 7 })).catch(() => null)
        : null;
      const callsPerDay = callsByDay ? tail.map((p) => ({ label: p.label, count: callsByDay[p.date] || 0 })) : null;
      const combinedPerDay = callsByDay
        ? tail.map((p) => ({ label: p.label, count: p.count + (callsByDay[p.date] || 0) }))
        : null;

      // Weekly resolution keeps its own fixed 8-week window: it is a trend
      // line, so rescaling it with the period selector would defeat the point.
      const weeksBack = 8;
      const since = new Date(Date.now() - weeksBack * 7 * 86400000).toISOString();
      const { data: resRows } = await supabase
        .from("tickets")
        .select("created_time,closed_time")
        .ilike("status", "%closed%")
        .gte("closed_time", since)
        .not("closed_time", "is", null);

      res.json({
        ...data,
        // every preset window, so the client switches without another request
        periods,
        zoho: zohoConfigured(),
        gemini: geminiConfigured(),
        kbArticles: kb.total,
        callsPerDay,
        combinedPerDay,
        resolutionByWeek: weeklyResolution(resRows || [], weeksBack),
        categoryLabels: CATEGORIES,
        targets: settings?.targets || null,
        surveysEnabled: !!settings?.surveysEnabled,
        lastFetch: new Date().toISOString(),
        error: null,
      });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Which models generate the most spare-part demand, and which come back
  // defective. Counts are TICKETS that named a model, not units sold — the
  // response says how many so the number is never read as a failure rate.
  app.get("/api/metrics/models", async (req, res) => {
    try {
      const days = Number(req.query.days) || 0;
      const [parts, defects] = await Promise.all([
        modelReport({ days, categories: ["parts_warranty"] }),
        modelReport({ days, categories: ["defective", "missing_parts", "packaging"] }),
      ]);
      res.json({ days, parts: parts.slice(0, 12), defects: defects.slice(0, 12) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // New-ticket trend at the granularity the user picked. "custom" takes an
  // explicit from/to; the named periods are rolling windows ending today.
  app.get("/api/metrics/trend", async (req, res) => {
    const period = String(req.query.period || "days");
    const iso = (d) => new Date(d).toISOString().slice(0, 10);
    try {
      let rows, fmt;
      if (period === "custom") {
        const from = String(req.query.from || "");
        const to = String(req.query.to || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
          return res.status(400).json({ error: "custom needs from and to as YYYY-MM-DD" });
        }
        if (from > to) return res.status(400).json({ error: "from is after to" });
        // a long custom range at daily granularity is unreadable as a column
        // chart, so roll it up the way the named periods do
        const days = Math.round((new Date(to) - new Date(from)) / 86400000) + 1;
        if (days > 370) return res.status(400).json({ error: "range is longer than a year" });
        rows = await supabase.rpc("tickets_per_day_range", { start_day: from, end_day: to });
        fmt = { month: "short", day: "numeric" };
      } else if (period === "weeks") {
        rows = await supabase.rpc("tickets_per_week", { num_weeks: Number(req.query.n) || 12 });
        fmt = { month: "short", day: "numeric" };
      } else if (period === "months") {
        rows = await supabase.rpc("tickets_per_month", { num_months: Number(req.query.n) || 12 });
        fmt = { month: "short", year: "2-digit" };
      } else {
        rows = await supabase.rpc("tickets_per_day", { num_days: Number(req.query.n) || 7 });
        fmt = { month: "short", day: "numeric" };
      }
      if (rows.error) throw new Error(rows.error.message);
      res.json({
        period,
        points: (rows.data || []).map((r) => ({
          label: new Date(r.day + "T00:00:00").toLocaleDateString(undefined, fmt),
          date: iso(r.day + "T00:00:00"),
          count: Number(r.count),
        })),
      });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Wix store lookups — customer orders (by email) + product search.
  app.get("/api/wix/orders", async (req, res) => {
    try {
      res.json({ orders: await searchOrdersByEmail(req.query.email || "") });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.get("/api/wix/products", async (req, res) => {
    try {
      res.json({ products: await searchProducts(req.query.q || "") });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Recent inbound calls + voicemails to the line ("who called").
  app.get("/api/ringcentral/recent", async (req, res) => {
    try {
      const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
      const [calls, voicemails] = await Promise.all([
        getRecentCalls({ days }).catch(() => []),
        getRecentVoicemails({ days: Math.max(days, 14) }).catch(() => []),
      ]);
      res.json({ calls, voicemails });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // ── RingCentral: media proxies + actions ──────────────────
  app.get("/api/ringcentral/recording/:id", async (req, res) => {
    try {
      const { buffer, contentType } = await getMedia(recordingPath(req.params.id));
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.send(buffer);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.get("/api/ringcentral/voicemail/:msgId/:attId", async (req, res) => {
    try {
      const { buffer, contentType } = await getMedia(voicemailAudioPath(req.params.msgId, req.params.attId));
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.send(buffer);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.post("/api/ringcentral/sms", async (req, res) => {
    try {
      const { to, text } = req.body;
      if (!to || !text?.trim()) return res.status(400).json({ error: "Missing recipient or text" });
      res.json(await sendSms(to, text.trim()));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.post("/api/ringcentral/ringout", async (req, res) => {
    try {
      const { to, from } = req.body;
      if (!to || !from) return res.status(400).json({ error: "Missing numbers" });
      res.json(await ringOut(to, from));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // ShipStation — look up a shipment/order by number (any channel). The caller
  // passes who the ticket is from so we can tell apart same-numbered orders
  // that belong to different brands (Sinks Direct vs Stylish share numbering).
  app.get("/api/shipstation/order", async (req, res) => {
    try {
      const split = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
      const who = { emails: split(req.query.emails), names: split(req.query.names) };
      res.json({ orders: await lookupOrder(req.query.number || "", who) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Wayfair — recent PO volume + cancellations for the dashboard.
  app.get("/api/wayfair/cancellations", async (req, res) => {
    try {
      const days = Math.min(30, Math.max(3, Number(req.query.days) || 14));
      res.json({ days, ...(await getRecentCancellations({ days })) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // ── Best Buy Marketplace (Mirakl) customer messages ────────
  app.get("/api/bestbuy/threads", async (req, res) => {
    try {
      res.json({ threads: await listThreads({ limit: Math.min(50, Number(req.query.limit) || 30) }) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.get("/api/bestbuy/threads/:id", async (req, res) => {
    try {
      res.json(await getThread(req.params.id));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.post("/api/bestbuy/threads/:id/draft", async (req, res) => {
    try {
      res.json(await draftThreadReply(req.params.id));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
  app.post("/api/bestbuy/threads/:id/reply", async (req, res) => {
    try {
      res.json(await replyToThread(req.params.id, req.body?.text));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Walmart — look up order(s) by purchase/customer order number.
  app.get("/api/walmart/orders", async (req, res) => {
    try {
      const nums = String(req.query.numbers || req.query.number || "").split(",");
      res.json({ orders: await lookupWalmartOrders(nums) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Wix Inbox — send a reply INTO the website chat by the visitor's email.
  app.post("/api/wix/chat", async (req, res) => {
    try {
      const { email, text } = req.body;
      res.json(await sendChatMessage(email, text));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Wayfair — look up dropship PO(s) by number.
  app.get("/api/wayfair/po", async (req, res) => {
    try {
      const nums = String(req.query.numbers || req.query.number || "").split(",");
      res.json({ pos: await lookupWayfairPos(nums) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Reply templates (the team's Zoho templates, already in the KB) — for the
  // copy/paste panel in the inbox.
  app.get("/api/templates", async (_req, res) => {
    try {
      const { data, error } = await supabase
        .from("kb_articles")
        .select("id,title,body")
        .eq("source", "zoho-template")
        .order("title");
      if (error) throw new Error(error.message);
      res.json({ templates: data || [] });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Avg resolution for a selectable window: all | 30d | 90d | year:2026 …
  app.get("/api/metrics/resolution", async (req, res) => {
    try {
      const p = String(req.query.period || "all");
      let from = null, to = null;
      if (/^\d+d$/.test(p)) from = new Date(Date.now() - parseInt(p, 10) * 86400000);
      else if (/^year:\d{4}$/.test(p)) {
        const y = parseInt(p.slice(5), 10);
        from = new Date(Date.UTC(y, 0, 1));
        to = new Date(Date.UTC(y + 1, 0, 1));
      }
      let sum = 0, n = 0;
      for (let off = 0; ; off += 1000) {
        let q = supabase
          .from("tickets")
          .select("created_time,closed_time")
          .ilike("status", "%closed%")
          .not("closed_time", "is", null)
          .range(off, off + 999);
        if (from) q = q.gte("closed_time", from.toISOString());
        if (to) q = q.lt("closed_time", to.toISOString());
        const { data, error } = await q;
        if (error) throw new Error(error.message);
        for (const r of data || []) {
          const ms = businessMs(r.created_time, r.closed_time);
          if (ms != null) { sum += ms; n++; }
        }
        if (!data || data.length < 1000) break;
      }
      res.json({ period: p, avgMs: n ? Math.round(sum / n) : null, count: n });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get("/api/feedback/metrics", async (req, res) => {
    try {
      const days = Math.min(365, Math.max(7, Number(req.query.days) || 90));
      res.json(await feedbackMetrics(days));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get("/api/dropbox/manuals", async (_req, res) => {
    try {
      res.json(await listManuals());
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  return app;
}
