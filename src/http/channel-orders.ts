import { AppError, idempotent, type createAuth, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { ChannelOrdersService } from '../application/channel-orders.service.js';
import type { OrderExport } from '../application/order-export.service.js';
import { decodeCursor } from '../domain/cursor.js';
import { DELIVERY_CHANNELS } from '../domain/order-channel.js';
import { retryOnDeadlock } from './deadlock.js';
import { orderErrors, parse } from './order-checkout.js';

const channelOrderSchema = z.strictObject({
  channel: z.enum(DELIVERY_CHANNELS),
  customer_name: z.string().trim().min(1).max(80),
  notes: z.string().trim().min(1).max(280).optional(),
  items: z
    .array(
      z.strictObject({
        variant_id: z.string().min(1).max(36),
        qty: z.int().min(1).max(50),
        unit_price_cents: z.int().min(0).max(100_000),
        note: z.string().trim().min(1).max(140).optional(),
      }),
    )
    .min(1)
    .max(50),
});
const pageSchema = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export interface ChannelOrderRoutesDeps {
  pool: DbPool;
  channelOrders: ChannelOrdersService;
  orderExport: OrderExport;
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>;
}

/** The routes bp-channels uses: placing the orders of the delivery platforms and reading orders for the public API. */
export function registerChannelOrderRoutes(app: Express, deps: ChannelOrderRoutesDeps): void {
  app.post(
    '/internal/channel-orders',
    deps.auth.requireService('orders.create'),
    retryOnDeadlock(
      idempotent(deps.pool, 'orders.channel', async (req, tx) => ({
        status: 201,
        body: await deps.channelOrders.place(tx, parse(channelOrderSchema, req.body)),
      })),
    ),
  );

  app.get('/internal/orders', deps.auth.requireService('orders.read'), async (req, res) => {
    const { cursor, limit } = parse(pageSchema, req.query);
    const after = cursor === undefined ? undefined : decodeCursor(cursor);
    if (after === null) throw new AppError('validation_error', 'cursor as returned by the previous page');
    res.setHeader('Cache-Control', 'no-store');
    res.json(await deps.orderExport.page(limit, after));
  });

  app.use('/internal/channel-orders', orderErrors);
}
