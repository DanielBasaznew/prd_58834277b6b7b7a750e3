# #3 Implement high-value approval workflow

- State: open
- Order: halden-order-1
- Run: 01a27f5d-881d-70b5-933a-9548d735629e
- Requirements: FR-2, R10
- Acceptance criteria: E2
- Opened: 2026-12-16T15:04:21.496Z

Add logic to detect if a refund/credit exceeds $250 and interface with the #refund-approvals channel via the teamchat API. Manage the state transition for approvals until the 'approval.decided' webhook is processed.
