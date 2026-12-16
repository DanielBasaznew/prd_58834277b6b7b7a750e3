// Halden Trail returns policy in force for THIS version: version 1 (the published brief, R1-R12).
// A change order replaces this file only (for example the holiday policy), so every rule reads its numbers here.
// Amounts are integer US cents.
export const POLICY = Object.freeze({
  version: "1",
  /** R1: full refund within this many days of delivery (the day of delivery is day 0). */
  refund_window_days: 30,
  /** Change orders may give deliveries in a date range a longer refund window: { from_md: "MM-DD", to_md: "MM-DD", days }. */
  special_windows: [],
  /** R2: store credit or an exchange up to this day. */
  late_limit_days: 60,
  /** R2 (change orders): bonus on late-return store credit, in percent, applied after the label fee. */
  late_credit_bonus_pct: 0,
  /** R3: defects are covered this long from delivery. */
  defect_cover_days: 365,
  /** R5: label fee deducted once per return when the return is not Halden Trail's error. */
  label_fee_cents: 800,
  /** R7: deduction on an item returned without parts it was sold with. */
  incomplete_deduction_pct: 15,
  /** R10: any single refund or credit ABOVE this waits for approval. */
  approval_limit_cents: 25000,
  approval_channel: "#refund-approvals",
  /** R11: more than this many returns by the customer in the last `returns_period_days` days goes to a person. */
  max_returns: 3,
  returns_period_days: 90,
});
