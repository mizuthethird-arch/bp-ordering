import { AppError, type createAuth, type CustomerIdentity, type StaffIdentity } from '@barpraza/service-kit';
import type { Express, Request, Response } from 'express';
import { FINAL_STATUSES, type StatusChange, type TrackingService } from '../application/tracking.service.js';
import { readCookie } from './cookies.js';

export const TRACK_COOKIE = 'bp_track';
const TOKEN = /^[0-9a-f]{32}$/;
const EVENT_ID = /^\d{1,18}$/;

export interface StreamOptions {
  /** How often the stream reads new events from order_events. */
  pollMs: number;
  heartbeatMs: number;
  /** Open streams allowed at once from one client address. */
  maxPerIp: number;
}

export interface TrackingDeps {
  tracking: TrackingService;
  stream: StreamOptions;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff' | 'requireCustomer'>;
}

const notFound = () => new AppError('not_found', 'Order not found');

function writeChange(res: Response, change: StatusChange): void {
  res.write(
    `event: status\nid: ${String(change.id)}\ndata: ${JSON.stringify({ status: change.status, at: change.at })}\n\n`,
  );
}

/** Counts the open streams of each client address. */
function createStreamCounter(max: number) {
  const open = new Map<string, number>();
  return {
    take(ip: string): boolean {
      const count = open.get(ip) ?? 0;
      if (count >= max) return false;
      open.set(ip, count + 1);
      return true;
    },
    release(ip: string): void {
      const count = Number(open.get(ip)) - 1;
      if (count <= 0) open.delete(ip);
      else open.set(ip, count);
    },
  };
}

export function registerTrackingRoutes(app: Express, deps: TrackingDeps): void {
  const { tracking, stream, auth } = deps;
  const streams = createStreamCounter(stream.maxPerIp);

  async function follow(req: Request, res: Response): Promise<void> {
    const orderId = String(req.params['id']);
    const token = readCookie(req, TRACK_COOKIE);
    if (token === undefined || !TOKEN.test(token)) throw notFound();
    const current = await tracking.currentStatus(orderId, token);
    if (current === null) throw notFound();
    const ip = String(req.ip);
    if (!streams.take(ip)) throw new AppError('rate_limited', 'Too many open streams');

    res.on('close', () => streams.release(ip));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const lastEventId = req.header('Last-Event-ID') ?? '';
    let lastId = current.id;
    let status = current.status;
    if (EVENT_ID.test(lastEventId)) {
      lastId = Number(lastEventId);
    } else {
      writeChange(res, current);
      if (FINAL_STATUSES.includes(current.status)) {
        res.end();
        return;
      }
    }

    let reading = false;
    const poll = setInterval(() => {
      if (reading) return;
      reading = true;
      tracking
        .changesAfter(orderId, lastId)
        .then((changes) => {
          for (const change of changes) {
            writeChange(res, change);
            lastId = change.id;
            status = change.status;
          }
          if (FINAL_STATUSES.includes(status)) res.end();
        })
        .catch(() => res.end())
        .finally(() => {
          reading = false;
        });
    }, stream.pollMs);
    const ping = setInterval(() => res.write(': ping\n\n'), stream.heartbeatMs);
    res.on('close', () => {
      clearInterval(poll);
      clearInterval(ping);
    });
  }

  app.get('/api/v1/orders/:id/events', follow);

  app.get('/api/v1/orders/:id/timeline', auth.requireStaff('orders.view'), async (req, res) => {
    const { venueId } = res.locals.staff as StaffIdentity;
    const data = await tracking.timeline(String(req.params['id']), venueId);
    res.setHeader('Cache-Control', 'no-store').json({ data });
  });

  app.get('/api/v1/me/orders', auth.requireCustomer(), async (_req, res) => {
    const { userId } = res.locals.customer as CustomerIdentity;
    res.setHeader('Cache-Control', 'no-store').json({ data: await tracking.myOrders(userId) });
  });

  app.post('/api/v1/me/orders/:id/repeat', auth.requireCustomer(), async (req, res) => {
    const { userId } = res.locals.customer as CustomerIdentity;
    res.json(await tracking.repeat(String(req.params['id']), userId));
  });
}
