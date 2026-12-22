import { idempotent, type CustomerIdentity } from '@barpraza/service-kit';
import type { Express, RequestHandler } from 'express';
import { hashToken } from '../application/checkout.service.js';
import { OrderError } from '../domain/order-state.js';
import type { BookingClient, QrTable } from '../infrastructure/booking-client.js';
import { retryOnDeadlock } from './deadlock.js';
import {
  optionalCustomer,
  orderErrors,
  parse,
  placeSchema,
  setTrackingCookie,
  tokenSchema,
  type OrderCheckoutDeps,
} from './order-checkout.js';

const RETRY_SECONDS = '5';

const qrOrderSchema = placeSchema.omit({ pickup: true, payment_mode: true });

export interface QrOrderDeps extends Pick<OrderCheckoutDeps, 'pool' | 'checkout' | 'auth' | 'customerCookie'> {
  /** Says which table a QR token belongs to. */
  resolveQr: BookingClient;
  /** Limits POST /qr/{token}/orders per QR and per client address. */
  qrLimit: RequestHandler;
}

const notFound = () => new OrderError(404, 'not_found', 'No table has this QR');

function tableOf(result: Awaited<ReturnType<BookingClient>>): QrTable {
  if (result === 'not_found') throw notFound();
  if (result === 'rotated') throw new OrderError(410, 'qr_rotated', 'This QR was replaced by a new one');
  if (result === 'unavailable') throw new OrderError(503, 'booking_unavailable', 'The table cannot be checked now');
  return result;
}

const checkToken: RequestHandler = (req, _res, next) => {
  if (!tokenSchema.safeParse(req.params['token']).success) throw notFound();
  next();
};

/** POST /api/v1/qr/{token}/orders, public: an order for the table of the QR. Each QR has its own idempotency keys. */
export function registerQrOrderRoutes(app: Express, deps: QrOrderDeps): void {
  const place: RequestHandler = (req, res, next) => {
    const token = String(req.params['token']);
    const run = idempotent(deps.pool, `qr.orders:${hashToken(token)}`, async (_req, tx) => {
      const order = parse(qrOrderSchema, req.body);
      const customer = res.locals['customer'] as CustomerIdentity | undefined;
      const result = await deps.resolveQr(token);
      if (result === 'unavailable') res.setHeader('Retry-After', RETRY_SECONDS);
      const { table_id: id, table_label: label } = tableOf(result);
      const input = { ...order, pickup: 'table', table: { id, label } };
      return { status: 201, body: await deps.checkout.place(tx, input, customer?.userId ?? null) };
    });
    return run(req, res, next);
  };

  app.post(
    '/api/v1/qr/:token/orders',
    deps.qrLimit,
    checkToken,
    optionalCustomer(deps),
    setTrackingCookie,
    retryOnDeadlock(place),
  );
  app.use('/api/v1/qr', orderErrors);
}
