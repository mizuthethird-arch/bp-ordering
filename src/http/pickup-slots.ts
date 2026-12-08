import { AppError } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { SlotsService } from '../application/slots.service.js';
import { businessDate, shiftDate } from '../domain/business-clock.js';

const DAYS_AHEAD = 30;

const querySchema = z.object({
  date: z.iso
    .date()
    .refine((date) => date <= shiftDate(businessDate(new Date()), DAYS_AHEAD))
    .optional(),
});

/** GET /api/v1/pickup-slots, public. */
export function registerPickupSlotRoutes(app: Express, service: SlotsService): void {
  app.get('/api/v1/pickup-slots', async (req, res) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError('validation_error', 'date must be YYYY-MM-DD, at most 30 days ahead');
    }
    res.setHeader('Cache-Control', 'no-store').json(await service.free(parsed.data.date));
  });
}
