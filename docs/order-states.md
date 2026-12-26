# Order states

| From                  | To        | Who                            | Event                                     |
| --------------------- | --------- | ------------------------------ | ----------------------------------------- |
| (placed)              | new       | guest, `POST /orders`          | `order.created`                           |
| new                   | preparing | `console.status`               | `order.status_changed`                    |
| preparing             | ready     | `console.status`               | `order.status_changed`                    |
| ready                 | collected | `console.status`               | `order.collected`, `order.status_changed` |
| open                  | paid      | `console.status`, or a payment | `order.status_changed`, `ticket.settled`  |
| new, preparing, ready | cancelled | `orders.cancel`, with a reason | `order.cancelled`, `order.status_changed` |

- Pickup orders go new → preparing → ready → collected. Tickets go open → paid.
- collected, paid and cancelled are end states.
- `ticket.settled` tells reports the sale of a bar, table or phone bill: total, channel, number, business day and lines. It is sent once, in the transaction that closes the bill, not for demo orders and not for orders that `order.created` announced. It is not a fiscal ticket, and fiscal does not listen to it.
- Any other move answers 409 `invalid_transition` with `from` and `to`.
- Cancelling frees the order's place in its pickup slot.
- The rules live in `src/domain/order-state.ts`.

## Ticket lines

Staff with `orders.take` open bar, table and phone tickets (`POST /staff/orders`) and work on their lines.

| Action                | Who                               | Rule                                                   |
| --------------------- | --------------------------------- | ------------------------------------------------------ |
| Add lines             | `orders.take`                     | Only on an open ticket, priced from the catalog copy   |
| Change qty or note    | `orders.take`                     | Only unsent lines, with the line's `version`           |
| Remove an unsent line | `orders.take`                     | With the line's `version`                              |
| Void a sent line      | `orders.take` and `orders.cancel` | With the line's `version` and a reason; the line stays |
| Send to the kitchen   | `orders.take`                     | Stamps `sent_at`, publishes one `order.items_sent`     |
| Mark a line served    | `console.status`                  | Only sent lines                                        |

- An open ticket with sent lines neither served nor voided cannot move to paid: 409 `lines_pending`.
- A line edited from two tablets with the same `version` answers 409 `stale_version` to the second one.
- The rules live in `src/application/tickets.service.ts`.

## Payment state

Ordering never reads the payments database. It consumes `payment.succeeded`, `payment.refunded` and `payment.comped` from `ordering.payments` and keeps, on each order, `paid_cents`, `refunded_cents`, `comped_cents`, `payment_status` and `paid_at`.

| `payment_status` | Meaning                                                              |
| ---------------- | -------------------------------------------------------------------- |
| unpaid           | nothing kept and nothing comped                                      |
| partial          | something is kept or comped, but less than the total                 |
| paid             | paid minus refunded (never below zero) plus comped reaches the total |
| refunded         | something was paid and it was all refunded, with nothing comped      |

- Each payment, refund and comp is stored once by its own id in `order_payment_facts`; the totals are summed from those rows. A message or an event delivered twice, a refund that arrives before its payment, or two events at the same moment give the same result.
- An open ticket moves to `paid` when the order becomes `paid`, even with lines still in the kitchen, because the money is taken. The timeline shows a `system` entry and `order.status_changed` is published. A later refund never reopens it.
- Pickup orders keep their status (new → collected); only `payment_status` changes. A cancelled order still records its money.
- A non-positive amount changes nothing. An event for an unknown order or an order of another venue fails: the consumer retries it 5 times (1 s, 10 s, 60 s, 5 min) and then parks it in `ordering.payments.dlq`.
- The rules live in `src/domain/payment-status.ts` and `src/application/order-payments.service.ts`.

## Before you bring this version into a running system

Reports first, then ordering:

1. Update bp-reports to a version that listens to `ticket.settled`, and wait until it is healthy. Its queue `reports.events` must be bound to `ticket.settled`.
2. Only then update ordering.

The other way round, nobody listens to the first bills and their sales are missing in the reports. A rebuild of the reports brings them back (`docs/runbook-rebuild.md` in bp-reports).
