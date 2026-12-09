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
