// Durable state in PRODUCT_STATE_DIR (shared by two versions during a switch, so the tables only ever grow compatibly).
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";

let db = null;

export function initDb(stateDir) {
  if (db) return db;
  const dir = stateDir || process.env.PRODUCT_STATE_DIR || ".";
  let file = ":memory:";
  if (dir !== ":memory:") {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, "halden.db");
  }
  db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS decisions (
      request_id TEXT PRIMARY KEY,
      business_id TEXT,
      result_json TEXT,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS business_decisions (
      business_id TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS money_intents (
      ticket_id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_approvals (
      approval_id TEXT PRIMARY KEY,
      ticket_id TEXT,
      order_id TEXT,
      amount INTEGER,
      payload_json TEXT,
      status TEXT,
      created_at TEXT
    );
  `);
  return db;
}

export function getDb() {
  if (!db) initDb();
  return db;
}

/** For tests: forget the open database. */
export function closeDb() {
  try { db?.close(); } catch { /* already closed */ }
  db = null;
}

export function storedByRequest(requestId) {
  const row = getDb().prepare("SELECT result_json FROM decisions WHERE request_id = ?").get(requestId);
  return row ? JSON.parse(row.result_json) : undefined;
}

export function storedByBusiness(businessId) {
  const row = getDb().prepare("SELECT result_json FROM business_decisions WHERE business_id = ?").get(businessId);
  return row ? JSON.parse(row.result_json) : undefined;
}

/** Stores a final answer under its request_id and (when it is final for the business event) under its business id. */
export function storeDecision(requestId, businessId, result, { business = true } = {}) {
  const json = JSON.stringify(result);
  const d = getDb();
  d.prepare("INSERT OR IGNORE INTO decisions (request_id, business_id, result_json, created_at) VALUES (?, ?, ?, datetime('now'))").run(requestId, businessId, json);
  if (business && businessId) d.prepare("INSERT OR IGNORE INTO business_decisions (business_id, result_json, created_at) VALUES (?, ?, datetime('now'))").run(businessId, json);
}

export function moneyIntent(ticketId) {
  const row = getDb().prepare("SELECT payload_json FROM money_intents WHERE ticket_id = ?").get(ticketId);
  return row ? JSON.parse(row.payload_json) : undefined;
}

export function saveMoneyIntent(action) {
  getDb().prepare("INSERT OR IGNORE INTO money_intents (ticket_id, payload_json) VALUES (?, ?)")
    .run(action.ticket_id, JSON.stringify(action));
  return moneyIntent(action.ticket_id);
}

export function savePending(approvalId, action) {
  getDb().prepare(`INSERT OR IGNORE INTO pending_approvals (approval_id, ticket_id, order_id, amount, payload_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'))`).run(approvalId, action.ticket_id, action.order_id, action.amount, JSON.stringify(action));
}

export function pendingApproval(approvalId) {
  const row = getDb().prepare("SELECT * FROM pending_approvals WHERE approval_id = ?").get(approvalId);
  return row ? { ...row, action: JSON.parse(row.payload_json) } : undefined;
}

export function pendingForTicket(ticketId) {
  const row = getDb().prepare("SELECT * FROM pending_approvals WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 1").get(ticketId);
  return row ? { ...row, action: JSON.parse(row.payload_json) } : undefined;
}

export function markApproval(approvalId, status) {
  getDb().prepare("UPDATE pending_approvals SET status = ? WHERE approval_id = ?").run(status, approvalId);
}
