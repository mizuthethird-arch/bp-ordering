import { createHash } from 'node:crypto';
import type { createAuth, StaffIdentity } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { ConsoleBoardService } from '../application/console-board.service.js';

export function registerConsoleRoutes(
  app: Express,
  service: ConsoleBoardService,
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>,
): void {
  app.get('/api/v1/console/orders', auth.requireStaff('orders.view'), async (req, res) => {
    const { venueId } = res.locals.staff as StaffIdentity;
    const body = JSON.stringify(await service.board(venueId));
    const etag = `"${createHash('sha1').update(body).digest('hex')}"`;
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(body);
  });
}
