// Halden Trail returns policy in force for THIS version: the holiday returns policy (change order, published brief):
// orders delivered November 15 to December 31 get 45 days for a full refund (others keep 30); store credit for late
// returns gets a 10% bonus on the credit amount, after the label fee; the approval limit drops to $150.
// Everything else is policy version 1. Amounts are integer US cents.
export const POLICY = Object.freeze({
  version: "holiday",
  refund_window_days: 30,
  special_windows: [{ from_md: "11-15", to_md: "12-31", days: 45 }],
  late_limit_days: 60,
  late_credit_bonus_pct: 10,
  defect_cover_days: 365,
  label_fee_cents: 800,
  incomplete_deduction_pct: 15,
  approval_limit_cents: 15000,
  approval_channel: "#refund-approvals",
  max_returns: 3,
  returns_period_days: 90,
});
