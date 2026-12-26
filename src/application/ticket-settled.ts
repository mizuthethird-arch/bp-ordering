import { createOutbox } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

/** The digits of an order number: "12" and "B-12" give 12, "demo" gives 0. Reports reads numbers the same way. */
function orderNumber(text: string): number {
  return Number(text.replace(/\D/g, ''));
}

/**
 * Tells reports about the sale of a bar, table or phone bill. Call it once, in the transaction that moves the bill
 * from open to paid. Other channels and demo orders send nothing: `order.created` announced the first, reports leaves
 * the second out.
 */
export async function sendTicketSettled(tx: PoolConnection, orderId: string, venueId: string): Promise<void> {
  const [orders] = await tx.query<RowDataPacket[]>(
    `SELECT number, channel, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_date, total_cents, placed_at
       FROM orders WHERE id = ? AND is_demo = 0 AND channel IN ('bar', 'table', 'phone')`,
    [orderId],
  );
  const order = orders[0];
  if (order === undefined) return;
  const [lines] = await tx.query<RowDataPacket[]>(
    'SELECT variant_id, name, qty FROM order_items WHERE order_id = ? AND voided_at IS NULL ORDER BY seq',
    [orderId],
  );
  await createOutbox({ producer: 'ordering', venueId }).enqueue(tx, 'ticket.settled', {
    order_id: orderId,
    number: orderNumber(String(order['number'])),
    channel: order['channel'] as 'bar' | 'table' | 'phone',
    business_date: String(order['business_date']),
    total_cents: Number(order['total_cents']),
    placed_at: (order['placed_at'] as Date).toISOString(),
    items: lines.map((line) => ({
      variant_id: String(line['variant_id']),
      name: String(line['name']),
      qty: Number(line['qty']),
    })),
  });
}
