import type { createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { OrderTotals } from '../application/order-total.service.js';

const idSchema = z.string().uuid();

/** GET /internal/orders/:id/total: venue and total of one order, for a service token with orders.total. */
export function registerOrderTotalRoutes(
  app: Express,
  totals: OrderTotals,
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>,
): void {
  app.get('/internal/orders/:id/total', auth.requireService('orders.total'), async (req, res) => {
    const id = idSchema.safeParse(req.params.id);
    const total = id.success ? await totals.find(id.data) : null;
    if (total === null) {
      res.status(404).json({ error: { code: 'not_found', message: 'Order not found' } });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(total);
  });
}
