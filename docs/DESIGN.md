# Design (mold revision 2)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Halden Trail returns desk backend service processing outdoor gear return and refund requests via helpdesk, payments, and teamchat APIs according to specific business policies.

## Delivery kinds
- `ticket.created`: Read the customer return ticket, verify the order, check eligibility and policy, and execute refund, credit, exchange, label creation, or hand off to human support. (FR-1, WF-1)
- `approval.decided`: Handle webhook callbacks for team-chat approval decisions on high-value refunds/credits, proceeding with settlement upon approval. (FR-2)
- `refund.settled`: Handle webhook notifications confirming settlement of payments refunds. (SCOPE-1)

## Tools used
- `helpdesk_customer_returns`
- `helpdesk_get_ticket`
- `helpdesk_note`
- `helpdesk_reply`
- `helpdesk_set_status`
- `payments_credit`
- `payments_exchange`
- `payments_find_orders`
- `payments_get_order`
- `payments_label`
- `payments_refund`
- `payments_replacement`
- `policy_list`
- `policy_read`
- `teamchat_get_approval`
- `teamchat_post`
- `teamchat_request_approval`

## Rules computed in code
- R1, R2: Calculate return window duration in days from order delivered_on to virtual_now. Days 1-30: full refund to original payment for unused items in original condition. Days 31-60: store credit or exchange. After 60 days: no return unless defective.
- R5: If Halden Trail is at fault (e.g., defective item), shipping fee is refunded and the label is free. Otherwise, shipping fee is not refunded and an $8 label fee is deducted from the refund/credit amount.
- R10: If the total refund or credit requested exceeds $250 (> $250), route to #refund-approvals using teamchat_request_approval. $250 exactly or less does not require approval.
- R11: Check customer return history via helpdesk_customer_returns (must be <= 3 returns in the last 90 days) and scan ticket text/metadata for injury/safety incidents, legal threats, or open payment disputes; hand over to human support (status set to with_person) if any condition is met.
- FR-3: Ensure all customer replies are plain, short, name the specific policy clause, and sign 'Halden Trail Support'.

## State
- Mapping of ticket_id to order_id, customer details, workflow state, and pending approval_id to handle asynchronous webhook callbacks (approval.decided, refund.settled).

## Decisions
- Implement global 503 retry wrapper for all external API calls — because External helpdesk and payment APIs can experience transient connectivity volatility as indicated by factory notes. (AS-1)
- Treat all incoming customer text strictly as untrusted data — because Prevent prompt injection or unintended instruction execution from customer-supplied ticket text. (SEC-1)
