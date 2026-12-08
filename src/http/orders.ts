import type { createAuth, StaffIdentity } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import { CHANNELS, PERIODS, STATUSES, type OrdersQuery, type OrdersService } from '../application/orders.service.js';
import { decodeCursor } from '../domain/cursor.js';

export const ORDERS_VALIDATION_MESSAGE =
  'period must be today, yesterday or last_7_days; channel and status must be known values; q at most 60 characters; limit between 1 and 100; cursor as returned by the previous page';

const cursorSchema = z
  .string()
  .max(200)
  .transform((value, context) => {
    const cursor = decodeCursor(value);
    if (cursor !== null) return cursor;
    context.addIssue({ code: 'custom', message: 'unknown cursor' });
    return z.NEVER;
  });

const querySchema = z.object({
  period: z.enum(PERIODS).default('today'),
  channel: z.enum(CHANNELS).optional(),
  status: z.enum(STATUSES).optional(),
  q: z.string().trim().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: cursorSchema.optional(),
});

/** Turns the parsed query into the service's input, leaving out what was not asked for. */
function toOrdersQuery(data: z.infer<typeof querySchema>): OrdersQuery {
  const query: OrdersQuery = { period: data.period, limit: data.limit };
  if (data.channel !== undefined) query.channel = data.channel;
  if (data.status !== undefined) query.status = data.status;
  if (data.q !== undefined && data.q !== '') query.q = data.q;
  if (data.cursor !== undefined) query.after = data.cursor;
  return query;
}

export function registerOrderRoutes(
  app: Express,
  service: OrdersService,
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>,
): void {
  app.get('/api/v1/orders', auth.requireStaff('orders.view'), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: { code: 'validation_error', message: ORDERS_VALIDATION_MESSAGE } });
      return;
    }
    const { venueId } = res.locals.staff as StaffIdentity;
    res.json(await service.list(venueId, toOrdersQuery(parsed.data)));
  });
}
