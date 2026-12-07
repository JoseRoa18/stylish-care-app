// server/spam.js
// Mail no agent should spend time on: cold sales pitches, bulk requests for
// quotation, phishing. Zoho Desk used to keep it out of the inbox — about half
// of what reaches the care address — and a ticket that is kept in Odoo
// (ODOO_DESK) never passes through Zoho, so Care has to tell by itself.
//
// One mistake matters far more than the other: junk that reaches an agent
// costs a click, a customer filed as junk is a customer nobody answers. So
// everything here leans the same way —
//   · a sender we work with is never even asked about;
//   · neither is a message too short to judge ("Did you get my mail?" is how
//     a customer follows up, and how the model was once fooled);
//   · the model is told to say "not junk" whenever it is unsure;
//   · when the model cannot be asked, or answers nonsense, it is not junk;
//   · and what IS filed as junk stays in Care under its own status
//     (SPAM_STATUS), one click from being put back (odoo.js).

const { GEMINI_API_KEY } = process.env;
const MODEL = process.env.GEMINI_FLASH_MODEL || "gemini-2.5-flash";

/** The status a ticket judged to be junk is given: closed, with a chip of its own in the inbox. */
export const SPAM_STATUS = "Closed Spam";

// Who we work with, and ourselves: their mail is never junk, automated or not.
const TRUSTED = [
  "stylishkb.com", "sinksdirect.ca", "sinksdirectusa.com",
  "wayfair.com", "walmart.com", "walmart.ca", "lowes.com", "lowes.ca", "homedepot.com", "homedepot.ca",
  "rona.ca", "bestbuy.com", "bestbuy.ca", "amazon.com", "amazon.ca",
  "rithum.com", "commercehub.com", "bazaarvoice.com", "wix.com",
];

export function trustedSender(email) {
  const domain = String(email || "").toLowerCase().split("@")[1] || "";
  return TRUSTED.some((d) => domain === d || domain.endsWith(`.${d}`));
}

// A message with less text than this is not judged at all.
const TOO_SHORT = 60;

export function spamFilterReady() {
  return Boolean(GEMINI_API_KEY);
}

const PROMPT = `You screen the email that reaches the customer-care inbox of Stylish International Inc. (kitchen & bath sinks, faucets and their accessories; brands STYLISH and Sinks Direct), sold direct and through marketplaces (Amazon, Wayfair, Home Depot, RONA, Lowe's, Best Buy, Walmart).

Decide whether ONE email is JUNK: mail that no customer-care agent should spend time on.

JUNK is only this:
- a cold sales pitch: a company offering ITS services or goods to us (freight and shipping rates, SEO, marketing, web design, factories and suppliers looking for buyers, funding, loans, capital, staffing, software)
- a bulk request for quotation, bid, tender or "urgent supply" for goods we do not make (pumps, chemicals, industrial equipment, general merchandise), or a generic "send us your catalogue and price list" with no product of ours named
- phishing and scams: fake shared files, fake invitations to a team or project, payroll or employee-record notices, legal or police threats, rewards, inheritances, gift cards
- newsletters, promotions, alerts and listings that have nothing to do with our orders or products

NOT junk, however automated or badly written it looks:
- anything from or about a customer, an order, a return, a delivery, a product of ours, a spare part, a warranty, a review, an invoice or a payment
- anything from a marketplace, retailer, carrier or supplier we work with, their automated notices included
- a form or chat submitted on one of our own websites
- a real person or business wanting to buy, quote or specify OUR products
- an answer to something we sent
- a short message that says too little to tell ("did you get my email?", "any update?", "hello"): that is how customers follow up

Never call an email junk because of where it comes from (an unfamiliar name, country or domain): judge only what it says.
When you are not sure, it is NOT junk: a real customer filed as junk is far worse than junk reaching an agent.`;

const SCHEMA = {
  type: "object",
  properties: {
    junk: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["junk", "reason"],
};

async function askGemini({ subject, from, text }) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: PROMPT }] },
      contents: [{ role: "user", parts: [{ text: `from: ${from || "(unknown)"}\nsubject: ${subject || "(none)"}\nmessage: ${text || "(empty)"}` }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 256, responseMimeType: "application/json", responseSchema: SCHEMA, thinkingConfig: { thinkingBudget: 0 } },
    }),
    signal: AbortSignal.timeout(12_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini spam check error (${res.status}): ${data?.error?.message || "unknown"}`);
  return JSON.parse((data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(""));
}

/**
 * Is this email junk? → { spam, reason }. `ask` is the model (the tests pass
 * their own). Never throws: whatever goes wrong, the email is not junk.
 */
export async function judgeSpam({ subject, name, email, text }, { ask = spamFilterReady() ? askGemini : null } = {}) {
  if (trustedSender(email)) return { spam: false, reason: "a sender we work with" };
  const body = String(text || "").replace(/\s+/g, " ").trim();
  if (body.length < TOO_SHORT) return { spam: false, reason: "too short to judge" };
  if (!ask) return { spam: false, reason: "no model to ask" };
  try {
    const said = await ask({
      subject: String(subject || "").slice(0, 200),
      from: [name, email && `<${email}>`].filter(Boolean).join(" "),
      text: body.slice(0, 1500),
    });
    // only a plain "true" files anything as junk
    return { spam: said?.junk === true, reason: String(said?.reason || "").slice(0, 200) };
  } catch (e) {
    return { spam: false, reason: `not checked: ${e.message}` };
  }
}
