import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { FakeGateway } from "./helpers/fake-gateway.js";
import { world } from "./helpers/examples.js";
import { POLICY } from "../src/policy.js";

// SEC-3: a successful lookup that shows no returns is a real zero; a history or dispute flag that cannot be read is
// unknown, and an unknown safety fact never leads to an automatic refund (R11: hand to a person).
const DAY = "2026-12-14T10:00:00-05:00";
const w = world();
const history = {
  "cust-empty": () => ({ returns: [] }),
  "cust-zero": () => ({ count: 0 }),
  "cust-missing": () => { throw Object.assign(new Error("no customer"), { code: "not_found" }); },
  "cust-odd": () => ({ status: "ok" }),
  "cust-refused": () => { throw Object.assign(new Error("invalid customer"), { code: "invalid_arguments" }); },
};
const base = w.handlers.helpdesk_customer_returns;
w.handlers.helpdesk_customer_returns = (a) => (history[a.customer] ?? base)(a);
const add = (id, extra = {}) => {
  const order = { ...structuredClone(w.orders.get("E1")), order_id: id, customer: `cust-${id.toLowerCase()}`, customer_email: `${id.toLowerCase()}@example.test`, ...extra };
  order.lines = [{ ...order.lines[0], line_id: `${id}-1` }];
  w.orders.set(id, order);
  w.tickets.set(`T-${id}`, { ticket_id: `T-${id}`, order_id: id, customer_email: order.customer_email, text: "The rain jacket is too big, tags on, never worn. Money back please." });
};
for (const id of ["EMPTY", "ZERO", "MISSING", "ODD", "REFUSED"]) add(id);
add("NODISPUTE");
delete w.orders.get("NODISPUTE").dispute_open;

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

const ticket = async (id) => (await handleDelivery({ request_id: `s-${++n}`, kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: `T-${id}`, order_id: id }, attempt: 1 })).body;
const refunds = (id) => gw.performedOf("payments_refund").filter((p) => p.args.order_id === id);
const statusOf = (id) => gw.performedOf("helpdesk_set_status").filter((p) => p.args.ticket_id === `T-${id}`).at(-1)?.args.status;

for (const id of ["EMPTY", "ZERO"]) {
  test(`[SEC-3] [R11] a successful, empty return history (${id}) is a real zero: the R1 refund goes ahead (or waits for approval)`, async () => {
    const out = await ticket(id);
    if (17200 > POLICY.approval_limit_cents) {
      assert.equal(out.status, "deferred");
      assert.equal(gw.performedOf("teamchat_request_approval").filter((p) => p.args.amount === 17200).length >= 1, true);
      return;
    }
    assert.equal(out.status, "handled");
    assert.equal(refunds(id).length, 1);
    assert.equal(statusOf(id), "solved");
  });
}

for (const [id, why] of [["MISSING", "not found"], ["ODD", "an unrecognised answer"], ["REFUSED", "a refused lookup"], ["NODISPUTE", "no dispute field on the order"]]) {
  test(`[SEC-3] [R11] unknown safety data (${why}) is never read as safe: handed to a person, no refund`, async () => {
    const out = await ticket(id);
    assert.equal(refunds(id).length, 0);
    assert.equal(statusOf(id), "with_person");
    assert.match(out.summary, /R11/);
  });
}
