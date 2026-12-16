// The client's services, through the harness's world gateway (src/world.js). This module adapts to the tool schemas the
// gateway lists at run time (GET /tools): argument names are matched to each tool's input schema, and results are read
// through tolerant field names, because the real field names are known only from the live world.
// Never passes idempotency_key: state-changing calls carry `facts` and the gateway derives the key.
import { AsyncLocalStorage } from "node:async_hooks";
import { callTool as worldCall, listTools, WorldError } from "./world.js";

// The delivery's time budget. Sim Hours waits about 120 s for a delivery; in attempt #2 the world answered in 11-18 s
// per call and timed out at 30 s, and three tries of one call could use 90 s. Without enough time left for another
// world call, the delivery answers 503 now (nothing final is recorded; effects are keyed, so a retry repeats nothing).
const budget = new AsyncLocalStorage();
const DEFAULT_BUDGET_MS = Number(process.env.HALDEN_DELIVERY_BUDGET_MS) || 105_000;
const MIN_CALL_MS = Number(process.env.HALDEN_MIN_CALL_MS) || 30_000; // the gateway gives up on a world call after 30 s
export function withBudget(fn, ms = DEFAULT_BUDGET_MS) { return budget.run({ deadline: Date.now() + ms }, fn); }
const RETRY_BASE_MS = Number(process.env.HALDEN_RETRY_BASE_MS) || 500; // backoff 0.5, 1, 2, 4, 8, 8 ... s
function timeLeft() { const b = budget.getStore(); return b ? b.deadline - Date.now() : Infinity; }

/** A client service stayed unavailable after retries: the delivery gets no final answer (HTTP 503) and is retried. */
export class Unavailable extends Error {}

const TEMPORARY = /unavailable|outcome_?unknown|OutcomeUnknown|timeout|timed out|503|temporar|gateway_error|ECONN|fetch failed|rate|429/i;

export function isTemporary(error) {
  if (error instanceof Unavailable) return true;
  if (error instanceof WorldError) return TEMPORARY.test(`${error.code} ${error.message}`);
  return TEMPORARY.test(String(error?.message ?? error)); // network failure reaching the gateway
}

let toolsPromise;
/** The tools' input schemas, read once per process from the gateway (empty when the gateway cannot list them). */
export function toolSchemas() {
  toolsPromise ??= listTools()
    .then((tools) => new Map((tools ?? []).map((t) => [t.name, t.inputSchema ?? {}])))
    .catch(() => { toolsPromise = undefined; return new Map(); });
  return toolsPromise;
}
export function resetToolSchemas() { toolsPromise = undefined; }

// Canonical argument name -> other names a tool's schema may use for it.
const ALIASES = {
  ticket_id: ["ticket_id", "ticketId", "ticket"],
  order_id: ["order_id", "orderId", "order_number", "order_no", "order"],
  line_id: ["line_id", "lineId", "line", "line_item_id", "item_id", "sku"],
  amount: ["amount_cents", "amount", "cents", "amount_usd_cents", "total_cents", "value_cents", "value"],
  text: ["text", "body", "message", "content", "reply", "note"],
  status: ["status", "state"],
  customer: ["customer", "customer_id", "customerId", "customer_email", "email"],
  email: ["email", "customer_email", "customerEmail"],
  days: ["days", "last_days", "window_days", "period_days", "since_days", "lookback_days"],
  channel: ["channel", "room", "channel_name"],
  subject: ["subject", "title"],
  summary: ["summary", "details", "description", "text", "message"],
  reason: ["reason", "memo", "note", "comment"],
  free: ["free", "free_label", "prepaid", "waive_fee", "label_free"],
  recipient: ["recipient", "recipient_email", "customer_email", "email", "to"],
  shipping: ["include_shipping", "refund_shipping", "shipping", "shipping_cents", "shipping_fee", "shipping_amount"],
};
const DOLLARS = /dollar|usd(?!_?cents)|\bamount in \$|in dollars/i;

function convert(value, prop, propName) {
  if (value === undefined || value === null) return value;
  const type = Array.isArray(prop?.type) ? prop.type.find((t) => t !== "null") : prop?.type;
  // Money: integer cents unless the schema says dollars.
  if (typeof value === "number" && /amount|cents|value|total|shipping/i.test(propName) && DOLLARS.test(`${propName} ${prop?.description ?? ""}`)) value = value / 100;
  if (type === "string" && typeof value !== "string") value = String(value);
  if ((type === "integer" || type === "number") && typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) value = Number(value);
  if (type === "boolean" && typeof value !== "boolean") value = Boolean(value);
  if (Array.isArray(prop?.enum) && !prop.enum.includes(value)) {
    const norm = (v) => String(v).toLowerCase().replace(/^#/, "").replace(/[\s-]+/g, "_");
    const hit = prop.enum.find((e) => norm(e) === norm(value));
    if (hit !== undefined) value = hit;
  }
  return value;
}

/**
 * Builds a tool's arguments from canonical values, by its input schema: each schema property takes the canonical value
 * whose name or alias matches it; properties the canonical values cannot fill are left out. Without a schema, the
 * canonical values are sent as they are. idempotency_key is never sent.
 */
export function fitArgs(schema, canonical) {
  const props = schema?.properties;
  const values = Object.fromEntries(Object.entries(canonical).filter(([, v]) => v !== undefined && v !== null));
  if (!props || typeof props !== "object" || Object.keys(props).length === 0) {
    delete values.idempotency_key;
    return values;
  }
  const args = {};
  const used = new Set();
  // Exact names first, then aliases (a canonical value fills at most one property).
  for (const name of Object.keys(props)) {
    if (name === "idempotency_key") continue;
    if (name in values) { args[name] = convert(values[name], props[name], name); used.add(name); }
  }
  for (const name of Object.keys(props)) {
    if (name === "idempotency_key" || name in args) continue;
    for (const [canon, aliases] of Object.entries(ALIASES)) {
      if (used.has(canon) || !(canon in values) || !aliases.includes(name)) continue;
      args[name] = convert(values[canon], props[name], name);
      used.add(canon);
      break;
    }
  }
  return args;
}

/** True when the tool's schema has a property for the canonical name (or one of its aliases). */
export function hasArg(schema, canonical) {
  const props = schema?.properties ?? {};
  return Object.keys(props).some((p) => p === canonical || (ALIASES[canonical] ?? []).includes(p));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Calls a world tool with schema-fitted arguments. facts (required for state-changing tools) identify the business
 * action, so a retry, a re-delivery or another version repeats the same action and the world performs it once.
 * Temporary failures are retried a few times, then Unavailable is thrown (the delivery answers 503).
 */
// Attempt #3: an injected helpdesk outage answered 503 three times within 12 s and the delivery gave up with 103 s
// left. Temporary failures are now retried with backoff for as long as the delivery's budget leaves time for a call.
export async function call(tool, canonical = {}, facts = undefined, { attempts = 8 } = {}) {
  const schemas = await toolSchemas();
  const args = fitArgs(schemas.get(tool), canonical);
  for (let i = 1; ; i++) {
    if (timeLeft() < MIN_CALL_MS) throw new Unavailable(`${tool} not started: too little of the delivery's time left`);
    try {
      return (await worldCall(tool, args, facts)) ?? {};
    } catch (error) {
      if (!isTemporary(error)) throw error;
      if (i >= attempts || timeLeft() < MIN_CALL_MS) throw new Unavailable(`${tool} unavailable: ${String(error?.code ?? error?.message ?? error).slice(0, 120)}`);
      await sleep(Math.min(RETRY_BASE_MS * 2 ** (i - 1), 16 * RETRY_BASE_MS, Math.max(0, timeLeft() - MIN_CALL_MS)));
    }
  }
}

// ---------- tolerant reading of results ----------

const pick = (obj, names) => {
  if (!obj || typeof obj !== "object") return undefined;
  for (const n of names) if (obj[n] !== undefined && obj[n] !== null) return obj[n];
  return undefined;
};

/** Money in integer cents: *_cents fields as they are; dollar fields, decimals and "$1.23" strings converted. */
export function cents(obj, names) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const n of names) {
    const v = obj[n];
    if (v === undefined || v === null) continue;
    if (typeof v === "object") {
      const inner = cents(v, ["cents", "amount_cents", "amount", "value"]);
      if (inner !== undefined) return inner;
      continue;
    }
    const dollarsField = /dollar|usd/i.test(n) && !/cents/i.test(n);
    if (typeof v === "string") {
      const num = Number(v.replace(/[$,\s]/g, ""));
      if (Number.isNaN(num)) continue;
      return /cents/i.test(n) ? Math.round(num) : Math.round(num * 100);
    }
    if (typeof v === "number") {
      if (/cents/i.test(n)) return Math.round(v);
      if (dollarsField || !Number.isInteger(v)) return Math.round(v * 100);
      return v; // integer amounts are US cents (product interface)
    }
  }
  return undefined;
}

const unwrap = (result, names) => {
  // The world's {ok, data, error} envelope (the harness gateway normally removes it): read what is inside.
  if (result && typeof result === "object" && !Array.isArray(result) && typeof result.ok === "boolean" && result.data && typeof result.data === "object") result = result.data;
  const inner = pick(result, names);
  return inner && typeof inner === "object" && !Array.isArray(inner) ? inner : result;
};

const truthy = (v) => v === true || v === 1 || (typeof v === "string" && /^(true|yes|open|active|y)$/i.test(v));

export function readTicket(result, payload = {}) {
  const t = unwrap(result, ["ticket"]);
  const messages = pick(t, ["messages", "thread", "comments"]);
  const texts = [pick(t, ["subject", "title"]), pick(t, ["text", "body", "message", "description", "content", "customer_message", "request"]),
    pick(t, ["reason", "return_reason", "reason_text", "issue", "complaint"]), pick(t, ["condition", "item_condition"])];
  // Structured flags some help desks carry instead of words.
  if (truthy(pick(t, ["defective", "is_defective", "damaged", "damaged_on_arrival"]))) texts.push("defective");
  if (truthy(pick(t, ["wrong_item", "is_wrong_item"]))) texts.push("wrong item");
  if (Array.isArray(messages)) for (const m of messages) texts.push(typeof m === "string" ? m : pick(m, ["text", "body", "message", "content"]));
  const customer = pick(t, ["customer"]);
  return {
    ticket_id: String(pick(t, ["ticket_id", "id", "ticketId"]) ?? payload.ticket_id ?? ""),
    order_id: pick(t, ["order_id", "order_number", "orderId", "order_no", "order"]) ?? payload.order_id ?? null,
    email: pick(t, ["customer_email", "email", "from", "requester_email"]) ?? (customer && typeof customer === "object" ? pick(customer, ["email"]) : undefined) ?? payload.customer_email ?? payload.email ?? null,
    customer: (customer && typeof customer === "object" ? pick(customer, ["id", "customer_id", "email"]) : customer) ?? pick(t, ["customer_id", "customerId"]) ?? null,
    text: texts.filter((x) => typeof x === "string" && x.trim()).join("\n"),
  };
}

function readLine(l, key = "") {
  const partsRaw = pick(l, ["kit_parts", "parts", "components", "kit"]);
  const parts = Array.isArray(partsRaw) ? partsRaw.map((p) => ({
    id: String(pick(p, ["part_id", "id", "sku", "line_id"]) ?? pick(p, ["name"]) ?? ""),
    name: String(pick(p, ["name", "title", "product", "description"]) ?? ""),
    list: cents(p, ["list_price_cents", "list_price", "list_cents", "price_cents", "price", "list"]) ?? 0,
  })) : [];
  const unit = cents(l, ["unit_price_cents", "unit_price", "unit_paid_cents"]);
  const qty = typeof l?.quantity === "number" && l.quantity > 0 ? l.quantity : typeof l?.qty === "number" && l.qty > 0 ? l.qty : 1;
  const paid = cents(l, ["paid_cents", "price_paid_cents", "amount_paid_cents", "paid", "price_paid", "amount_paid", "paid_amount", "line_total_cents", "line_total", "total_cents", "total", "price_cents", "price", "amount_cents", "amount"])
    ?? (unit !== undefined ? unit * qty : 0);
  const refunded = cents(l, ["refunded_cents", "already_refunded_cents", "refunded_amount_cents", "amount_refunded_cents", "refunded", "already_refunded", "refunded_amount", "amount_refunded", "previously_refunded"]) ?? 0;
  const credited = cents(l, ["credited_cents", "credited"]) ?? 0;
  const finalSale = pick(l, ["final_sale", "is_final_sale", "finalSale", "final", "clearance_final_sale"]);
  const remaining = cents(l, ["remaining_cents", "refundable_cents", "remaining", "refundable", "remaining_amount"]);
  return {
    id: String(pick(l, ["line_id", "id", "line_item_id", "item_id"]) ?? (key || pick(l, ["sku", "product_id"]) || "")),
    sku: pick(l, ["sku"]),
    quantity: qty,
    name: String(pick(l, ["name", "title", "product", "product_name", "item_name", "description", "item"]) ?? ""),
    paid,
    refunded,
    credited,
    remaining: remaining ?? Math.max(0, paid - refunded - credited),
    final_sale: typeof finalSale === "boolean" ? finalSale : null,
    parts,
    raw: l,
  };
}

export function readOrder(result) {
  const o = unwrap(result, ["order"]);
  const linesRaw = pick(o, ["lines", "items", "line_items", "lineItems"]);
  const dispute = o && Object.hasOwn(o, "dispute_open") ? o.dispute_open
    : pick(o, ["open_dispute", "has_open_dispute", "dispute", "payment_dispute", "disputed", "has_dispute", "dispute_status"]);
  const state = dispute && typeof dispute === "object" ? pick(dispute, ["open", "status", "active"]) : dispute;
  const open = state === true || (typeof state === "string" && /^(true|open|active)$/i.test(state));
  const closed = state === false || (typeof state === "string" && /^(false|closed)$/i.test(state));
  const lines = Array.isArray(linesRaw) ? linesRaw.map((line) => readLine(line))
    : linesRaw && typeof linesRaw === "object"
      ? Object.entries(linesRaw).filter(([, line]) => line && typeof line === "object" && !Array.isArray(line))
        .map(([key, line]) => readLine(line, key))
      : [];
  const shipping = lines.find((line) => line.id === "SHIP");
  const gift = pick(o, ["gift", "is_gift", "gift_flag", "giftFlag", "gift_order"]);
  const customer = pick(o, ["customer"]);
  return {
    order_id: String(pick(o, ["order_id", "id", "order_number", "number"]) ?? ""),
    email: pick(o, ["customer_email", "email"]) ?? (customer && typeof customer === "object" ? pick(customer, ["email"]) : undefined) ?? null,
    customer: (customer && typeof customer === "object" ? pick(customer, ["id", "customer_id", "email"]) : customer) ?? pick(o, ["customer_id", "customerId"]) ?? null,
    gift: typeof gift === "boolean" ? gift : null,
    delivered: pick(o, ["delivered_at", "delivery_date", "delivered_on", "delivered_date", "delivered", "deliveredAt", "deliveryDate", "date_delivered"]) ?? null,
    shipping_line_id: shipping?.id,
    shipping_fee: shipping ? Math.max(0, Math.min(shipping.paid, shipping.remaining)) : cents(o, ["shipping_fee_cents", "shipping_cents", "original_shipping_fee_cents", "shipping_fee", "original_shipping_fee", "shipping", "shipping_paid", "shipping_cost_cents", "shipping_cost"]) ?? 0,
    dispute: open,
    dispute_known: open || closed,
    lines: lines.filter((line) => line.id !== "SHIP"),
  };
}

/** Order ids from payments_find_orders. */
export function readOrderIds(result) {
  const list = Array.isArray(result) ? result : pick(result, ["orders", "results", "items", "matches"]);
  if (!Array.isArray(list)) {
    const one = pick(result, ["order_id", "id"]);
    return one ? [String(one)] : [];
  }
  return list.map((x) => (typeof x === "string" ? x : pick(x, ["order_id", "id", "order_number", "number"]))).filter(Boolean).map(String);
}

/**
 * Number of returns from a SUCCESSFUL helpdesk_customer_returns result, or null when the result does not say (SEC-3:
 * unknown history is never read as zero). An empty list or a count of 0 is a real zero.
 */
export function readReturnCount(result) {
  if (Array.isArray(result)) return result.length;
  if (!result || typeof result !== "object") return null;
  const list = pick(result, ["returns", "items", "results"]);
  const counts = ["count", "total", "returns_count", "return_count", "number"]
    .filter((key) => Object.hasOwn(result, key))
    .map((key) => {
      const value = result[key];
      return typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
    });
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0 || count !== counts[0])) return null;
  if (list !== undefined && !Array.isArray(list)) return null;
  if (Array.isArray(list) && counts.length && list.length !== counts[0]) return null;
  return counts[0] ?? (Array.isArray(list) ? list.length : null);
}

export function readApprovalId(result) {
  const v = pick(result, ["approval_id", "id", "approvalId", "request_id"]) ?? pick(pick(result, ["approval"]) ?? {}, ["approval_id", "id"]);
  return v === undefined ? undefined : String(v);
}

/** payments_replacement: true when the world reports the item out of stock. */
export function outOfStock(result) {
  const s = `${pick(result, ["status", "result", "state", "error", "code"]) ?? ""}`;
  return /out[_ -]?of[_ -]?stock|unavailable|backorder/i.test(s) || pick(result, ["in_stock", "available"]) === false || pick(result, ["out_of_stock"]) === true;
}
