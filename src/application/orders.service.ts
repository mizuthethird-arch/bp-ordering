import type { RowDataPacket } from 'mysql2';
import type { DbPool } from '@barpraza/service-kit';
import { businessDate, shiftDate } from '../domain/business-clock.js';
import { DELIVERY_CHANNELS } from '../domain/order-channel.js';
import { encodeCursor, type Cursor } from '../domain/cursor.js';

export const CHANNELS = ['app', 'bar', 'table', 'phone', 'qr', 'whatsapp', 'aggregator', ...DELIVERY_CHANNELS] as const;
export const STATUSES = ['new', 'preparing', 'ready', 'collected', 'open', 'paid', 'cancelled'] as const;
export const PERIODS = ['today', 'yesterday', 'last_7_days'] as const;

export type Channel = (typeof CHANNELS)[number];
export type OrderStatus = (typeof STATUSES)[number];
export type Period = (typeof PERIODS)[number];

export interface OrdersQuery {
  period: Period;
  channel?: Channel;
  status?: OrderStatus;
  /** Matches the order number or the customer name, case-insensitively. */
  q?: string;
  limit: number;
  after?: Cursor;
}

export interface OrderListItem {
  id: string;
  number: string;
  business_date: string;
  channel: string;
  status: string;
  customer_name: string | null;
  total_cents: number;
  payment_mode: string;
  is_asap: boolean;
  is_demo: boolean;
  pickup_at: string | null;
  placed_at: string;
  cancelled_at: string | null;
  items_count: number;
  items_summary: string;
}

export interface OrdersService {
  list(venueId: string, query: OrdersQuery): Promise<{ data: OrderListItem[]; next_cursor: string | null }>;
}

export interface OrdersDeps {
  pool: DbPool;
  now?: () => Date;
}

interface OrderRow extends RowDataPacket {
  id: string;
  number: string;
  business_date: string;
  channel: string;
  status: string;
  customer_name: string | null;
  total_cents: number;
  payment_mode: string;
  is_asap: number;
  is_demo: number;
  pickup_at: Date | null;
  placed_at: Date;
  cancelled_at: Date | null;
}

interface LineRow extends RowDataPacket {
  order_id: string;
  name: string;
  qty: number;
}

interface DateRange {
  from: string;
  to: string;
}

/** The Madrid business dates a period covers. */
function rangeFor(period: Period, today: string): DateRange {
  if (period === 'yesterday') {
    const yesterday = shiftDate(today, -1);
    return { from: yesterday, to: yesterday };
  }
  if (period === 'last_7_days') return { from: shiftDate(today, -6), to: today };
  return { from: today, to: today };
}

/** Escapes LIKE wildcards so a search for "%" or "_" matches only those characters. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function toItem(row: OrderRow, lines: LineRow[]): OrderListItem {
  const own = lines.filter((line) => line.order_id === row.id);
  return {
    id: row.id,
    number: row.number,
    business_date: row.business_date,
    channel: row.channel,
    status: row.status,
    customer_name: row.customer_name,
    total_cents: row.total_cents,
    payment_mode: row.payment_mode,
    is_asap: row.is_asap === 1,
    is_demo: row.is_demo === 1,
    pickup_at: row.pickup_at === null ? null : row.pickup_at.toISOString(),
    placed_at: row.placed_at.toISOString(),
    cancelled_at: row.cancelled_at === null ? null : row.cancelled_at.toISOString(),
    items_count: own.reduce((total, line) => total + line.qty, 0),
    items_summary: own.map((line) => `${String(line.qty)}× ${line.name}`).join(', '),
  };
}

/** The lines still on the orders of one page, in the order they were added. */
async function linesOf(pool: DbPool, orderIds: string[]): Promise<LineRow[]> {
  if (orderIds.length === 0) return [];
  const [lines] = await pool.query<LineRow[]>(
    `SELECT order_id, name, qty FROM order_items
      WHERE order_id IN (?) AND voided_at IS NULL
      ORDER BY created_at, id`,
    [orderIds],
  );
  return lines;
}

/** The order list behind the dashboard's search: newest first, one venue, one page. */
export function createOrdersService(deps: OrdersDeps): OrdersService {
  const { pool } = deps;
  const now = deps.now ?? ((): Date => new Date());

  return {
    async list(venueId, query) {
      const range = rangeFor(query.period, businessDate(now()));
      const where = ['venue_id = ?', 'business_date BETWEEN ? AND ?'];
      const params: Array<string | number | Date> = [venueId, range.from, range.to];
      if (query.channel !== undefined) {
        where.push('channel = ?');
        params.push(query.channel);
      }
      if (query.status !== undefined) {
        where.push('status = ?');
        params.push(query.status);
      }
      if (query.q !== undefined) {
        where.push('(number LIKE ? OR customer_name LIKE ?)');
        const pattern = likePattern(query.q);
        params.push(pattern, pattern);
      }
      if (query.after !== undefined) {
        where.push('(placed_at, id) < (?, ?)');
        params.push(query.after.placedAt, query.after.id);
      }
      params.push(query.limit + 1);

      const [rows] = await pool.query<OrderRow[]>(
        `SELECT id, number, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_date,
                channel, status, customer_name, total_cents, payment_mode, is_asap,
                is_demo, pickup_at, placed_at, cancelled_at
           FROM orders
          WHERE ${where.join(' AND ')}
          ORDER BY placed_at DESC, id DESC
          LIMIT ?`,
        params,
      );
      const page = rows.slice(0, query.limit);
      const lines = await linesOf(
        pool,
        page.map((row) => row.id),
      );
      const last = rows.length > query.limit ? page.at(-1) : undefined;
      return {
        data: page.map((row) => toItem(row, lines)),
        next_cursor: last === undefined ? null : encodeCursor({ placedAt: last.placed_at, id: last.id }),
      };
    },
  };
}
