import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';

/** The next order number of a business date, counted under the row lock of order_counters. */
export async function nextNumber(tx: PoolConnection, venueId: string, date: string): Promise<number> {
  const [result] = await tx.query<ResultSetHeader>(
    `INSERT INTO order_counters (venue_id, business_date, last_number) VALUES (?, ?, 1)
     ON DUPLICATE KEY UPDATE last_number = LAST_INSERT_ID(last_number + 1)`,
    [venueId, date],
  );
  return result.insertId === 0 ? 1 : result.insertId;
}
