import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import { businessDate } from '../domain/business-clock.js';
import type { LineModifier } from '../domain/line-modifiers.js';
import { isLate, minutesWaiting } from '../domain/console-board.js';
import { readLineModifiers } from '../infrastructure/order-item-modifiers.repository.js';

export const BOARD_COLUMNS = ['new', 'preparing', 'ready'] as const;
type Column = (typeof BOARD_COLUMNS)[number];

export interface ConsoleLine {
  name: string;
  qty: number;
  note: string | null;
  modifiers: LineModifier[];
}

export interface ConsoleCard {
  id: string;
  number: string;
  channel: string;
  status: Column;
  customer_name: string | null;
  is_asap: boolean;
  pickup_at: string | null;
  placed_at: string;
  total_cents: number;
  minutes_waiting: number;
  late: boolean;
  /** The table of an order from a table QR. */
  table_label: string | null;
  lines: ConsoleLine[];
}

export type ConsoleBoard = { business_date: string } & Record<Column, ConsoleCard[]>;

export interface ConsoleBoardService {
  board(venueId: string): Promise<ConsoleBoard>;
}

interface CardRow extends RowDataPacket {
  id: string;
  number: string;
  channel: string;
  status: Column;
  customer_name: string | null;
  is_asap: number;
  pickup_at: Date | null;
  placed_at: Date;
  total_cents: number;
  table_label: string | null;
}

interface LineRow extends RowDataPacket {
  id: string;
  order_id: string;
  name: string;
  qty: number;
  note: string | null;
}

/** The live board of the bar console: today's pickup orders still owed to a customer, by column. An online order shows once paid. */
export function createConsoleBoardService(deps: { pool: DbPool; now?: () => Date }): ConsoleBoardService {
  const now = deps.now ?? ((): Date => new Date());

  return {
    async board(venueId) {
      const at = now();
      const date = businessDate(at);
      const [rows] = await deps.pool.query<CardRow[]>(
        `SELECT id, number, channel, status, customer_name, is_asap, pickup_at, placed_at, total_cents, table_label
           FROM orders
          WHERE venue_id = ? AND business_date = ? AND status IN (?)
            AND id NOT IN (SELECT order_id FROM order_sagas WHERE step = 'awaiting_payment' AND status = 'running')
          ORDER BY placed_at, id`,
        [venueId, date, BOARD_COLUMNS],
      );
      const lines =
        rows.length === 0
          ? []
          : await linesOf(
              deps.pool,
              rows.map((row) => row.id),
            );

      const modifiersOf = await readLineModifiers(
        deps.pool,
        lines.map((line) => line.id),
      );

      const board: ConsoleBoard = { business_date: date, new: [], preparing: [], ready: [] };
      for (const row of rows) {
        board[row.status].push({
          id: row.id,
          number: row.number,
          channel: row.channel,
          status: row.status,
          customer_name: row.customer_name,
          is_asap: row.is_asap === 1,
          pickup_at: row.pickup_at === null ? null : row.pickup_at.toISOString(),
          placed_at: row.placed_at.toISOString(),
          total_cents: row.total_cents,
          minutes_waiting: minutesWaiting(row.placed_at, at),
          late: isLate({ status: row.status, pickupAt: row.pickup_at, placedAt: row.placed_at }, at),
          table_label: row.table_label,
          lines: lines
            .filter((line) => line.order_id === row.id)
            .map((line) => ({ name: line.name, qty: line.qty, note: line.note, modifiers: modifiersOf(line.id) })),
        });
      }
      return board;
    },
  };
}

async function linesOf(pool: DbPool, orderIds: string[]): Promise<LineRow[]> {
  const [lines] = await pool.query<LineRow[]>(
    `SELECT id, order_id, name, qty, note FROM order_items
      WHERE order_id IN (?) AND voided_at IS NULL
      ORDER BY created_at, id`,
    [orderIds],
  );
  return lines;
}
