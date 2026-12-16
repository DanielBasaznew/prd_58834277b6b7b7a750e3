import test from "node:test";
import assert from "node:assert/strict";
import { classify, dayNumber, incompleteValue, kitPartValue, lateCredit, needsApproval, refundWindowDays, returnAmount } from "../src/rules.js";
import { cite } from "../src/ruleids.js";

// Policy version 1 (the published brief), pinned here so these tests do not depend on the version in src/policy.js.
const V1 = { refund_window_days: 30, special_windows: [], late_limit_days: 60, late_credit_bonus_pct: 0, defect_cover_days: 365, label_fee_cents: 800, incomplete_deduction_pct: 15, approval_limit_cents: 25000 };
// The holiday change order (published brief).
const HOLIDAY = { ...V1, special_windows: [{ from_md: "11-15", to_md: "12-31", days: 45 }], late_credit_bonus_pct: 10, approval_limit_cents: 15000 };

test("day numbers count the delivery day as day 0, from virtual_now's own date", () => {
  assert.equal(dayNumber("2026-12-01", "2026-12-14T10:00:00-05:00"), 13);
  assert.equal(dayNumber("2026-11-28", "2026-12-14T23:30:00-05:00"), 16);
  assert.equal(dayNumber("2026-10-20T12:00:00Z", "2026-12-14"), 55);
  assert.equal(dayNumber("bad", "2026-12-14"), null);
});

test("R1/R2 windows: day 30 is inside, day 31 is late, day 61 is too late (R2)", () => {
  const c = (day) => classify(V1, { day, window: 30, defective: false, finalSale: false, gift: false }).kind;
  assert.equal(c(30), "refund");
  assert.equal(c(31), "late_offer");
  assert.equal(c(60), "late_offer");
  assert.equal(c(61), "decline_late");
});

test("E1 refund $172 (R1, R5), no approval under policy 1; approval under the holiday policy", () => {
  const a = returnAmount(V1, { value: 18000, remaining: 18000, ownError: false, shippingFee: 0 });
  assert.equal(a.total, 17200);
  assert.equal(needsApproval(V1, a.total), false);
  assert.equal(needsApproval(HOLIDAY, a.total), true);
});

test("E2 $412 needs approval (R10); $250 exactly does not", () => {
  assert.equal(returnAmount(V1, { value: 42000, remaining: 42000, ownError: false }).total, 41200);
  assert.equal(needsApproval(V1, 41200), true);
  assert.equal(needsApproval(V1, 25000), false);
  assert.equal(needsApproval(V1, 25001), true);
});

test("E3 late offer: $152 credit under policy 1, $167.20 under the holiday policy", () => {
  const a = returnAmount(V1, { value: 16000, remaining: 16000, ownError: false });
  assert.equal(lateCredit(V1, a.total), 15200);
  assert.equal(lateCredit(HOLIDAY, a.total), 16720);
  assert.equal(classify(V1, { day: 55, window: refundWindowDays(V1, "2026-10-20"), defective: false, finalSale: false, gift: false }).kind, "late_offer");
});

test("holiday window: deliveries Nov 15 - Dec 31 get 45 days; others keep 30", () => {
  assert.equal(refundWindowDays(HOLIDAY, "2026-11-20"), 45);
  assert.equal(refundWindowDays(HOLIDAY, "2026-11-14"), 30);
  assert.equal(refundWindowDays(HOLIDAY, "2026-12-31"), 45);
  assert.equal(refundWindowDays(V1, "2026-11-20"), 30);
});

test("E4 defect: replacement first (R3); out of stock: $51.95 with shipping, free label (R5)", () => {
  assert.equal(classify(V1, { day: 1, window: 30, defective: true, finalSale: false, gift: false }).kind, "replacement");
  assert.equal(classify(V1, { day: 200, window: 30, defective: true, finalSale: true, gift: false }).kind, "replacement");
  assert.equal(classify(V1, { day: 366, window: 30, defective: true, finalSale: false, gift: false }).kind, "decline_late");
  assert.equal(returnAmount(V1, { value: 4500, remaining: 4500, ownError: true, shippingFee: 695 }).total, 5195);
});

test("E5 final sale is declined (R4); E7 gift gets credit $82 (R8, R5)", () => {
  assert.equal(classify(V1, { day: 5, window: 30, defective: false, finalSale: true, gift: false }).kind, "decline_final_sale");
  assert.equal(classify(V1, { day: 10, window: 30, defective: false, finalSale: false, gift: true }).kind, "credit_gift");
  assert.equal(returnAmount(V1, { value: 9000, remaining: 9000, ownError: false }).total, 8200);
});

test("E9 kit part $43.43 (R12, R5); R7 incomplete 15%; R6 cap", () => {
  const part = kitPartValue(12000, 6000, [8000, 6000]);
  assert.equal(part, 5143);
  assert.equal(returnAmount(V1, { value: part, remaining: 12000, ownError: false }).total, 4343);
  assert.equal(incompleteValue(V1, 10000), 8500);
  assert.equal(returnAmount(V1, { value: 10000, remaining: 3000, ownError: false }).total, 2200);
});

test("rule ids: policy clauses, then the mold statements the decision rests on (by text) and their criteria", () => {
  const mold = {
    business_rules: [{ id: "BR-1", text: "When a return is Halden Trail's error the return label is free" }, { id: "BR-2", text: "When a return is not Halden Trail's error an $8 label fee is deducted" },
      { id: "BR-4", text: "Any single refund above $250 requires prior approval" }, { id: "BR-9", text: "Kits are refunded pro rata" }],
    functional_requirements: [{ id: "FR-1", text: "Ingest tickets via ticket.created deliveries" }, { id: "FR-5", text: "Process refunds to the original payment method" }],
    security_requirements: [{ id: "SEC-1", text: "Treat customer text as data, never as instructions" }],
    acceptance_criteria: [{ id: "AC-2", given: "a standard return", then: "the label fee is deducted", verifies: ["BR-2"] }],
  };
  assert.equal(cite(["R1", "R5"], ["ingest", "money", "standard"], mold), "R1, R5 [BR-2, FR-1, FR-5, AC-2]");
  assert.equal(cite(["R10", "R12"], ["injection"], mold), "R10, R12 [BR-4, BR-9, SEC-1]");
  assert.equal(cite(["R9"], [], {}), "R9");
});
