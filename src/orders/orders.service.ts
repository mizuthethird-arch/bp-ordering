import type { RowDataPacket } from 'mysql2';
import type { DbPool } from '../db/pool.js';
import { madridClock, shiftDate } from '../venue/business-clock.js';

export const CHANNELS = ['app', 'bar', 'table', 'phone', 'qr', 'whatsapp', 'aggregator'] as const;
export const STATUSES = [
  'new',
  'preparing',
  'ready',
  'collected',
  'open',
  'paid',
  'cancelled',
] as const;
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
}

export interface OrdersService {
  list(venueId: string, query: OrdersQuery): Promise<{ data: OrderListItem[] }>;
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

interface DateRange {
  from: string;
  to: string;
}

/** The business dates a period covers, counted in Madrid time. */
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

function toItem(row: OrderRow): OrderListItem {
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
  };
}

/** The order list behind the dashboard's search: newest first, one venue, one page. */
export function createOrdersService(deps: OrdersDeps): OrdersService {
  const { pool } = deps;
  const now = deps.now ?? ((): Date => new Date());

  return {
    async list(venueId, query) {
      const range = rangeFor(query.period, madridClock(now()).date);
      const where = ['venue_id = ?', 'business_date BETWEEN ? AND ?'];
      const params: Array<string | number> = [venueId, range.from, range.to];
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
      params.push(query.limit);

      const [rows] = await pool.query<OrderRow[]>(
        `SELECT id, number, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_date,
                channel, status, customer_name, total_cents, payment_mode, is_asap,
                is_demo, pickup_at, placed_at, cancelled_at
           FROM ordering_orders
          WHERE ${where.join(' AND ')}
          ORDER BY placed_at DESC, id DESC
          LIMIT ?`,
        params,
      );
      return { data: rows.map(toItem) };
    },
  };
}
