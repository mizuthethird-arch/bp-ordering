import type { createAuth, StaffIdentity } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { DisplayService } from '../application/display.service.js';

export function registerDisplayRoutes(
  app: Express,
  display: DisplayService,
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>,
): void {
  app.get('/api/v1/display/ready', auth.requireStaff('display.view'), async (_req, res) => {
    const { venueId } = res.locals.staff as StaffIdentity;
    res.setHeader('Cache-Control', 'no-store');
    res.json(await display.ready(venueId));
  });
}
