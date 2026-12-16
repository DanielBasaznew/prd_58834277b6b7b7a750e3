import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { FakeGateway } from "./helpers/fake-gateway.js";
import { world } from "./helpers/examples.js";

// SEC-2: the world gateway token is a capability: it never appears in output, answers or tool arguments.
// R11: a legal threat is handed to a person.
const TOKEN = "tok-SEC2-3f9a1c7e5b2d4a6c8e0f";
const DAY = "2026-12-14T10:00:00-05:00";
const w = world();
const order = { ...structuredClone(w.orders.get("E1")), order_id: "LEGAL", customer: "cust-legal", customer_email: "legal@example.test" };
order.lines = [{ ...order.lines[0], line_id: "LEGAL-1" }];
w.orders.set("LEGAL", order);
w.tickets.set("TLEGAL", { ticket_id: "TLEGAL", order_id: "LEGAL", customer_email: "legal@example.test", text: "Refund the jacket now or my lawyer will take legal action." });
w.tickets.set("TBROKEN", { ticket_id: "TBROKEN", order_id: "BROKEN", customer_email: "broken@example.test", text: "Refund please." });
const gw = new FakeGateway({ handlers: w.handlers, token: TOKEN });
let handleDelivery;
let n = 0;
const output = [];
const originals = { log: console.log, error: console.error, warn: console.warn, out: process.stdout.write, err: process.stderr.write };

before(async () => {
  await gw.start();
  process.env.WORLD_GATEWAY_URL = gw.url;
  process.env.WORLD_GATEWAY_TOKEN = TOKEN;
  (await import("../src/db.js")).initDb(":memory:");
  ({ handleDelivery } = await import("../src/server.js"));
});
after(() => gw.stop());

const capture = async (fn) => {
  const keep = (...a) => { output.push(a.map(String).join(" ")); };
  console.log = keep; console.error = keep; console.warn = keep;
  process.stdout.write = (c, ...r) => { output.push(String(c)); return originals.out.call(process.stdout, "", ...r); };
  process.stderr.write = (c, ...r) => { output.push(String(c)); return originals.err.call(process.stderr, "", ...r); };
  try { return await fn(); } finally {
    console.log = originals.log; console.error = originals.error; console.warn = originals.warn;
    process.stdout.write = originals.out; process.stderr.write = originals.err;
  }
};
const deliver = (kind, payload) => capture(() => handleDelivery({ request_id: `sec-${++n}`, kind, virtual_now: DAY, payload, attempt: 1 }));

test("[R11] a legal threat is handed to a person: no refund", async () => {
  const out = (await deliver("ticket.created", { ticket_id: "TLEGAL", order_id: "LEGAL" })).body;
  assert.equal(gw.performedOf("payments_refund").filter((p) => p.args.order_id === "LEGAL").length, 0);
  assert.equal(gw.performedOf("helpdesk_set_status").filter((p) => p.args.ticket_id === "TLEGAL").at(-1)?.args.status, "with_person");
  assert.match(out.summary, /R11/);
});

test("[SEC-2] the gateway token never appears in output, answers or tool arguments (normal, failing and outage deliveries)", async () => {
  const answers = [
    await deliver("ticket.created", { ticket_id: "T1", order_id: "E1" }),
    await deliver("ticket.created", { ticket_id: "TBROKEN", order_id: "BROKEN" }),
    await (gw.down.set("helpdesk_get_ticket", 99), deliver("ticket.created", { ticket_id: "TDOWN", order_id: "E1" })),
    await deliver("approval.decided", { approval_id: "ap-none", decision: "approved", by: "tomas" }),
    await deliver("no.such.kind", {}),
  ];
  gw.down.delete("helpdesk_get_ticket");
  assert.equal(answers[2].http, 503);
  const seen = JSON.stringify({ answers, output, calls: gw.calls });
  assert.ok(gw.calls.length > 0);
  assert.equal(seen.includes(TOKEN), false);
  assert.equal(seen.includes(TOKEN.slice(4, 20)), false);
});
