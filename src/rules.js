// Pure policy arithmetic (R1-R12): no I/O, no machine clock. Every function takes the policy it applies, so tests can
// pin a policy version and a change order only edits src/policy.js. Amounts are integer US cents.

/** "YYYY-MM-DD" parts of a date as written (an ISO date or date-time); the local date of virtual_now is the business date. */
export function ymd(value) {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ""));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]), md: `${m[2]}-${m[3]}` };
}

/** Day number of `now` counted from the delivery date (the day of delivery is day 0). null when a date is unreadable. */
export function dayNumber(deliveredAt, now) {
  const a = ymd(deliveredAt);
  const b = ymd(now);
  if (!a || !b) return null;
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
}

/** R1 refund window for a delivery date: a change order's special window when the delivery falls in it, else the default. */
export function refundWindowDays(policy, deliveredAt) {
  const d = ymd(deliveredAt);
  for (const w of policy.special_windows ?? []) {
    if (d && d.md >= w.from_md && d.md <= w.to_md) return w.days;
  }
  return policy.refund_window_days;
}

/** R12: a kit part's value = kit price x part list price / sum of the kit's list prices (rounded to the cent). */
export function kitPartValue(kitPaid, partList, allLists) {
  const total = allLists.reduce((n, p) => n + p, 0);
  if (!(total > 0)) return kitPaid;
  return Math.round((kitPaid * partList) / total);
}

/** R7: 15% (policy) deduction on an item returned without parts it was sold with. */
export function incompleteValue(policy, value) {
  return Math.round(value * (100 - policy.incomplete_deduction_pct) / 100);
}

/**
 * The amount of a return (R5, R6): item value less the label fee when it is not Halden Trail's error, never more than
 * what remains paid on the line; the original shipping fee is added back when it is Halden Trail's error.
 * Returns { item, shipping, total } in cents.
 */
export function returnAmount(policy, { value, remaining, ownError, shippingFee }) {
  const fee = ownError ? 0 : policy.label_fee_cents;
  const item = Math.max(0, Math.min(value, remaining) - fee);
  const shipping = ownError ? Math.max(0, shippingFee ?? 0) : 0;
  return { item, shipping, total: item + shipping };
}

/** R2 (change orders): late-return store credit bonus, after the label fee. */
export function lateCredit(policy, amount) {
  return Math.round(amount * (100 + (policy.late_credit_bonus_pct ?? 0)) / 100);
}

/** R10: true when a single refund or credit must wait for approval ($250 exactly does not, under policy 1). */
export function needsApproval(policy, amount) {
  return amount > policy.approval_limit_cents;
}

/**
 * The outcome class of a return, from the facts (R1-R4, R8). One of:
 * replacement (R3), decline_final_sale (R4), credit_gift (R8), refund (R1), late_offer (R2), decline_late (R2).
 */
export function classify(policy, { day, window, defective, finalSale, gift }) {
  if (defective && day !== null && day <= policy.defect_cover_days) return { kind: "replacement", rules: ["R3", "R5"] };
  if (finalSale) return { kind: "decline_final_sale", rules: ["R4"] };
  if (day === null) return { kind: "unknown_date", rules: [] };
  if (gift && day <= policy.late_limit_days) return { kind: "credit_gift", rules: ["R8", "R5"] };
  if (day <= window) return { kind: "refund", rules: ["R1", "R5"] };
  if (day <= policy.late_limit_days) return { kind: "late_offer", rules: ["R2", "R5"] };
  return { kind: "decline_late", rules: ["R2"] };
}

export const money = (cents) => `$${(cents / 100).toFixed(2)}`;
