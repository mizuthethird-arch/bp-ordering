import { createOutbox } from '@barpraza/service-kit';
import type { EventEnvelope } from '@barpraza/contracts';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { paymentStatus } from '../domain/payment-status.js';
import { sendTicketSettled } from './ticket-settled.js';

export type PaymentEvent =
  EventEnvelope<'payment.succeeded'> | EventEnvelope<'payment.refunded'> | EventEnvelope<'payment.comped'>;

interface Fact {
  kind: 'payment' | 'refund' | 'comp';
  id: string;
  orderId: string;
  amountCents: number;
}

export interface OrderPaymentsService {
  /** Applies one payment event inside the consumer's transaction. */
  apply(tx: PoolConnection, event: PaymentEvent): Promise<void>;
}

function factOf(event: PaymentEvent): Fact {
  switch (event.type) {
    case 'payment.succeeded':
      return {
        kind: 'payment',
        id: event.data.payment_id,
        orderId: event.data.order_id,
        amountCents: event.data.amount_cents,
      };
    case 'payment.refunded':
      return {
        kind: 'refund',
        id: event.data.refund_id,
        orderId: event.data.order_id,
        amountCents: event.data.amount_cents,
      };
    case 'payment.comped':
      return {
        kind: 'comp',
        id: event.data.comp_id,
        orderId: event.data.order_id,
        amountCents: event.data.amount_cents,
      };
  }
}

async function sumOf(tx: PoolConnection, orderId: string): Promise<Record<string, number>> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT kind, SUM(amount_cents) AS cents FROM order_payment_facts WHERE order_id = ? GROUP BY kind',
    [orderId],
  );
  return Object.fromEntries(rows.map((row) => [String(row['kind']), Number(row['cents'])]));
}

/**
 * Keeps what was paid, refunded and comped on each order from the events of bp-payments, and closes an open
 * ticket once it is settled. Every payment, refund and comp is stored once by its own id, and the totals are
 * summed from those rows, so repeated, late or out-of-order events leave the same result.
 * An event for a non-positive amount changes nothing. An event for an unknown order or another venue's order fails,
 * so the consumer retries it and parks it in ordering.payments.dlq.
 */
export function createOrderPayments(deps: { now?: () => Date } = {}): OrderPaymentsService {
  const now = deps.now ?? ((): Date => new Date());

  return {
    async apply(tx, event) {
      if (event.producer !== 'payments') throw new Error(`${event.type} from ${event.producer}`);
      const fact = factOf(event);
      if (!Number.isInteger(fact.amountCents) || fact.amountCents <= 0) return;
      const [orders] = await tx.query<RowDataPacket[]>(
        'SELECT status, total_cents, paid_at FROM orders WHERE id = ? AND venue_id = ? FOR UPDATE',
        [fact.orderId, event.venue_id],
      );
      const order = orders[0];
      if (order === undefined) throw new Error(`${event.type} for unknown order ${fact.orderId}`);
      const [stored] = await tx.query<ResultSetHeader>(
        'INSERT IGNORE INTO order_payment_facts (kind, fact_id, order_id, amount_cents) VALUES (?, ?, ?, ?)',
        [fact.kind, fact.id, fact.orderId, fact.amountCents],
      );
      if (stored.affectedRows === 0) return;

      const sums = await sumOf(tx, fact.orderId);
      const totals = {
        totalCents: Number(order['total_cents']),
        paidCents: sums['payment'] ?? 0,
        refundedCents: sums['refund'] ?? 0,
        compedCents: sums['comp'] ?? 0,
      };
      const status = paymentStatus(totals);
      const at = now();
      await tx.query(
        `UPDATE orders SET paid_cents = ?, refunded_cents = ?, comped_cents = ?, payment_status = ?,
                paid_at = COALESCE(paid_at, ?)
          WHERE id = ?`,
        [
          totals.paidCents,
          totals.refundedCents,
          totals.compedCents,
          status,
          status === 'paid' ? at : null,
          fact.orderId,
        ],
      );
      if (status === 'paid' && order['status'] === 'open') {
        await closeTicket(tx, fact.orderId, event.venue_id, at);
      }
    },
  };
}

async function closeTicket(tx: PoolConnection, orderId: string, venueId: string, at: Date): Promise<void> {
  await tx.query("UPDATE orders SET status = 'paid' WHERE id = ?", [orderId]);
  await tx.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor_kind, created_at)
     VALUES (?, 'status_changed', 'open', 'paid', 'system', ?)`,
    [orderId, at],
  );
  await createOutbox({ producer: 'ordering', venueId }).enqueue(tx, 'order.status_changed', {
    order_id: orderId,
    from: 'open',
    to: 'paid',
    actor_kind: 'system',
  });
  await sendTicketSettled(tx, orderId, venueId);
}
