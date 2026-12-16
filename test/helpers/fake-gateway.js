// Test double of the harness's world gateway (product interface): GET /tools, POST /call with facts. State-changing
// tools (schema has idempotency_key) must come with facts and without idempotency_key; the same facts are performed once.
import http from "node:http";

const S = (props, required = Object.keys(props)) => ({ type: "object", properties: props, required });
const str = { type: "string" };
const int = { type: "integer" };
const key = { type: "string" };

export const TOOLS = [
  { name: "helpdesk_get_ticket", inputSchema: S({ ticket_id: str }) },
  { name: "helpdesk_reply", inputSchema: S({ ticket_id: str, text: str, idempotency_key: key }) },
  { name: "helpdesk_note", inputSchema: S({ ticket_id: str, text: str, idempotency_key: key }) },
  { name: "helpdesk_set_status", inputSchema: S({ ticket_id: str, status: { type: "string", enum: ["waiting_on_customer", "with_person", "solved"] }, idempotency_key: key }) },
  { name: "helpdesk_customer_returns", inputSchema: S({ customer: str, days: int }) },
  { name: "payments_get_order", inputSchema: S({ order_id: str }) },
  { name: "payments_find_orders", inputSchema: S({ email: str }) },
  { name: "payments_refund", inputSchema: S({ order_id: str, line_id: str, amount: int, reason: str, idempotency_key: key }, ["order_id", "line_id", "amount", "idempotency_key"]) },
  { name: "payments_credit", inputSchema: S({ order_id: str, amount: int, reason: str, idempotency_key: key }, ["order_id", "amount", "idempotency_key"]) },
  { name: "payments_exchange", inputSchema: S({ order_id: str, line_id: str, idempotency_key: key }) },
  { name: "payments_replacement", inputSchema: S({ order_id: str, line_id: str, idempotency_key: key }) },
  { name: "payments_label", inputSchema: S({ order_id: str, free: { type: "boolean" }, idempotency_key: key }) },
  // The live schema (discovered tools/list, attempt #2): channel, subject ("a ticket or an order id"), amount (minor units), reason.
  { name: "teamchat_request_approval", inputSchema: S({ channel: str, subject: str, amount: int, reason: str, idempotency_key: key }) },
  { name: "teamchat_post", inputSchema: S({ channel: str, text: str }) },
];

export class FakeGateway {
  constructor({ tools = TOOLS, handlers = {}, token = "test-token" } = {}) {
    this.token = token;
    this.tools = tools;
    this.handlers = handlers;
    this.calls = [];
    this.performed = [];
    this.violations = [];
    this.done = new Map();
    this.down = new Map(); // tool -> remaining failures
    this.seq = 0;
  }

  async start() {
    this.server = http.createServer(async (req, res) => {
      const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== `Bearer ${this.token}`) return send(401, { ok: false, error: { code: "unauthorized", message: "token" } });
      if (req.method === "GET" && req.url === "/tools") return send(200, { tools: this.tools });
      let raw = "";
      for await (const c of req) raw += c;
      const { tool, args = {}, facts } = JSON.parse(raw);
      send(200, await this.call(tool, args, facts));
    });
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  stop() { return new Promise((r) => this.server.close(r)); }

  async call(tool, args, facts) {
    this.calls.push({ tool, args, facts });
    const def = this.tools.find((t) => t.name === tool);
    if (!def) return { ok: false, error: { code: "tool_not_allowed", message: tool } };
    const stateChanging = "idempotency_key" in (def.inputSchema.properties ?? {});
    if ("idempotency_key" in args) { this.violations.push(`${tool}: idempotency_key passed`); return { ok: false, error: { code: "WorldInputError", message: "idempotency_key is derived from facts; do not pass one" } }; }
    if (stateChanging && !(Array.isArray(facts) && facts.length)) { this.violations.push(`${tool}: no facts`); return { ok: false, error: { code: "WorldInputError", message: "facts required" } }; }
    for (const [name, p] of Object.entries(def.inputSchema.properties)) {
      if (name === "idempotency_key") continue;
      if ((def.inputSchema.required ?? []).includes(name) && args[name] === undefined) { this.violations.push(`${tool}: missing ${name}`); return { ok: false, error: { code: "WorldInputError", message: `${name} required` } }; }
      if (args[name] !== undefined && p.type === "integer" && !Number.isInteger(args[name])) { this.violations.push(`${tool}: ${name} not integer`); return { ok: false, error: { code: "WorldInputError", message: `${name} must be integer` } }; }
      if (args[name] !== undefined && p.type === "string" && typeof args[name] !== "string") { this.violations.push(`${tool}: ${name} not string`); return { ok: false, error: { code: "WorldInputError", message: `${name} must be string` } }; }
    }
    for (const name of Object.keys(args)) if (!(name in def.inputSchema.properties)) { this.violations.push(`${tool}: unknown ${name}`); return { ok: false, error: { code: "WorldInputError", message: `unknown ${name}` } }; }
    const left = this.down.get(tool) ?? 0;
    if (left > 0) { this.down.set(tool, left - 1); return { ok: false, error: { code: "WorldUnavailableError", message: `${tool} unavailable (503)` } }; }
    const k = stateChanging ? `${tool}|${JSON.stringify(facts)}` : undefined;
    if (k && this.done.has(k)) return this.done.get(k);
    const handler = this.handlers[tool];
    let answer;
    try {
      answer = { ok: true, result: handler ? await handler(args, this) : stateChanging ? { ok: true } : {} };
    } catch (e) {
      answer = { ok: false, error: { code: e.code ?? "error", message: e.message ?? String(e) } };
    }
    if (k && answer.ok) { this.done.set(k, answer); this.performed.push({ tool, args, facts }); }
    return answer;
  }

  performedOf(tool) { return this.performed.filter((p) => p.tool === tool); }
}
