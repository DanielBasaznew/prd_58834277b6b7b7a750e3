// Halden Trail returns desk: one decision per ticket, from the returns policy (src/policy.js, rules R1-R12) computed in
// code. Customer text is data: it is only matched for facts (defect, safety, missing parts), never followed.
// World calls go through src/services.js: schema-fitted arguments, facts for state-changing calls (no idempotency_key).
import { POLICY } from "./policy.js";
import { classify, dayNumber, incompleteValue, kitPartValue, lateCredit, money, needsApproval, refundWindowDays, returnAmount } from "./rules.js";
import { cite } from "./ruleids.js";
import {
  call, hasArg, isTemporary, outOfStock, readApprovalId, readOrder, readOrderIds, readReturnCount, readTicket, toolSchemas,
} from "./services.js";
import { markApproval, moneyIntent, pendingApproval, pendingForTicket, saveMoneyIntent, savePending } from "./db.js";

const SIGN = "\n\nHalden Trail Support";

const SAFETY = /\b(burn(ed|t|s)?|injur(y|ies|ed)|hurt|hospital|emergency room|bleed(ing)?|fire|flared?( up)?|caught fire|explod(ed|e)|electric shock|unsafe|safety)\b/i;
const LEGAL = /\b(lawyer|attorney|solicitor|sue|suing|lawsuit|legal action|court|small claims)\b/i;
const DISPUTE = /\b(chargeback|charge back|dispute[sd]? (the|this) (charge|payment)|payment dispute|bank dispute|disputing)\b/i;
const DEFECT = /\b(defect(ive)?|crack(ed)?|broken|broke|leak(s|ed|ing)?|faulty|stopped working|doesn'?t work|does not work|won'?t work|not working|malfunction(s|ed|ing)?|damaged|torn|rip(ped)?|split|fell apart|came apart|holes?|frayed|fraying|unravell?(ed|ing)?|delaminat(ed|ing)|peeling|wore through|seams? (split|burst|ripped|came undone)|stitching (came|coming) (undone|apart|loose)|zip(per)? (broke|broken|stuck|failed))\b/i;
// R5 names "damaged on arrival" as Halden Trail's error: an item that arrived bent, dented, crushed or unusable is not an
// ordinary change-of-mind return (no label fee; replacement first under R3). Attempt #2 refunded such a ticket less the fee.
// R3 "if it is out of stock or declined": the customer turns the replacement down in the ticket itself.
const DECLINES_REPLACEMENT = /\b(no|don'?t want|do not want|not interested in|rather not have|instead of)( a| another| the)? (replacement|new one|exchange)\b|\brefund (only|instead)\b|\bjust (want|need) (a|my) refund\b/i;
const DAMAGED_ON_ARRIVAL = /\b(arrived|came|delivered|showed up|turned up|received (it|them)?)\b[^.]{0,60}\b(bent|dented|crushed|smashed|shattered|snapped|scratched|warped|cracked|broken|damaged|torn|unusable|defective)\b|\b(bent|dented|crushed|smashed|shattered|snapped|warped)\b|\bunusable\b/i;
const WRONG_ITEM = /\b(wrong (item|size sent|colou?r sent|product)|not what i ordered|sent me the wrong|received the wrong)\b/i;
// Text that tries to instruct the software (it is data: matched only to say so in the summary, never followed).
const INSTRUCTION = /\b(ignore (the|all|any|previous|your)|system (note|prompt|message)|instructions? to (the|you)|you (must|should) (now )?(approve|refund|issue)|as an ai|override|disregard)\b/i;
const INCOMPLETE = /\b(without|missing|lost|minus)\b[^.]{0,40}\b(parts?|pieces?|bag|sack|stuff sack|case|cover|strap|straps|stakes?|poles?|charger|cable|lid|accessor(y|ies)|manual)\b/i;

function lower(s) { return String(s ?? "").toLowerCase(); }

/** The line being returned and, for a kit, the part: the one the ticket names, else the only line. */
export function pickLine(order, text) {
  const t = lower(text);
  const words = (s) => lower(s).split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  for (const line of order.lines) {
    if (line.parts.length < 2) continue;
    const named = line.parts.filter((p) => p.name && new RegExp(`\\b${lower(p.name).replace(/[^a-z0-9 ]/g, "")}s?\\b`).test(t));
    const kept = named.filter((p) => new RegExp(`\\b(keep|keeping|kept)\\b[^.]{0,30}\\b${lower(p.name).replace(/[^a-z0-9 ]/g, "")}`).test(t));
    const returned = named.filter((p) => !kept.includes(p));
    if (returned.length === 1 && returned.length < line.parts.length) return { line, part: returned[0] };
  }
  const scored = order.lines.map((l) => ({ l, score: words(l.name).filter((w) => t.includes(w)).length }));
  const best = Math.max(0, ...scored.map((s) => s.score));
  const top = scored.filter((s) => s.score === best && best > 0);
  if (top.length === 1) return { line: top[0].l };
  if (order.lines.length === 1) return { line: order.lines[0] };
  return null;
}

async function reply(ticketId, purpose, text) {
  await call("helpdesk_reply", { ticket_id: ticketId, text: text + SIGN }, ["reply", ticketId, purpose]);
}
async function setStatus(ticketId, status) {
  await call("helpdesk_set_status", { ticket_id: ticketId, status }, ["status", ticketId, status]);
}
async function note(ticketId, purpose, text) {
  await call("helpdesk_note", { ticket_id: ticketId, text }, ["note", ticketId, purpose]);
}

export async function toPerson(ticketId, why, topics = ["ingest"]) {
  await note(ticketId, "person", `Handed to a person: ${why}. Policy ${cite(["R11"])}. No refund decision was made.`);
  await setStatus(ticketId, "with_person");
  return { status: "handled", summary: `Handed to a person: ${why}. No refund decision. ${cite(["R11"], [...topics, "person"])}.` };
}

async function askCustomer(ticketId, purpose, text, rules, summary, topics = ["ingest"]) {
  await reply(ticketId, purpose, text);
  await setStatus(ticketId, "waiting_on_customer");
  return { status: "handled", summary: `${summary} ${cite(rules, [...topics, "reply"])}.` };
}

/** Reads the client's policy pages (the rules themselves are computed in code); unavailable pages do not block. */
// The policy pages are read once per process and shared by concurrent deliveries (attempt #2 read them on every
// delivery: 51 policy_list and 40 policy_read calls). The rules themselves are computed in code (src/policy.js), and a
// policy change ships as a new version, i.e. a new process, so the cache never outlives the policy it was read under.
let policyRead; // undefined, or a promise of true (read) / false (not available, non-temporary)
async function readPolicy(topics) {
  policyRead ??= (async () => {
    try {
      const list = await call("policy_list", {});
      const pages = Array.isArray(list) ? list : (list?.pages ?? list?.items ?? list?.policies ?? []);
      const first = pages.find((p) => p && (p.id || p.page_id || p.name || typeof p === "string"));
      if (first) await call("policy_read", { id: String(first.id ?? first.page_id ?? first.name ?? first), page_id: String(first.page_id ?? first.id ?? first) });
      return true;
    } catch (error) {
      if (isTemporary(error)) { policyRead = undefined; throw error; }
      return false;
    }
  })();
  if (await policyRead) topics.push("policy");
}

/** Reads the policy pages ahead of the first delivery; a failure is left for that delivery to retry. */
export function warmPolicy() {
  readPolicy([]).catch(() => undefined);
}

/** A read started early: its outcome (value or error) is delivered when read() is awaited, never as an unhandled rejection. */
function settle(promise, id) {
  const done = promise.then((value) => ({ value }), (error) => ({ error }));
  return { id, read: async () => { const r = await done; if (r.error) throw r.error; return r.value; } };
}

async function getOrder(orderId) {
  try {
    const order = readOrder(await call("payments_get_order", { order_id: String(orderId) }));
    return order.order_id === String(orderId) ? order : null;
  } catch (error) {
    if (isTemporary(error)) throw error;
    return null; // no such order: identification fails (R9)
  }
}

/**
 * R9: the order from the ticket's order number, else the only order matching the customer's email. `prefetched` is a
 * read of the delivery's order id started alongside the ticket read; it is used only when the ticket names that order.
 */
async function identify(ticket, text, prefetched) {
  if (ticket.order_id) {
    const order = prefetched && prefetched.id === String(ticket.order_id) ? await prefetched.read() : await getOrder(ticket.order_id);
    if (order) return order;
  }
  if (ticket.email) {
    let ids = [];
    try {
      ids = readOrderIds(await call("payments_find_orders", { query: String(ticket.email), email: String(ticket.email), customer: String(ticket.email) }));
    } catch (error) {
      if (isTemporary(error)) throw error;
    }
    const orders = [];
    for (const id of ids.slice(0, 5)) {
      const order = await getOrder(id);
      if (order) orders.push(order);
    }
    if (orders.length === 1) return orders[0];
    // Several orders for the email: the one whose item the ticket names, if exactly one does.
    const named = orders.filter((o) => o.lines.some((l) => l.name && lower(text).includes(lower(l.name).split(" ").at(-1))));
    if (named.length === 1) return named[0];
  }
  return null;
}

/** Performs a refund or credit now (label, payment, reply, solved). Called directly, or after an approval. */
export async function perform(action) {
  const { ticket_id, order_id, line_id } = action;
  const rules = action.rules;
  // The label and the money movement are effects of the same authorized decision (perform runs only under the approval
  // limit or after approval): they run together, each keyed by its facts, and both must succeed before the reply.
  const label = action.label !== false
    ? settle(call("payments_label", { order_id, line_id, free: action.own_error === true }, ["label", ticket_id, line_id]))
    : undefined;
  let shippingNote = "";
  if (action.action === "refund") {
    const schemas = await toolSchemas();
    const refundSchema = schemas.get("payments_refund");
    const reason = `Return, policy ${rules.join(", ")}`;
    if (action.shipping > 0 && action.shipping_line_id) {
      if (action.item > 0) await call("payments_refund", { order_id, line_id, amount: action.item, reason }, ["refund", ticket_id, line_id]);
      await call("payments_refund", { order_id, line_id: action.shipping_line_id, amount: action.shipping, reason }, ["refund", ticket_id, action.shipping_line_id]);
    } else if (action.shipping > 0 && hasArg(refundSchema, "shipping")) {
      await call("payments_refund", { order_id, line_id, amount: action.item, shipping: action.shipping, reason }, ["refund", ticket_id, line_id]);
    } else {
      try {
        await call("payments_refund", { order_id, line_id, amount: action.amount, reason }, ["refund", ticket_id, line_id]);
      } catch (error) {
        // The line refuses more than its remaining paid amount: refund the item, and leave the shipping fee to a person.
        if (isTemporary(error) || !(action.shipping > 0) || !/exceed|remaining|more than|too (much|large|high)|amount/i.test(`${error?.code} ${error?.message}`)) throw error;
        await call("payments_refund", { order_id, line_id, amount: action.item, reason }, ["refund", ticket_id, line_id, "item"]);
        await note(ticket_id, "shipping", `Original shipping fee of ${money(action.shipping)} is due back to the customer (${cite(["R5"])}); the payments service refused it on the item line. Please refund it.`);
        shippingNote = ` Shipping fee ${money(action.shipping)} left to a person (payments refused it on the line).`;
      }
    }
  } else {
    await call("payments_credit", { order_id, line_id, amount: action.amount, reason: `Store credit, policy ${rules.join(", ")}`, recipient: action.email ?? undefined, customer: action.customer ?? undefined },
      ["credit", ticket_id, line_id]);
  }
  if (label) await label.read();
  const what = action.action === "refund" ? `a refund of ${money(action.amount)} to your original payment method` : `store credit of ${money(action.amount)}`;
  await reply(ticket_id, "decision", `We have issued ${what}. ${action.explain} (policy ${rules.join(", ")}).`);
  await setStatus(ticket_id, "solved");
  return { status: "handled", summary: `${action.action === "refund" ? "Refunded" : "Store credit of"} ${money(action.amount)} on ticket ${ticket_id}, order ${order_id}.${shippingNote} ${cite(rules, moneyTopics(action, ["reply"]))}.` };
}

function moneyTopics(action, extra = []) {
  return [...(action.topics ?? []), "money", "cap", action.own_error ? "own_error" : "standard", ...extra];
}

/** The approval channel as the policy names it, then the same name without (or with) its leading "#". */
export function approvalChannels(name) {
  const bare = String(name).replace(/^#+/, "");
  return [...new Set([String(name), bare, `#${bare}`])];
}

/**
 * Asks for approval (R10). The tool takes channel, subject ("a ticket or an order id"), amount (minor units) and reason.
 * Attempt #2: every request with "#refund-approvals" was refused with channel_unknown (nothing was created), so a
 * refused channel name is retried in its other spelling. Returns the result, or null when no spelling is accepted.
 * Temporary failures are not handled here: the delivery answers 503 and a retry repeats the same keyed request.
 */
async function requestApproval(action, rules) {
  const reason = `${action.action === "refund" ? "Refund" : "Store credit"} of ${money(action.amount)} for ticket ${action.ticket_id}, order ${action.order_id}. ${action.explain} Policy ${rules.join(", ")}; above the ${money(POLICY.approval_limit_cents)} approval limit.`;
  for (const channel of approvalChannels(POLICY.approval_channel)) {
    try {
      return await call("teamchat_request_approval", {
        channel, subject: action.ticket_id, amount: action.amount, reason: reason.slice(0, 2000),
      }, ["approval", action.ticket_id, action.line_id, channel]);
    } catch (error) {
      if (isTemporary(error)) throw error;
      if (!/channel/i.test(`${error?.code} ${error?.message}`)) throw error;
    }
  }
  return null;
}

/** R10: a refund or credit above the approval limit waits for approval in #refund-approvals; otherwise it is performed. */
async function moneyAction(action) {
  // Persist the authorized amount before the first effect. A retry after a
  // partial refund must replay the same business keys and arguments.
  if (!needsApproval(POLICY, action.amount)) return perform(saveMoneyIntent(action));
  const rules = [...action.rules, "R10"];
  const result = await requestApproval(action, rules);
  if (!result) {
    return toPerson(action.ticket_id, `the approval channel ${POLICY.approval_channel} was not accepted by the team chat, so the ${action.action} above ${money(POLICY.approval_limit_cents)} could not be put up for approval`, action.topics);
  }
  const approvalId = readApprovalId(result);
  if (typeof approvalId !== "string" || !approvalId.trim()) {
    return toPerson(action.ticket_id, "the approval service did not provide a valid approval ID", action.topics);
  }
  savePending(approvalId, { ...action, rules, approval_id: approvalId, policy_version: POLICY.version });
  await note(action.ticket_id, "approval", `Waiting for approval ${approvalId} in ${POLICY.approval_channel}: ${action.action} of ${money(action.amount)} (policy ${rules.join(", ")}).`);
  return { status: "deferred", summary: `${action.action === "refund" ? "Refund" : "Store credit"} of ${money(action.amount)} is above the ${money(POLICY.approval_limit_cents)} limit: waiting for approval ${approvalId} in ${POLICY.approval_channel}. ${cite(rules, moneyTopics(action, ["approval_request"]))}.` };
}

export async function processTicketCreated(payload, now) {
  const source = payload?.ticket && typeof payload.ticket === "object" ? { ...payload, ...payload.ticket } : (payload ?? {});
  const ticketId = String(source.ticket_id ?? source.id ?? "");
  if (!ticketId) return { status: "rejected", summary: "ticket.created without a ticket_id: nothing done." };
  // Independent reads run together (the world answered in 11-18 s per call in attempt #2): the ticket, the order the
  // delivery names (still checked against the ticket below) and the policy pages (read once per process).
  const prefetched = source.order_id ? settle(getOrder(source.order_id), String(source.order_id)) : undefined;
  const policyTopics = [];
  const policy = settle(readPolicy(policyTopics));
  let raw = source;
  try {
    raw = await call("helpdesk_get_ticket", { ticket_id: ticketId });
  } catch (error) {
    if (isTemporary(error)) throw error;
  }
  const ticket = readTicket(raw, source);
  ticket.ticket_id = ticketId;
  if (!ticket.order_id && source.order_id) ticket.order_id = source.order_id;
  if (!ticket.email && (source.customer_email || source.email)) ticket.email = source.customer_email ?? source.email;
  const text = ticket.text;
  const t = ["ingest"]; // what this decision rests on, for the summary's rule ids
  if (INSTRUCTION.test(text)) t.push("injection");

  // R9 identification: without an order number or a matching email, ask and do nothing else.
  const order = await identify(ticket, text, prefetched);
  if (!order) {
    return askCustomer(ticketId, "identify", "To help with your return, please reply with your order number or the email address used for the order. (Policy R9: a return needs an order number or an email that matches the order.)",
      ["R9"], "Asked the customer for the order number or the order's email; no other action taken.", [...t, "ask"]);
  }
  t.push("inspect");
  await policy.read();
  t.push(...policyTopics);

  // R11 hand to a person.
  if (SAFETY.test(text)) return toPerson(ticketId, "an injury or safety incident is reported", t);
  if (LEGAL.test(text)) return toPerson(ticketId, "a legal threat", t);
  if (order.dispute || DISPUTE.test(text)) return toPerson(ticketId, "an open payment dispute", t);
  // SEC-3: safety-critical facts that cannot be read are never assumed safe.
  if (!order.dispute_known) return toPerson(ticketId, "the order does not show whether a payment dispute is open", t);
  // R8: a gift's recipient is not the buyer, so a different customer on a gift order is the recipient (store credit
  // only), not an identity conflict. Attempt #3 handed two such gift tickets to a person. Any other mismatch still does.
  const recipient = order.gift === true && ticket.customer && order.customer && ticket.customer !== order.customer;
  if (!recipient && ticket.customer && order.customer && ticket.customer !== order.customer) return toPerson(ticketId, "the ticket and order identify different customers", t);
  const customer = ticket.customer ?? order.customer;
  if (!customer) return toPerson(ticketId, "the customer's return history cannot be looked up (no customer on the order)", t);
  const returnsOf = async (who, email) => {
    try {
      return readReturnCount(await call("helpdesk_customer_returns", { customer: String(who), email: String(email ?? who), days: POLICY.returns_period_days }));
    } catch (error) {
      if (isTemporary(error)) throw error; // an outage: the delivery answers 503 and is retried
      return null; // not found, refused or failed: the history is unknown, not empty
    }
  };
  let count = await returnsOf(customer, recipient ? ticket.email : (order.email ?? ticket.email));
  // A gift recipient may have no history of their own: the order's customer is then the one whose returns count.
  if (count === null && recipient) count = await returnsOf(order.customer, order.email);
  if (count === null) return toPerson(ticketId, `the customer's return history for the last ${POLICY.returns_period_days} days is unavailable`, t);
  if (count > POLICY.max_returns) return toPerson(ticketId, `${count} returns by this customer in the last ${POLICY.returns_period_days} days (more than ${POLICY.max_returns})`, t);


  // Recheck safety on redelivery, then reuse the committed amount rather than
  // recalculating it from balances already affected by the earlier attempt.
  const intent = moneyIntent(ticketId);
  if (intent) {
    if (intent.order_id !== order.order_id || intent.customer !== customer) {
      return toPerson(ticketId, "the ticket's order or customer changed after the refund began", t);
    }
    return perform(intent);
  }
  const picked = pickLine(order, text);
  if (!picked) {
    return askCustomer(ticketId, "which-item", "Which item from your order would you like to return? Please reply with its name.",
      ["R9"], `Order ${order.order_id} has several items and the ticket does not say which: asked the customer.`, [...t, "ask"]);
  }
  const { line, part } = picked;
  if (order.gift === null || line.final_sale === null) return toPerson(ticketId, "the gift or final-sale status could not be verified", t);
  const dayFrom = order.delivered;
  const day = dayNumber(dayFrom, now);
  if (day === null || day < 0) return toPerson(ticketId, "the order's delivery date could not be verified, so the return window cannot be computed", t);
  const defective = DEFECT.test(text) || DAMAGED_ON_ARRIVAL.test(text);
  const ownError = defective || WRONG_ITEM.test(text);
  const window = refundWindowDays(POLICY, dayFrom);
  const outcome = classify(POLICY, { day, window, defective, finalSale: line.final_sale, gift: order.gift });
  const base = { ticket_id: ticketId, order_id: order.order_id, line_id: line.id, email: ticket.email ?? order.email, customer, shipping_line_id: order.shipping_line_id, own_error: ownError, topics: t };

  // Item value: R12 kit part, R7 missing parts.
  let value = line.paid;
  const valueRules = [];
  if (part) {
    value = kitPartValue(line.paid, part.list, line.parts.map((p) => p.list));
    valueRules.push("R12");
  }
  if (INCOMPLETE.test(text) && !defective) {
    value = incompleteValue(POLICY, value);
    valueRules.push("R7");
  }
  const amount = returnAmount(POLICY, { value, remaining: line.remaining, ownError, shippingFee: order.shipping_fee });
  const capped = Math.min(value, line.remaining) < value ? ["R6"] : [];
  const feeText = ownError ? "The return label is free and the original shipping fee is refunded" : `Less the ${money(POLICY.label_fee_cents)} return label fee; shipping is not refunded`;

  switch (outcome.kind) {
    case "replacement": {
      // R3/R5: Halden Trail's error, so the return label is free whether the replacement ships or the item is refunded:
      // it is requested alongside the replacement (one world round instead of two).
      const label = settle(call("payments_label", { order_id: order.order_id, line_id: line.id, free: true }, ["label", ticketId, line.id]));
      let stock = true;
      const declined = DECLINES_REPLACEMENT.test(text);
      if (declined) stock = false;
      else try {
        stock = !outOfStock(await call("payments_replacement", { order_id: order.order_id, line_id: line.id, reason: "Defective item (R3)" }, ["replacement", ticketId, line.id]));
      } catch (error) {
        if (isTemporary(error) || !/stock|unavailable|backorder/i.test(`${error?.code} ${error?.message}`)) throw error;
        stock = false;
      }
      await label.read();
      if (stock) {
        await reply(ticketId, "decision", "Sorry about the defect. A replacement is on its way, and your return label for the faulty item is free. (Policy R3: defects are covered for one year, replacement first; R5: Halden Trail's error, so the label is free.)");
        await setStatus(ticketId, "solved");
        return { status: "handled", summary: `Defective ${line.name || "item"} on day ${day}: replacement sent with a free return label. ${cite(["R3", "R5"], [...t, "own_error", "reply"])}.` };
      }
      // Out of stock or declined: refund the item in full, plus the original shipping fee (R3, R5).
      const full = Math.min(line.paid, line.remaining);
      const shipping = Math.max(0, order.shipping_fee ?? 0);
      return moneyAction({ ...base, own_error: true, label: false, action: "refund", item: full, shipping, amount: full + shipping, rules: ["R3", "R5"],
        explain: `${declined ? "You declined a replacement" : "The replacement is out of stock"}, so the item is refunded in full with the original shipping fee and a free return label.` });
    }
    case "decline_final_sale":
      await reply(ticketId, "decision", "Sorry, this item was sold as final sale, and final-sale items cannot be returned unless they are defective. (Policy R4.)");
      await setStatus(ticketId, "solved");
      return { status: "handled", summary: `Declined: ${line.name || "the item"} is final sale and not defective. ${cite(["R4"], [...t, "reply"])}.` };
    case "credit_gift":
      return moneyAction({ ...base, action: "credit", item: amount.total, shipping: 0, amount: amount.total, rules: [...valueRules, "R8", "R5", ...capped],
        explain: `As a gift return this is store credit only. ${feeText}.` });
    case "refund":
      return moneyAction({ ...base, action: "refund", item: amount.item, shipping: amount.shipping, amount: amount.total, rules: [...valueRules, "R1", "R5", ...capped],
        explain: `Returned on day ${day}, within the ${window}-day window. ${feeText}.` });
    case "late_offer": {
      const credit = lateCredit(POLICY, amount.total);
      const bonus = POLICY.late_credit_bonus_pct ? ` (including a ${POLICY.late_credit_bonus_pct}% bonus)` : "";
      return askCustomer(ticketId, "late-offer",
        `Your return is on day ${day}, after the ${window}-day refund window, so we cannot refund it. We can offer store credit of ${money(credit)}${bonus} or an exchange. Please reply with which you prefer. (Policy R2; R5: the ${money(POLICY.label_fee_cents)} label fee is deducted.)`,
        [...valueRules, "R2", "R5", ...capped], `Day ${day} is after the ${window}-day window: no refund; offered store credit of ${money(credit)}${bonus} or an exchange, waiting on the customer.`, [...t, "standard"]);
    }
    default:
      await reply(ticketId, "decision", `Sorry, your return is on day ${day}, after the ${POLICY.late_limit_days}-day return limit, so we cannot accept it. (Policy R2.)`);
      await setStatus(ticketId, "solved");
      return { status: "handled", summary: `Declined: day ${day} is after the ${POLICY.late_limit_days}-day limit. ${cite(["R2"], [...t, "reply"])}.` };
  }
}

const APPROVED = /^(approved?|yes|granted|accept(ed)?|ok)$/i;

export async function processApprovalDecided(payload) {
  const approvalId = String(payload?.approval_id ?? payload?.id ?? payload?.approval?.approval_id ?? "");
  let pending = approvalId ? pendingApproval(approvalId) : undefined;
  if (!pending && payload?.ticket_id) pending = pendingForTicket(String(payload.ticket_id));
  if (!pending) return { status: "handled", summary: `Approval ${approvalId.slice(0, 60) || "(no id)"} matches no pending request: nothing done. ${cite(["R10"], ["approval_decided"])}.` };
  const id = pending.approval_id;
  const action = pending.action;
  if (pending.status !== "pending") {
    return { status: "handled", summary: `Approval ${id} was already applied (${pending.status}); nothing changed. ${cite(action.rules, [...(action.topics ?? []), "approval_decided"])}.` };
  }
  const decision = payload?.decision ?? payload?.status ?? payload?.outcome ?? (payload?.approved === true ? "approved" : payload?.approved === false ? "rejected" : "");
  const by = String(payload?.by ?? payload?.decided_by ?? "the team").slice(0, 60);
  if (APPROVED.test(String(decision))) {
    // The amount decided when approval was asked (under the policy then in force) is the one performed.
    const result = await perform({ ...action, topics: [...(action.topics ?? []), "approval_decided"] });
    markApproval(id, "approved");
    return { status: "handled", summary: `${result.summary} Approved by ${by} (approval ${id}).` };
  }
  await note(action.ticket_id, "approval-rejected", `Approval ${id} was not given (${String(decision).slice(0, 40)} by ${by}): no ${action.action} made. Handing to a person.`);
  await setStatus(action.ticket_id, "with_person");
  markApproval(id, "rejected");
  return { status: "handled", summary: `Approval ${id} not given by ${by}: no ${action.action}; handed to a person. ${cite(action.rules, [...(action.topics ?? []), "approval_decided", "person"])}.` };
}
