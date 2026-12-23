import { createOutbox, withTransaction, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { usesSlot } from '../domain/order-channel.js';
import type { PaymentPort } from '../ports/payment.js';
import type { StockLine, StockPort } from '../ports/stock.js';

export const SAGA_STEP_TIMEOUT_MS = 10_000;

export interface StockReply {
  order_id: string;
  ok: boolean;
  missing: string[];
}

/** The result of an online payment, from payment.succeeded (ok) or payment.failed. */
export interface PaymentReply {
  order_id: string;
  ok: boolean;
  payment_id: string;
  amount_cents: number;
}

export interface OrderSaga {
  /** Runs inside the transaction that placed the order, so a saga exists for every order. */
  start(tx: PoolConnection, orderId: string, lines: StockLine[]): Promise<void>;
  onStockReply(tx: PoolConnection, reply: StockReply): Promise<void>;
  onPaymentReply(tx: PoolConnection, reply: PaymentReply): Promise<void>;
  /** Fails every saga whose step passed its deadline. Returns how many failed. */
  sweep(): Promise<number>;
  startSweeper(everyMs: number, onError: (error: unknown) => void): { stop(): Promise<void> };
}

export interface OrderSagaDeps {
  pool: DbPool;
  venueId: string;
  stock: StockPort;
  payment: PaymentPort;
  /** How long an online order waits for its payment; 15 minutes when left out. */
  onlinePaymentTimeoutMs?: number;
  now?: () => Date;
}

interface SagaRow {
  orderId: string;
  step: string;
  status: string;
  stockReserved: boolean;
}

const toSaga = (row: RowDataPacket): SagaRow => ({
  orderId: String(row['order_id']),
  step: String(row['step']),
  status: String(row['status']),
  stockReserved: Number(row['stock_reserved']) === 1,
});

const AWAITING_PAYMENT = 'awaiting_payment';

/**
 * Orchestrates a placed order: reserve stock, take payment, done. An online order waits in awaiting_payment
 * for payment.succeeded or payment.failed until its own deadline. When a step fails or passes its deadline,
 * the finished steps are undone in reverse: stock released, slot place freed, order cancelled. An online
 * payment that succeeds after the order was cancelled is refunded in full.
 */
export function createOrderSaga(deps: OrderSagaDeps): OrderSaga {
  const { pool, venueId, stock, payment } = deps;
  const now = deps.now ?? ((): Date => new Date());
  const outbox = createOutbox({ producer: 'ordering', venueId });
  const deadline = (ms = SAGA_STEP_TIMEOUT_MS): Date => new Date(now().getTime() + ms);
  const onlineTimeoutMs = deps.onlinePaymentTimeoutMs ?? 900_000;

  async function fail(tx: PoolConnection, saga: SagaRow, reason: string): Promise<void> {
    if (saga.stockReserved) await stock.release(tx, saga.orderId);
    await tx.query("UPDATE order_sagas SET status = 'failed' WHERE order_id = ?", [saga.orderId]);
    const [rows] = await tx.query<RowDataPacket[]>(
      'SELECT status, channel, pickup_at FROM orders WHERE id = ? FOR UPDATE',
      [saga.orderId],
    );
    const order = rows[0] as RowDataPacket;
    const from = String(order['status']);
    if (from === 'cancelled') return;
    const at = now();
    if (usesSlot(String(order['channel']))) {
      await tx.query(
        'UPDATE pickup_slots SET reserved = reserved - 1 WHERE venue_id = ? AND starts_at = ? AND reserved > 0',
        [venueId, order['pickup_at']],
      );
    }
    await tx.query("UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ? WHERE id = ?", [
      at,
      reason,
      saga.orderId,
    ]);
    await tx.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor_kind, created_at)
       VALUES (?, 'status_changed', ?, 'cancelled', 'system', ?)`,
      [saga.orderId, from, at],
    );
    await outbox.enqueue(tx, 'order.cancelled', { order_id: saga.orderId, reason, cancelled_by: null });
    await outbox.enqueue(tx, 'order.status_changed', {
      order_id: saga.orderId,
      from,
      to: 'cancelled',
      actor_kind: 'system',
    });
  }

  async function takePayment(tx: PoolConnection, orderId: string): Promise<void> {
    await tx.query(
      "UPDATE order_sagas SET step = 'take_payment', stock_reserved = 1, deadline_at = ? WHERE order_id = ?",
      [deadline(), orderId],
    );
    const [rows] = await tx.query<RowDataPacket[]>('SELECT payment_mode, total_cents FROM orders WHERE id = ?', [
      orderId,
    ]);
    const order = rows[0] as RowDataPacket;
    const result = await payment.take(tx, orderId, String(order['payment_mode']), Number(order['total_cents']));
    if (result === 'failed') {
      await fail(tx, { orderId, step: 'take_payment', status: 'running', stockReserved: true }, 'payment_failed');
      return;
    }
    if (result === 'waiting') {
      await tx.query('UPDATE order_sagas SET step = ?, deadline_at = ? WHERE order_id = ?', [
        AWAITING_PAYMENT,
        deadline(onlineTimeoutMs),
        orderId,
      ]);
      return;
    }
    await finish(tx, orderId);
  }

  async function finish(tx: PoolConnection, orderId: string): Promise<void> {
    await tx.query("UPDATE order_sagas SET step = 'done', status = 'done' WHERE order_id = ?", [orderId]);
  }

  async function lockSaga(tx: PoolConnection, orderId: string): Promise<SagaRow | null> {
    const [rows] = await tx.query<RowDataPacket[]>(
      'SELECT order_id, step, status, stock_reserved FROM order_sagas WHERE order_id = ? FOR UPDATE',
      [orderId],
    );
    return rows[0] === undefined ? null : toSaga(rows[0]);
  }

  const saga: OrderSaga = {
    async start(tx, orderId, lines) {
      await tx.query(
        "INSERT INTO order_sagas (order_id, step, status, attempts, deadline_at) VALUES (?, 'reserve_stock', 'running', 1, ?)",
        [orderId, deadline()],
      );
      if ((await stock.reserve(tx, orderId, lines)) === 'waiting') return;
      await takePayment(tx, orderId);
    },

    async onStockReply(tx, reply) {
      const current = await lockSaga(tx, reply.order_id);
      if (current === null) return;
      if (current.status === 'failed' && reply.ok) await stock.release(tx, current.orderId);
      if (current.status !== 'running') return;
      if (!reply.ok) {
        await fail(tx, current, 'stock_refused');
        return;
      }
      await takePayment(tx, current.orderId);
    },

    async onPaymentReply(tx, reply) {
      const current = await lockSaga(tx, reply.order_id);
      if (current === null || current.step === 'done') return;
      if (current.status === 'failed' && reply.ok && current.step === AWAITING_PAYMENT) {
        await payment.refund(tx, {
          order_id: reply.order_id,
          payment_id: reply.payment_id,
          amount_cents: reply.amount_cents,
          reason: 'payment_after_cancel',
        });
        return;
      }
      if (current.status !== 'running' || current.step !== AWAITING_PAYMENT) return;
      if (reply.ok) await finish(tx, current.orderId);
      else await fail(tx, current, 'payment_failed');
    },

    sweep() {
      return withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<RowDataPacket[]>(
          "SELECT order_id, step, status, stock_reserved FROM order_sagas WHERE status = 'running' AND deadline_at < ? FOR UPDATE SKIP LOCKED",
          [now()],
        );
        for (const row of rows) {
          const current = toSaga(row);
          await fail(tx, current, current.step === AWAITING_PAYMENT ? 'payment_timeout' : 'saga_failed');
        }
        return rows.length;
      });
    },

    startSweeper(everyMs, onError) {
      const run = (): void => {
        saga.sweep().catch(onError);
      };
      run();
      const timer = setInterval(run, everyMs);
      return { stop: async () => clearInterval(timer) };
    },
  };
  return saga;
}
