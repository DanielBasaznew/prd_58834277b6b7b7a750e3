import http from "node:http";
import { initDb, storeDecision, storedByBusiness, storedByRequest } from "./db.js";
import { Unavailable, isTemporary, withBudget } from "./services.js";
import { processApprovalDecided, processTicketCreated, toPerson, warmPolicy } from "./workflow.js";

const PORT = process.env.PORT || 3000;
const VERSION = process.env.PRODUCT_VERSION || "0.0.0";
const STATE_DIR = process.env.PRODUCT_STATE_DIR || ".";

initDb(STATE_DIR);

const KINDS = new Set(["ticket.created", "approval.decided"]);
const MAX_BODY = 1_000_000;

/** The business event a delivery is about: a re-delivery under a new request_id answers its stored decision. */
export function businessId(kind, payload) {
  const p = payload ?? {};
  if (kind === "ticket.created") {
    const id = p.ticket_id ?? p.ticket?.ticket_id ?? p.id;
    return id ? `ticket:${id}` : null;
  }
  if (kind === "approval.decided") {
    const id = p.approval_id ?? p.id ?? p.approval?.approval_id;
    return id ? `approval:${id}` : null;
  }
  return null;
}

// One delivery per business event at a time in this process (a concurrent duplicate waits and then reads the decision).
const running = new Map();
async function exclusive(key, fn) {
  if (!key) return fn();
  while (running.has(key)) await running.get(key).catch(() => undefined);
  const p = fn();
  running.set(key, p);
  try { return await p; } finally { running.delete(key); }
}

function clip(result) {
  const status = ["handled", "deferred", "rejected"].includes(result?.status) ? result.status : "rejected";
  return { status, summary: String(result?.summary ?? "").slice(0, 2000) };
}

export async function handleDelivery(delivery) {
  const { request_id: requestId, kind, virtual_now: now, payload } = delivery ?? {};
  if (!requestId || typeof requestId !== "string" || !kind) return { http: 400, body: { status: "rejected", summary: "Missing request_id or kind." } };
  const earlier = storedByRequest(requestId);
  if (earlier) return { http: 200, body: earlier };
  if (!KINDS.has(kind)) {
    const body = { status: "rejected", summary: `Unknown delivery kind ${String(kind).slice(0, 60)}: not handled.` };
    storeDecision(requestId, null, body, { business: false });
    return { http: 200, body };
  }
  const business = businessId(kind, payload);
  return exclusive(business, async () => {
    const again = storedByRequest(requestId);
    if (again) return { http: 200, body: again };
    const decided = business ? storedByBusiness(business) : undefined;
    if (decided) {
      // The same event under a new request_id: the first decision, nothing repeated in the world.
      storeDecision(requestId, business, decided, { business: false });
      return { http: 200, body: decided };
    }
    let result;
    try {
      result = await withBudget(() => (kind === "ticket.created" ? processTicketCreated(payload ?? {}, String(now ?? "")) : processApprovalDecided(payload ?? {})));
    } catch (error) {
      if (error instanceof Unavailable || isTemporary(error)) {
        // A client service is unavailable: no final answer, so the delivery is retried (never "deferred" for an outage).
        return { http: 503, body: { status: "rejected", summary: "A client service is temporarily unavailable; please retry." } };
      }
      console.error(`delivery ${requestId} failed: ${String(error?.message ?? error).slice(0, 300)}`);
      // A ticket the desk cannot finish goes to a person rather than looping on retries.
      const ticketId = kind === "ticket.created" ? business?.slice("ticket:".length) : undefined;
      try {
        if (!ticketId) throw error;
        result = await toPerson(ticketId, `the automated desk could not finish it (${String(error?.code ?? "error").slice(0, 60)})`);
      } catch (fallbackError) {
        if (isTemporary(fallbackError)) return { http: 503, body: { status: "rejected", summary: "A client service is temporarily unavailable; please retry." } };
        // Not stored: a later delivery may complete it (state-changing calls are keyed by facts, so nothing repeats).
        return { http: 500, body: { status: "rejected", summary: `Could not complete: ${String(error?.code ?? "error").slice(0, 60)}.` } };
      }
    }
    const body = clip(result);
    // A deferred ticket is final for the ticket (the approval finishes it); a re-delivered ticket must not ask again.
    storeDecision(requestId, business, body, { business: body.status !== "rejected" });
    return { http: 200, body };
  });
}

const server = http.createServer(async (req, res) => {
  const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") return send(200, { status: "ok", version: VERSION });
  if (req.method === "POST" && url.pathname === "/deliver") {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return send(413, { status: "rejected", summary: "Body too large." });
      chunks.push(chunk);
    }
    let delivery;
    try { delivery = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(400, { status: "rejected", summary: "Invalid JSON." }); }
    const out = await handleDelivery(delivery);
    return send(out.http, out.body);
  }
  return send(404, { status: "rejected", summary: "Not found." });
});

if (process.argv[1] === import.meta.filename) {
  server.listen(Number.parseInt(String(PORT), 10), "127.0.0.1", () => {
    console.log(`Halden Trail returns desk ${VERSION} listening on 127.0.0.1:${PORT}`);
    // Read the policy pages once before the first delivery (a version starts before the live switch).
    warmPolicy();
  });
}

export { server };
