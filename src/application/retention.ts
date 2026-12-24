import { withTransaction, type DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { FINAL_STATUSES } from './tracking.service.js';

const BATCH = 500;

/** The finished orders over 30 days old that still have a name, an email or a note. */
async function ordersToClear(pool: DbPool, now: Date): Promise<string[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM orders
      WHERE status IN (?)
        AND COALESCE(collected_at, cancelled_at, paid_at, updated_at) < DATE_SUB(?, INTERVAL 30 DAY)
        AND (customer_name IS NOT NULL OR customer_email IS NOT NULL OR notes IS NOT NULL
             OR EXISTS (SELECT 1 FROM order_items WHERE order_id = orders.id AND note IS NOT NULL))
      LIMIT ?`,
    [FINAL_STATUSES, now, BATCH],
  );
  return rows.map((row) => String(row['id']));
}

/**
 * Clears the customer name, email and notes of the orders that ended more than 30 days ago, and deletes the stored
 * answers that expired, which repeat the name. Amounts, items and dates stay for the accounts.
 */
export async function forgetOldOrders(
  pool: DbPool,
  now = new Date(),
): Promise<{ orders: number; storedAnswers: number }> {
  let orders = 0;
  for (let ids = await ordersToClear(pool, now); ids.length > 0; ids = await ordersToClear(pool, now)) {
    await withTransaction(pool, async (tx) => {
      await tx.query(
        'UPDATE orders SET customer_name = NULL, customer_email = NULL, notes = NULL, updated_at = updated_at WHERE id IN (?)',
        [ids],
      );
      await tx.query('UPDATE order_items SET note = NULL WHERE order_id IN (?)', [ids]);
    });
    orders += ids.length;
  }
  const [expired] = await pool.query<ResultSetHeader>('DELETE FROM idempotency_keys WHERE expires_at < ?', [now]);
  return { orders, storedAnswers: expired.affectedRows };
}
