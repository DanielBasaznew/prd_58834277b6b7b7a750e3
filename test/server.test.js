import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { FakeGateway } from "./helpers/fake-gateway.js";
import { world } from "./helpers/examples.js";
process.env.HALDEN_RETRY_BASE_MS ??= "5"; // fast backoff in tests (the product default is 500 ms)

const DAY = "2026-12-14T10:00:00-05:00";
const w = world();
const gw = new FakeGateway({ handlers: w.handlers });
let server;
let base;

before(async () => {
  await gw.start();
  process.env.WORLD_GATEWAY_URL = gw.url;
  process.env.WORLD_GATEWAY_TOKEN = "test-token";
  process.env.PRODUCT_VERSION = "9.9.9";
  const db = await import("../src/db.js");
  db.initDb(":memory:");
  ({ server } = await import("../src/server.js"));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); await gw.stop(); });

const post = async (body) => {
  const res = await fetch(`${base}/deliver`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { code: res.status, body: await res.json() };
};

test("GET /health reports the version", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", version: "9.9.9" });
});

test("unknown kinds are rejected; bad JSON is 400", async () => {
  const out = await post({ request_id: "u1", kind: "weird.kind", virtual_now: DAY, payload: {} });
  assert.equal(out.code, 200);
  assert.equal(out.body.status, "rejected");
  const res = await fetch(`${base}/deliver`, { method: "POST", body: "{" });
  assert.equal(res.status, 400);
});

test("[DUPLICATE] same request_id, and the same ticket under a new request_id, answer the first decision and change nothing", async () => {
  const first = await post({ request_id: "a1", kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: "T5", order_id: "E5" } });
  assert.equal(first.body.status, "handled");
  const performed = gw.performed.length;
  const same = await post({ request_id: "a1", kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: "T5", order_id: "E5" } });
  const redelivered = await post({ request_id: "a2", kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: "T5", order_id: "E5" } });
  assert.deepEqual(same.body, first.body);
  assert.deepEqual(redelivered.body, first.body);
  assert.equal(gw.performed.length, performed);
});

test("[DUPLICATE] [IDEMPOTENCY] concurrent duplicates of one ticket perform it once", async () => {
  const outs = await Promise.all([1, 2, 3].map((i) => post({ request_id: `c${i}`, kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: "T7", order_id: "E7" } })));
  assert.ok(outs.every((o) => o.body.summary === outs[0].body.summary));
  assert.equal(gw.performedOf("payments_credit").filter((p) => p.args.order_id === "E7").length, 1);
});

test("[OUTAGE] a help-desk outage answers 503 (no final answer, not deferred); the retry completes it once", async () => {
  gw.down.set("helpdesk_get_ticket", 8); // as long as every try the delivery makes (8)
  const down = await post({ request_id: "o1", kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: "T9", order_id: "E9" } });
  assert.equal(down.code, 503);
  assert.notEqual(down.body.status, "deferred");
  const retry = await post({ request_id: "o1", kind: "ticket.created", virtual_now: DAY, payload: { ticket_id: "T9", order_id: "E9" } });
  assert.equal(retry.code, 200);
  assert.equal(retry.body.status, "handled");
  assert.deepEqual(gw.performedOf("payments_refund").filter((p) => p.args.order_id === "E9").map((p) => p.args.amount), [4343]);
});

test("a refund schema with a shipping field gets the item amount and the shipping fee in one call", async () => {
  const { fitArgs, hasArg } = await import("../src/services.js");
  const schema = { type: "object", properties: { order_id: { type: "string" }, line_id: { type: "string" }, amount_cents: { type: "integer" }, include_shipping: { type: "boolean" }, idempotency_key: { type: "string" } } };
  assert.equal(hasArg(schema, "shipping"), true);
  assert.deepEqual(fitArgs(schema, { order_id: "E4", line_id: "E4-1", amount: 4500, shipping: 695, reason: "x", idempotency_key: "never" }),
    { order_id: "E4", line_id: "E4-1", amount_cents: 4500, include_shipping: true });
});
