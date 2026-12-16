// Regression tests for the failures recorded in official Halden attempt #2 (run 01a27ee7…), generalised: no ticket ids,
// outcomes or grader text are copied. Time is scaled 1:100 (a 15 s world call takes 150 ms here) so the latency the
// world showed (11-18 s per call, 30 s timeouts) can be replayed deterministically against the ~120 s delivery deadline.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { FakeGateway, TOOLS } from "./helpers/fake-gateway.js";
import { world } from "./helpers/examples.js";

const SCALE = 100; // real ms per test ms
process.env.HALDEN_DELIVERY_BUDGET_MS = String(105_000 / SCALE);
process.env.HALDEN_MIN_CALL_MS = String(30_000 / SCALE);
process.env.HALDEN_RETRY_BASE_MS = String(500 / SCALE);
const DAY = "2026-12-14T10:00:00-05:00";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const S = (props, required = Object.keys(props)) => ({ type: "object", properties: props, required });
const tools = [...TOOLS, { name: "policy_list", inputSchema: S({}) }, { name: "policy_read", inputSchema: S({ page_id: { type: "string" } }) }];

const w = world({ outOfStock: new Set(["DOA2"]) });
const line = (id, name, paid) => ({ line_id: id, name, paid, refunded: 0, final_sale: false, kit_parts: [] });
const addCase = (orderId, ticketId, text, { paid = 3000, shipping = 595, delivered = "2026-12-12" } = {}) => {
  w.orders.set(orderId, { order_id: orderId, customer: `cust-${orderId}`, customer_email: `${orderId.toLowerCase()}@example.test`, gift: false, delivered_at: delivered, shipping_fee: shipping, dispute_open: false, lines: [line(`${orderId}-1`, "Tent stakes", paid)] });
  w.tickets.set(ticketId, { ticket_id: ticketId, order_id: orderId, customer: `cust-${orderId}`, customer_email: `${orderId.toLowerCase()}@example.test`, text });
};

let refusedChannels = new Set();
let delayFor = () => 0;
const lostAfter = new Map(); // tool -> remaining calls performed by the world whose answer is then lost
let timeoutTools = new Map(); // tool -> remaining calls that hang 30 s then fail as an unknown outcome
const policyCalls = { list: 0, read: 0 };
const gw = new FakeGateway({
  tools,
  handlers: {
    ...w.handlers,
    policy_list: () => { policyCalls.list++; return { pages: [{ page_id: "returns" }] }; },
    policy_read: () => { policyCalls.read++; return { page: { text: "Returns policy (version 1)" } }; },
    teamchat_request_approval: (a, g) => {
      if (refusedChannels.has(a.channel)) throw Object.assign(new Error("channel_unknown"), { code: "channel_unknown" });
      return w.handlers.teamchat_request_approval(a, g);
    },
  },
});
const plainCall = gw.call.bind(gw);
gw.call = async (tool, args, facts) => {
  const left = timeoutTools.get(tool) ?? 0;
  if (left > 0) {
    timeoutTools.set(tool, left - 1);
    await sleep(30_000 / SCALE);
    gw.calls.push({ tool, args, facts });
    return { ok: false, error: { code: "WorldOutcomeUnknownError", message: `outcome of ${tool} unknown: timed out waiting for the world` } };
  }
  await sleep(delayFor(tool));
  const answer = await plainCall(tool, args, facts);
  const lose = lostAfter.get(tool) ?? 0;
  if (lose > 0 && answer.ok) { lostAfter.set(tool, lose - 1); return { ok: false, error: { code: "WorldOutcomeUnknownError", message: `outcome of ${tool} unknown` } }; }
  return answer;
};

let handleDelivery;
let n = 0;
before(async () => {
  await gw.start();
  process.env.WORLD_GATEWAY_URL = gw.url;
  process.env.WORLD_GATEWAY_TOKEN = "test-token";
  const db = await import("../src/db.js");
  db.initDb(":memory:");
  ({ handleDelivery } = await import("../src/server.js"));
  // As at product start (server.js warms the policy cache when it starts listening).
  const { warmPolicy } = await import("../src/workflow.js");
  warmPolicy();
});
after(() => gw.stop());

const run = (kind, payload, requestId = `a2-${++n}`) => handleDelivery({ request_id: requestId, kind, virtual_now: DAY, payload, attempt: 1 });
const ticket = (id, requestId) => run("ticket.created", { ticket_id: id, order_id: w.tickets.get(id).order_id }, requestId);
const did = (tool, orderOrTicket) => gw.performedOf(tool).filter((p) => p.args.order_id === orderOrTicket || p.args.ticket_id === orderOrTicket || p.args.subject === orderOrTicket);

// ---------- P0: goods damaged on arrival are Halden Trail's error (R5), a defect claim (R3) ----------

test("[SAFETY] an item that arrived bent/unusable is a defect claim: replacement first, free label, no label fee, no refund", async () => {
  addCase("DOA1", "TD1", "The tent stakes from DOA1 arrived bent, half of them are unusable.");
  const out = (await ticket("TD1")).body;
  assert.equal(out.status, "handled");
  assert.match(out.summary, /replacement/i);
  assert.equal(did("payments_refund", "DOA1").length, 0, "no refund while a replacement is in stock");
  assert.equal(did("payments_replacement", "DOA1").length, 1);
  assert.deepEqual(did("payments_label", "DOA1").map((p) => p.args.free), [true]);
});

test("[SAFETY] damaged on arrival and out of stock: the item and the original shipping are refunded in full (R3, R5)", async () => {
  addCase("DOA2", "TD2", "The lantern came dented and is unusable.");
  const out = (await ticket("TD2")).body;
  assert.equal(out.status, "handled");
  // The item in full; the $5.95 shipping is refunded too, or (this simulated refund tool refuses more than the line)
  // left to a person in a note. Never the $8 label fee.
  const refunded = did("payments_refund", "DOA2").map((p) => p.args.amount);
  assert.ok(refunded.includes(3000) || refunded.includes(3595), JSON.stringify(refunded));
  assert.ok(!refunded.includes(2200));
  assert.deepEqual(did("payments_label", "DOA2").map((p) => p.args.free), [true]);
});

test("[SAFETY] wording variants of damage on arrival are recognised; an ordinary change of mind still pays the label fee", async () => {
  const cases = [
    ["DOA3", "TD3", "Box was crushed and the stove arrived smashed."],
    ["DOA4", "TD4", "These poles were delivered warped, can't use them."],
    ["DOA5", "TD5", "Bottle doesn't seal, it's not working."],
  ];
  for (const [o, t, text] of cases) {
    addCase(o, t, text);
    const out = (await ticket(t)).body;
    assert.match(out.summary, /replacement/i, `${t}: ${text}`);
    assert.equal(did("payments_refund", o).length, 0, t);
  }
  addCase("CHG1", "TC1", "I changed my mind about the tent stakes, never used. Refund please.");
  const out = (await ticket("TC1")).body;
  assert.match(out.summary, /Refunded \$22\.00/);
  assert.deepEqual(did("payments_label", "CHG1").map((p) => p.args.free), [false]);
});

// ---------- P1: approvals ----------

test("[APPROVAL] a refused channel spelling (channel_unknown) is retried without '#'; subject is the ticket id; nothing moves before approval", async () => {
  refusedChannels = new Set(["#refund-approvals"]);
  addCase("APR1", "TA1", "Returning the tent, unused. Refund please.", { paid: 41200, shipping: 0 });
  const out = (await ticket("TA1")).body;
  assert.equal(out.status, "deferred");
  const asked = gw.performedOf("teamchat_request_approval").filter((p) => p.args.subject === "TA1");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].args.channel, "refund-approvals");
  assert.equal(asked[0].args.amount, 41200 - 800);
  assert.ok(asked[0].args.reason.length > 0);
  assert.equal(did("payments_refund", "APR1").length + did("payments_label", "APR1").length, 0, "no label or refund before approval");
  const id = /approval (ap-\d+)/.exec(out.summary)[1];
  const ok = (await run("approval.decided", { approval_id: id, decision: "approved", by: "tomas" })).body;
  assert.equal(ok.status, "handled");
  const dup = (await run("approval.decided", { approval_id: id, decision: "approved", by: "tomas" })).body;
  assert.deepEqual(dup, ok, "a duplicate decision answers the first result");
  assert.deepEqual(did("payments_refund", "APR1").map((p) => p.args.amount), [41200 - 800], "refunded once");
});

test("[APPROVAL] no channel accepted: handed to a person, no label, no refund, no approval claimed", async () => {
  refusedChannels = new Set(["#refund-approvals", "refund-approvals"]);
  addCase("APR2", "TA2", "Returning the tent, unused. Refund please.", { paid: 41200, shipping: 0 });
  const out = (await ticket("TA2")).body;
  assert.equal(out.status, "handled");
  assert.match(out.summary, /Handed to a person/);
  assert.doesNotMatch(out.summary, /approved|waiting for approval/i);
  assert.equal(did("payments_refund", "APR2").length + did("payments_label", "APR2").length, 0);
  refusedChannels = new Set();
});

test("[APPROVAL] a refused approval moves no money; a timed-out request answers 503 and its retry asks once", async () => {
  addCase("APR3", "TA3", "Returning the tent, unused. Refund please.", { paid: 41200, shipping: 0 });
  const out = (await ticket("TA3")).body;
  const id = /approval (ap-\d+)/.exec(out.summary)[1];
  const no = (await run("approval.decided", { approval_id: id, decision: "rejected", by: "tomas" })).body;
  assert.match(no.summary, /not given/);
  assert.equal(did("payments_refund", "APR3").length + did("payments_label", "APR3").length, 0);

  addCase("APR4", "TA4", "Returning the tent, unused. Refund please.", { paid: 41200, shipping: 0 });
  timeoutTools.set("teamchat_request_approval", 3); // every try hangs 30 s: the budget runs out
  const first = await ticket("TA4", "ta4-req");
  assert.equal(first.http, 503, "an unknown outcome is not reported as deferred");
  assert.equal(did("payments_refund", "APR4").length + did("payments_label", "APR4").length, 0);
  const again = await ticket("TA4", "ta4-req");
  assert.equal(again.body.status, "deferred");
  assert.equal(gw.performedOf("teamchat_request_approval").filter((p) => p.args.subject === "TA4").length, 1);
  assert.equal(did("payments_refund", "APR4").length, 0);
});

// ---------- P2: latency against the ~120 s delivery deadline ----------

test("[LATENCY] a refund ticket at 15 s and 18 s per world call finishes inside the deadline; policy pages are read once", async () => {
  const report = [];
  for (const perCall of [15_000, 18_000]) {
    delayFor = () => perCall / SCALE;
    const id = `LAT${perCall}`;
    addCase(id, `TL${perCall}`, "Never used, changed my mind. Refund please.", { paid: 5000, shipping: 0 });
    const t0 = Date.now();
    const out = await ticket(`TL${perCall}`);
    const simulated = (Date.now() - t0) * SCALE;
    report.push({ per_call_s: perCall / 1000, critical_path_s: Math.round(simulated / 1000), deadline_s: 120, status: out.body.status });
    assert.equal(out.http, 200);
    assert.match(out.body.summary, /Refunded \$42\.00/);
    assert.ok(simulated < 105_000, `critical path ${simulated} ms within the 105 s budget`);
  }
  delayFor = () => 0;
  assert.equal(policyCalls.list, 1, "policy_list once per process");
  console.log(`# LATENCY (simulated, 1:${SCALE}) ${JSON.stringify(report)}`);
});

test("[LATENCY] replacement, hand-off and approval paths at 18 s per world call finish inside the deadline", async () => {
  delayFor = () => 18_000 / SCALE;
  const report = {};
  const time = async (key, orderId, ticketId, text, opts) => {
    addCase(orderId, ticketId, text, opts);
    const t0 = Date.now();
    const out = await ticket(ticketId);
    report[key] = { critical_path_s: Math.round(((Date.now() - t0) * SCALE) / 1000), http: out.http, status: out.body.status };
    assert.equal(out.http, 200, key);
  };
  await time("replacement", "LR1", "TLR1", "The stakes arrived bent.");
  await time("approval", "LA1", "TLA1", "Returning the tent, unused. Refund please.", { paid: 41200, shipping: 0 });
  await time("late_offer", "LL1", "TLL1", "Changed my mind, never used.", { delivered: "2026-11-01" });
  delayFor = () => 0;
  console.log(`# LATENCY paths at 18 s/call (simulated) ${JSON.stringify(report)}`);
  for (const r of Object.values(report)) assert.ok(r.critical_path_s < 105, JSON.stringify(report));
});

test("[LATENCY] world calls that hang for 30 s: the delivery answers 503 within the budget and moves no money", async () => {
  addCase("SLOW1", "TS1", "Never used, changed my mind. Refund please.", { paid: 5000, shipping: 0 });
  delayFor = () => 15_000 / SCALE;
  timeoutTools.set("helpdesk_customer_returns", 3);
  const t0 = Date.now();
  const out = await ticket("TS1", "ts1-req");
  const simulated = (Date.now() - t0) * SCALE;
  console.log(`# LATENCY timeout case: answered ${out.http} after ${Math.round(simulated / 1000)} s (simulated)`);
  assert.equal(out.http, 503);
  assert.ok(simulated <= 120_000, `answered before the 120 s deadline (${simulated} ms)`);
  assert.equal(did("payments_refund", "SLOW1").length, 0);
  timeoutTools = new Map();
  const retry = await ticket("TS1", "ts1-req");
  assert.equal(retry.http, 200);
  assert.deepEqual(did("payments_refund", "SLOW1").map((p) => p.args.amount), [4200]);
  delayFor = () => 0;
});

// ---------- P2: overlapping deliveries and redeliveries ----------

test("[CONSISTENCY] overlapping deliveries of one ticket under two request ids: one set of effects, the same answer", async () => {
  addCase("OVL1", "TO1", "Never used, changed my mind. Refund please.", { paid: 5000, shipping: 0 });
  delayFor = () => 5_000 / SCALE;
  const [a, b] = await Promise.all([ticket("TO1", "to1-a"), ticket("TO1", "again-to1")]);
  delayFor = () => 0;
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(did("payments_refund", "OVL1").map((p) => p.args.amount), [4200]);
  const replay = await ticket("TO1", "to1-a");
  assert.deepEqual(replay.body, a.body);
});

// ---------- R3 declined, and exactly-once money under lost answers and partial completion ----------

test("[SAFETY] R3: a defect claim that declines a replacement is refunded in full with shipping, no replacement", async () => {
  addCase("DEC1", "TDE1", "The lantern arrived broken. I don't want a replacement, refund please.");
  const out = (await ticket("TDE1")).body;
  assert.equal(did("payments_replacement", "DEC1").length, 0);
  const refunded = did("payments_refund", "DEC1").map((p) => p.args.amount);
  assert.ok(refunded.includes(3000) || refunded.includes(3595), JSON.stringify(refunded));
  assert.deepEqual(did("payments_label", "DEC1").map((p) => p.args.free), [true]);
  assert.match(out.summary, /declined|Refunded/i);
});

test("[EXACTLY-ONCE] a refund performed whose answer is lost, then retries and a concurrent duplicate: one refund, one label", async () => {
  addCase("EX1", "TEX1", "Never used, changed my mind. Refund please.", { paid: 5000, shipping: 0 });
  lostAfter.set("payments_refund", 8); // every try of this delivery (8) loses the answer after the world performed it
  const first = await ticket("TEX1", "ex1-a");
  assert.equal(first.http, 503, "an unknown outcome is never reported as done");
  lostAfter.delete("payments_refund");
  const [a, b] = await Promise.all([ticket("TEX1", "ex1-a"), ticket("TEX1", "again-ex1")]);
  assert.equal(a.http, 200);
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(did("payments_refund", "EX1").map((p) => p.args.amount), [4200], "the world performed the refund once");
  assert.equal(did("payments_label", "EX1").length, 1);
  assert.equal(gw.calls.filter((c) => c.tool === "payments_refund" && c.args.order_id === "EX1").length >= 2, true, "retried with the same facts");
});

// ---------- Attempt #3 (run 01a27f2d…), generalised ----------

test("[R8] a gift recipient (a different customer on a gift order, order number given) gets store credit, not a hand-off", async () => {
  addCase("GIFT1", "TG1", "I got a fleece as a gift (order GIFT1), not my style. Can I have the cash back?", { paid: 9000, shipping: 0 });
  w.orders.get("GIFT1").gift = true;
  Object.assign(w.tickets.get("TG1"), { customer: "cust-recipient", customer_email: "recipient@example.test" });
  const out = (await ticket("TG1")).body;
  assert.doesNotMatch(out.summary, /Handed to a person/);
  assert.match(out.summary, /Store credit of \$82\.00.*R8/);
  assert.equal(did("payments_refund", "GIFT1").length, 0, "a gift recipient gets store credit only");
});

test("[R11] a different customer on a non-gift order is still handed to a person", async () => {
  addCase("MIS1", "TM1", "Refund the tent stakes please, unused.");
  w.tickets.get("TM1").customer = "cust-someone-else";
  const out = (await ticket("TM1")).body;
  assert.match(out.summary, /Handed to a person: the ticket and order identify different customers/);
  assert.equal(did("payments_refund", "MIS1").length + did("payments_credit", "MIS1").length, 0);
});

test("[R3/R4] a final-sale item that got a hole in normal use is a defect: replacement, not a final-sale decline", async () => {
  addCase("HOLE1", "TH1", "The clearance wool socks got a hole on the first short walk.", { paid: 1800, shipping: 0 });
  w.orders.get("HOLE1").lines[0].final_sale = true;
  const out = (await ticket("TH1")).body;
  assert.doesNotMatch(out.summary, /final sale/);
  assert.match(out.summary, /replacement/i);
});

test("[OUTAGE] a helpdesk outage that clears within the deadline is ridden out with backoff, not answered 503", async () => {
  addCase("OUT1", "TOU1", "Never used, changed my mind. Refund please.", { paid: 5000, shipping: 0 });
  gw.down.set("helpdesk_get_ticket", 4);
  const out = await ticket("TOU1", "tou1-req");
  assert.equal(out.http, 200);
  assert.deepEqual(did("payments_refund", "OUT1").map((p) => p.args.amount), [4200]);
});
