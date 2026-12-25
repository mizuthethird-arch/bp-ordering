import { createOutbox, withTransaction, type DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';
import { businessDate } from '../domain/business-clock.js';
import type { QrTable } from '../infrastructure/booking-client.js';

export interface TableBill {
  table_label: string;
  lines: { name: string; qty: number; total_cents: number }[];
  total_cents: number;
  paid_cents: number;
}

export interface TableBillService {
  /** What a table has ordered today and not paid in full. */
  read(tableId: string, tableLabel: string): Promise<TableBill>;
  /** Tells the consoles that a table calls the waiter or asks for the bill. */
  call(table: QrTable, kind: 'waiter' | 'bill'): Promise<void>;
}

const OPEN = `o.venue_id = ? AND o.business_date = ? AND o.table_id = ?
  AND o.status <> 'cancelled' AND o.payment_status IN ('unpaid', 'partial')`;

/** The running bill of a table: the QR orders and the tickets of the staff together, without personal data. */
export function createTableBillService(deps: { pool: DbPool; venueId: string; now?: () => Date }): TableBillService {
  const { pool, venueId } = deps;
  const now = deps.now ?? (() => new Date());
  const outbox = createOutbox({ producer: 'ordering', venueId });

  return {
    async read(tableId, tableLabel) {
      const params = [venueId, businessDate(now()), tableId];
      const [[sums], [lines]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT COALESCE(SUM(o.total_cents), 0) AS total,
                  COALESCE(SUM(GREATEST(o.paid_cents - o.refunded_cents, 0) + o.comped_cents), 0) AS paid
             FROM orders o WHERE ${OPEN}`,
          params,
        ),
        pool.query<RowDataPacket[]>(
          `SELECT i.name, SUM(i.qty) AS qty, SUM(i.qty * i.price_cents) AS total
             FROM orders o JOIN order_items i ON i.order_id = o.id
            WHERE ${OPEN} AND i.voided_at IS NULL
            GROUP BY i.name, i.price_cents
            ORDER BY MIN(CONCAT(o.placed_at, LPAD(i.seq, 5, '0')))`,
          params,
        ),
      ]);
      return {
        table_label: tableLabel,
        lines: lines.map((line) => ({
          name: String(line['name']),
          qty: Number(line['qty']),
          total_cents: Number(line['total']),
        })),
        total_cents: Number(sums[0]?.['total']),
        paid_cents: Number(sums[0]?.['paid']),
      };
    },

    async call({ table_id, table_label }, kind) {
      await withTransaction(pool, (tx) => outbox.enqueue(tx, 'table.called', { table_id, table_label, kind }));
    },
  };
}
