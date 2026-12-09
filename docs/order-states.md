# Order states

| From                  | To        | Who                            | Event                                     |
| --------------------- | --------- | ------------------------------ | ----------------------------------------- |
| (placed)              | new       | guest, `POST /orders`          | `order.created`                           |
| new                   | preparing | `console.status`               | `order.status_changed`                    |
| preparing             | ready     | `console.status`               | `order.status_changed`                    |
| ready                 | collected | `console.status`               | `order.collected`, `order.status_changed` |
| open                  | paid      | `console.status`               | `order.status_changed`                    |
| new, preparing, ready | cancelled | `orders.cancel`, with a reason | `order.cancelled`, `order.status_changed` |

- Pickup orders go new → preparing → ready → collected. Tickets go open → paid.
- collected, paid and cancelled are end states.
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
