import type { createAuth, StaffIdentity } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { OrderMovesService } from '../application/order-moves.service.js';
import { OrderError } from '../domain/order-state.js';
import { orderErrors } from './order-checkout.js';

const moveSchema = z.strictObject({
  venue_id: z.guid(),
  staff_id: z.string().min(1).max(36),
  staff_name: z.string().min(1).max(120),
  to: z.enum(['preparing', 'ready', 'collected']),
});

/** POST /internal/orders/:id/status: a tap of the console that waited without network, for a service token with orders.status. */
export function registerInternalStatusRoute(
  app: Express,
  moves: Pick<OrderMovesService, 'move'>,
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>,
): void {
  app.post('/internal/orders/:id/status', auth.requireService('orders.status'), async (req, res) => {
    const input = moveSchema.safeParse(req.body);
    if (!input.success) throw new OrderError(422, 'validation_error', 'The body does not match the contract');
    const { venue_id, staff_id, staff_name, to } = input.data;
    const staff: StaffIdentity = { userId: staff_id, venueId: venue_id, role: '', permissions: [] };
    try {
      await moves.move(String(req.params['id']), to, staff, { staffName: staff_name.slice(0, 80), deviceName: null });
    } catch (error) {
      if (!(error instanceof OrderError) || error.code !== 'invalid_transition') throw error;
      const status = String(error.details['from']);
      if (status !== to) {
        res.status(409).json({ error: { code: error.code, message: error.message, details: { status } } });
        return;
      }
    }
    res.json({ status: to });
  });
  app.use('/internal/orders', orderErrors);
}
