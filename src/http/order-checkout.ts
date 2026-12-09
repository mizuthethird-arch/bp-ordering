import { AppError, idempotent, type createAuth, type DbPool, type StaffIdentity } from '@barpraza/service-kit';
import type { ErrorRequestHandler, Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { CheckoutService } from '../application/checkout.service.js';
import type { OrderMovesService } from '../application/order-moves.service.js';
import { OrderError } from '../domain/order-state.js';

const cartLine = z.strictObject({
  variant_id: z.string().min(1).max(36),
  qty: z.int().min(1).max(20),
  note: z.string().trim().min(1).max(140).optional(),
});

const quoteSchema = z.strictObject({
  items: z.array(cartLine).min(1).max(30),
  pickup: z.string().min(1).max(40),
});

const placeSchema = quoteSchema.extend({
  customer_name: z.string().trim().min(1).max(80),
  customer_email: z.email().max(254).optional(),
  notes: z.string().trim().min(1).max(280).optional(),
  locale: z.enum(['es', 'gl']).optional(),
});

const moveSchema = z.strictObject({ to: z.enum(['preparing', 'ready', 'collected', 'paid']) });
const cancelSchema = z.strictObject({ reason: z.string().trim().min(1).max(200) });
const tokenSchema = z.string().regex(/^[0-9a-f]{32}$/);

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError('validation_error', 'The request body does not match the contract');
  return parsed.data;
}

/** Sends the refusals of ordering (409 product_unavailable, slot_full, invalid_transition, 404) as the contract says. */
const orderErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof OrderError)) {
    next(error);
    return;
  }
  res.status(error.status).json(error.body());
};

export interface OrderCheckoutDeps {
  pool: DbPool;
  checkout: CheckoutService;
  moves: OrderMovesService;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>;
  /** Limits POST /orders per client address. */
  placeLimit: RequestHandler;
}

export function registerOrderCheckoutRoutes(app: Express, deps: OrderCheckoutDeps): void {
  const { checkout, moves, auth } = deps;

  app.post('/api/v1/orders/quote', async (req, res) => {
    res.json(await checkout.quote(parse(quoteSchema, req.body)));
  });

  app.post(
    '/api/v1/orders',
    deps.placeLimit,
    idempotent(deps.pool, 'orders.place', async (req, tx) => ({
      status: 201,
      body: await checkout.place(tx, parse(placeSchema, req.body)),
    })),
  );

  app.get('/api/v1/orders/:id', async (req, res, next) => {
    const token = req.header('X-Tracking-Token');
    if (token === undefined) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (!tokenSchema.safeParse(token).success) throw new OrderError(404, 'not_found', 'Order not found');
    res.json(await moves.byToken(String(req.params['id']), token));
  });

  app.get('/api/v1/orders/:id', auth.requireStaff('orders.view'), async (req, res) => {
    const staff = res.locals.staff as StaffIdentity;
    res.setHeader('Cache-Control', 'no-store').json(await moves.forStaff(String(req.params['id']), staff.venueId));
  });

  app.post('/api/v1/orders/:id/status', auth.requireStaff('console.status'), async (req, res) => {
    const { to } = parse(moveSchema, req.body);
    res.json(await moves.move(String(req.params['id']), to, res.locals.staff as StaffIdentity));
  });

  app.post('/api/v1/orders/:id/cancel', auth.requireStaff('orders.cancel'), async (req, res) => {
    const { reason } = parse(cancelSchema, req.body);
    res.json(await moves.cancel(String(req.params['id']), reason, res.locals.staff as StaffIdentity));
  });

  app.use('/api/v1/orders', orderErrors);
}
