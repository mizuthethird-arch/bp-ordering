import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import { businessDate } from '../domain/business-clock.js';

export interface DisplayBoard {
  preparing: string[];
  ready: string[];
}

export interface DisplayService {
  ready(venueId: string): Promise<DisplayBoard>;
}

interface NumberRow extends RowDataPacket {
  number: string;
  status: keyof DisplayBoard;
}

/** The TV board: today's order numbers in preparation (oldest first) and ready (latest first). */
export function createDisplayService(deps: { pool: DbPool; now?: () => Date }): DisplayService {
  const now = deps.now ?? ((): Date => new Date());

  return {
    async ready(venueId) {
      const [rows] = await deps.pool.query<NumberRow[]>(
        `SELECT number, status
           FROM orders
          WHERE venue_id = ? AND business_date = ? AND status IN ('preparing', 'ready')
            AND id NOT IN (SELECT order_id FROM order_sagas WHERE step = 'awaiting_payment' AND status = 'running')
          ORDER BY ready_at DESC, placed_at, id`,
        [venueId, businessDate(now())],
      );
      const numbers = (status: keyof DisplayBoard) =>
        rows.filter((row) => row.status === status).map((row) => row.number);
      return { preparing: numbers('preparing'), ready: numbers('ready') };
    },
  };
}
