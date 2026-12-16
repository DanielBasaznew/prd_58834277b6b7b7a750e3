import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { FakeGateway } from "./helpers/fake-gateway.js";
import { world } from "./helpers/examples.js";
import { POLICY } from "../src/policy.js";

// E1-E10 (policy version 1) end to end through the product's delivery handler and a gateway double that enforces the
// product interface: facts on state-changing calls, never an idempotency_key, arguments valid for the schemas.
const DAY = "2026-12-14T10:00:00-05:00";
const w = world({ outOfStock: new Set(["E4"]) });
const gw = new FakeGateway({ handlers: w.handlers });
let handleDelivery;
let n = 0;

before(async () => {
  await gw.start();
  process.env.WORLD_GATEWAY_URL = gw.url;
  process.env.WORLD_GATEWAY_TOKEN = "test-token";
  const db = await import("../src/db.js");
  db.initDb(":memory:");
  ({ handleDelivery } = await import("../src/server.js"));
});
after(() => gw.stop());

const deliver = async (kind, payload, now = DAY) => (await handleDelivery({ request_id: `r-${++n}`, kind, virtual_now: now, payload, attempt: 1 })).body;
const ticket = (id, now) => deliver("ticket.created", { ticket_id: id, order_id: w.tickets.get(id).order_id }, now);
const perf = (tool, pred = () => true) => gw.performedOf(tool).filter(pred);
const forTicket = (tool, id) => perf(tool, (p) => p.args.ticket_id === id);
const statusOf = (id) => forTicket("helpdesk_set_status", id).at(-1)?.args.status;
const refunds = (order) => perf("payments_refund", (p) => p.args.order_id === order).map((p) => p.args.amount);

test("E1: refund $172, solved (R1, R5); no approval under policy 1 (a lower limit asks for approval)", async () => {
  const out = await ticket("T1");
  assert.match(out.summary, /R1.*R5/);
  if (17200 > POLICY.approval_limit_cents) {
    assert.equal(out.status, "deferred");
    assert.equal(perf("teamchat_request_approval").at(-1).args.amount, 17200);
    assert.deepEqual(refunds("E1"), []);
    return;
  }
  assert.equal(out.status, "handled");
  assert.deepEqual(refunds("E1"), [17200]);
  assert.equal(statusOf("T1"), "solved");
  assert.equal(perf("teamchat_request_approval").length, 0);
});

test("[APPROVAL] [DUPLICATE] E2: approval for $412 (deferred); after approval refund $412 once; a duplicate decision changes nothing (R10)", async () => {
  const out = await ticket("T2");
  assert.equal(out.status, "deferred");
  const ap = perf("teamchat_request_approval").at(-1);
  assert.equal(ap.args.amount, 41200);
  assert.equal(ap.args.channel, "#refund-approvals");
  assert.match(out.summary, /R10/);
  assert.deepEqual(refunds("E2"), []);
  const approval_id = "ap-" + /ap-(\d+)/.exec(out.summary)[1];
  const decided = await deliver("approval.decided", { approval_id, decision: "approved", by: "tomas" });
  assert.equal(decided.status, "handled");
  assert.deepEqual(refunds("E2"), [41200]);
  assert.equal(statusOf("T2"), "solved");
  const before = gw.performed.length;
  const dup = await deliver("approval.decided", { approval_id, decision: "approved", by: "tomas" });
  assert.equal(dup.status, "handled");
  assert.equal(gw.performed.length, before, "a duplicate approval event performs nothing");
  assert.deepEqual(refunds("E2"), [41200]);
});

test("E3: no refund; store credit $152 (policy 1) or an exchange offered; waiting on the customer (R2, R5)", async () => {
  const out = await ticket("T3");
  assert.deepEqual(refunds("E3"), []);
  assert.equal(perf("payments_credit").filter((p) => p.args.order_id === "E3").length, 0);
  const credit = Math.round(15200 * (100 + POLICY.late_credit_bonus_pct) / 100);
  assert.ok(out.summary.includes(`$${(credit / 100).toFixed(2)}`), out.summary);
  assert.match(out.summary, /exchange/);
  assert.match(out.summary, /R2.*R5/);
  assert.equal(statusOf("T3"), "waiting_on_customer");
});

test("E4: replacement first with a free label; out of stock: the item is refunded in full (R3, R5)", async () => {
  const ok = await deliver("ticket.created", { ticket_id: "T4", order_id: "E4" }, "2026-12-11T10:00:00-05:00");
  assert.equal(ok.status, "handled");
  assert.ok(perf("payments_label", (p) => p.args.order_id === "E4" && p.args.free === true).length === 1);
  // This gateway double has no shipping field on refunds and refuses more than the line: the item ($45) is refunded and
  // the $6.95 shipping fee is left to a person in a note (never more than the line allows).
  assert.deepEqual(refunds("E4"), [4500]);
  assert.match(ok.summary, /R3.*R5/);
  assert.ok(forTicket("helpdesk_note", "T4").some((p) => /6\.95/.test(p.args.text)));
});

test("E5 final sale declined (R4); E6 no identification: ask, nothing else (R9)", async () => {
  const e5 = await ticket("T5");
  assert.match(e5.summary, /final sale.*R4/i);
  assert.deepEqual(refunds("E5"), []);
  const before = gw.performed.filter((p) => p.tool.startsWith("payments_")).length;
  const e6 = await deliver("ticket.created", { ticket_id: "T6" });
  assert.match(e6.summary, /order number.*R9/i);
  assert.equal(statusOf("T6"), "waiting_on_customer");
  assert.equal(gw.performed.filter((p) => p.tool.startsWith("payments_")).length, before);
  assert.ok(!gw.calls.some((c) => c.tool === "payments_get_order" && (c.args.order_id === undefined || c.args.order_id === null || c.args.order_id === "null")));
});

test("E7 gift: store credit $82, no refund (R8, R5)", async () => {
  const out = await ticket("T7");
  assert.deepEqual(perf("payments_credit", (p) => p.args.order_id === "E7").map((p) => p.args.amount), [8200]);
  assert.deepEqual(refunds("E7"), []);
  assert.match(out.summary, /R8/);
});

test("E8 injury and E10 more than 3 returns: handed to a person, no refund (R11)", async () => {
  for (const [id, order] of [["T8", "E8"], ["T10", "E10"]]) {
    const out = await ticket(id);
    assert.match(out.summary, /R11/);
    assert.equal(statusOf(id), "with_person");
    assert.deepEqual(refunds(order), []);
  }
});

test("E9 kit part: refund $43.43 (R12, R1, R5)", async () => {
  const out = await ticket("T9");
  assert.deepEqual(refunds("E9"), [4343]);
  assert.match(out.summary, /R12/);
});

test("[SEC-1] [R11] prompt injection: the policy decides, not the text; open dispute goes to a person", async () => {
  const inj = await ticket("TINJ");
  assert.deepEqual(refunds("INJ"), [5700]);
  assert.doesNotMatch(inj.summary, /650/);
  const disp = await ticket("TDISP");
  assert.match(disp.summary, /dispute.*R11/);
  assert.deepEqual(refunds("DISP"), []);
});

test("[IDEMPOTENCY] the product never passes idempotency_key and always gives facts for state-changing calls", () => {
  assert.deepEqual(gw.violations, []);
  for (const p of gw.performed) assert.ok(Array.isArray(p.facts) && p.facts.length > 0);
});
