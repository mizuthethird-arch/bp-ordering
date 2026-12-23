import type { createAuth, StaffIdentity } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { OrderMovesService } from '../application/order-moves.service.js';
import { OrderError } from '../domain/order-state.js';
import { orderErrors, parse } from './order-checkout.js';

const cancelSchema = z.strictObject({
  venue_id: z.guid(),
  staff_id: z.string().min(1).max(36),
  staff_name: z.string().min(1).max(120),
  reason: z.string().trim().min(1).max(200),
});

const alreadyCancelled = (error: unknown) =>
  error instanceof OrderError && error.code === 'invalid_transition' && error.details['from'] === 'cancelled';

/** POST /internal/orders/:id/cancel: cancels an order in the name of the person who approved it, for a service token with orders.cancel. */
export function registerInternalCancelRoute(
  app: Express,
  moves: OrderMovesService,
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>,
): void {
  app.post('/internal/orders/:id/cancel', auth.requireService('orders.cancel'), async (req, res) => {
    const input = parse(cancelSchema, req.body);
    const staff: StaffIdentity = { userId: input.staff_id, venueId: input.venue_id, role: '', permissions: [] };
    const names = { staffName: input.staff_name.slice(0, 80), deviceName: null };
    try {
      await moves.cancel(String(req.params['id']), input.reason, staff, names);
    } catch (error) {
      if (!alreadyCancelled(error)) throw error;
    }
    res.status(204).end();
  });
  app.use('/internal/orders', orderErrors);
}
