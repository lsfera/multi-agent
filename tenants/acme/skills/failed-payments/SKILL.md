---
name: failed-payments
description: A declined card or an order with status payment_failed
---
Company rules for a failed payment (invented, for the example).

- The service stays on for 14 days after the failed order's date. It is paused after that, and nothing is deleted.
- We retry the card once, 3 business days after the failure. The customer can also update the card and retry at once.
- A valid card is often declined by the bank's own checks: ask the customer to approve the charge with their bank.
- Never ask for a card number, and never take one in a ticket.
