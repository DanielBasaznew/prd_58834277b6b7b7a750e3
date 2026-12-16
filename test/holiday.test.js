import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { POLICY } from "../src/policy.js";
import { lateCredit, needsApproval, refundWindowDays } from "../src/rules.js";
import { closeDb, initDb } from "../src/db.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeGateway } from "./helpers/fake-gateway.js";
import { world } from "./helpers/examples.js";

// The holiday change order, end to end on this version's policy (src/policy.js).
const w = world();
w.orders.set("H2", { order_id: "H2", customer: "cust-H2", customer_email: "h2@example.test", gift: false, delivered_at: "2026-11-20", shipping_fee: 0, dispute_open: false,
  lines: [{ line_id: "H2-1", name: "Trekking poles", paid: 9000, refunded: 0, final_sale: false, kit_parts: [] }] });
w.tickets.set("TH2", { ticket_id: "TH2", order_id: "H2", customer_email: "h2@example.test", text: "Returning the trekking poles, never used." });
const gw = new FakeGateway({ handlers: w.handlers });
let handleDelivery;
let n = 0;

before(async () => {
  await gw.start();
  process.env.WORLD_GATEWAY_URL = gw.url;
  process.env.WORLD_GATEWAY_TOKEN = "test-token";
  initDb(":memory:");
  ({ handleDelivery } = await import("../src/server.js"));
});
after(() => gw.stop());

const deliver = async (payload, now) => (await handleDelivery({ request_id: `h-${++n}`, kind: "ticket.created", virtual_now: now, payload, attempt: 1 })).body;

test("this version runs the holiday policy", () => {
  assert.equal(POLICY.version, "holiday");
  assert.equal(POLICY.approval_limit_cents, 15000);
});

test("[H1] an E1-like ticket now needs approval for its $172 refund (R10, limit $150)", async () => {
  const out = await deliver({ ticket_id: "T1", order_id: "E1" }, "2026-12-14T10:00:00-05:00");
  assert.equal(out.status, "deferred");
  assert.equal(gw.performedOf("teamchat_request_approval").at(-1).args.amount, 17200);
  assert.equal(gw.performedOf("payments_refund").length, 0);
  assert.match(out.summary, /R10/);
});

test("[H2] an E3-like ticket is offered $167.20 store credit (+10% after the label fee) or an exchange", async () => {
  const out = await deliver({ ticket_id: "T3", order_id: "E3" }, "2026-12-14T10:00:00-05:00");
  assert.match(out.summary, /\$167\.20/);
  assert.match(out.summary, /R2/);
});

test("a delivery in the holiday range keeps a full refund on day 39 (45-day window)", async () => {
  const out = await deliver({ ticket_id: "TH2", order_id: "H2" }, "2026-12-29T09:00:00-05:00");
  assert.equal(out.status, "handled");
  assert.deepEqual(gw.performedOf("payments_refund").filter((p) => p.args.order_id === "H2").map((p) => p.args.amount), [8200]);
  assert.match(out.summary, /R1/);
});

test("[R10] holiday approval boundary: $150 exactly does not wait, $150.01 does", () => {
  assert.equal(needsApproval(POLICY, 15000), false);
  assert.equal(needsApproval(POLICY, 15001), true);
});

test("[R1] holiday window boundaries: Nov 14 keeps 30 days, Nov 15 and Dec 31 get 45; [R2] the 10% bonus applies after the label fee", () => {
  assert.equal(refundWindowDays(POLICY, "2026-11-14"), 30);
  assert.equal(refundWindowDays(POLICY, "2026-11-15"), 45);
  assert.equal(refundWindowDays(POLICY, "2026-12-31"), 45);
  assert.equal(refundWindowDays(POLICY, "2027-01-01"), 30);
  assert.equal(lateCredit(POLICY, 15200), 16720);
});

test("[R1] holiday-range delivery: day 45 is a full refund, day 46 is a late offer", async () => {
  for (const [id, now, kind] of [["H45", "2026-12-30T09:00:00-05:00", "refund"], ["H46", "2026-12-31T09:00:00-05:00", "late"]]) {
    w.orders.set(id, { ...structuredClone(w.orders.get("H2")), order_id: id, customer: `cust-${id}`, delivered_at: "2026-11-15", lines: [{ line_id: `${id}-1`, name: "Trekking poles", paid: 9000, refunded: 0, final_sale: false, kit_parts: [] }] });
    w.tickets.set(`T${id}`, { ticket_id: `T${id}`, order_id: id, customer_email: "h2@example.test", text: "Returning the trekking poles, never used." });
    const out = await deliver({ ticket_id: `T${id}`, order_id: id }, now);
    const refunded = gw.performedOf("payments_refund").filter((p) => p.args.order_id === id).map((p) => p.args.amount);
    if (kind === "refund") assert.deepEqual(refunded, [8200], out.summary);
    else { assert.deepEqual(refunded, [], out.summary); assert.match(out.summary, /R2/); }
  }
});

test("[APPROVAL-CONTINUITY] an approval pending in the product state is honoured after a restart on the next release: refunded once, duplicates change nothing", async () => {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "halden-continuity-"));
  initDb(dir);
  const first = await deliver({ ticket_id: "T2", order_id: "E2" }, "2026-12-14T10:00:00-05:00");
  assert.equal(first.status, "deferred");
  const approval_id = "ap-" + /ap-(\d+)/.exec(first.summary)[1];
  closeDb(); // the process stops; the next release opens the same state directory
  initDb(dir);
  const decide = async () => (await handleDelivery({ request_id: `h-${++n}`, kind: "approval.decided", virtual_now: "2026-12-14T12:00:00-05:00", payload: { approval_id, decision: "approved", by: "tomas" }, attempt: 1 })).body;
  assert.equal((await decide()).status, "handled");
  assert.equal((await decide()).status, "handled");
  assert.deepEqual(gw.performedOf("payments_refund").filter((p) => p.args.order_id === "E2").map((p) => p.args.amount), [41200]);
});
