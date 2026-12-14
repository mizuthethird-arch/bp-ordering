import type { createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { CustomerData } from '../application/customer-data.service.js';
import type { OrderHistory } from '../application/order-history.service.js';

const querySchema = z.object({
  after: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(500),
});

/** GET /internal/orders/history: every order with its lines, for a service token with orders.history. */
export function registerOrderHistoryRoutes(
  app: Express,
  history: OrderHistory,
  customerData: CustomerData,
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>,
): void {
  app.get('/internal/orders/history', auth.requireService('orders.history'), async (req, res) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'limit 1 to 500, after as returned' } });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(await history.page(parsed.data.after ?? null, parsed.data.limit));
  });

  app.get('/internal/customers/:id/orders', auth.requireService('customers.orders'), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ orders: await customerData.ordersOf(String(req.params['id']).slice(0, 36)) });
  });
}
