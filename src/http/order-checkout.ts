import {
  AppError,
  idempotent,
  type createAuth,
  type CustomerIdentity,
  type DbPool,
  type StaffIdentity,
} from '@barpraza/service-kit';
import type { ErrorRequestHandler, Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { CheckoutService } from '../application/checkout.service.js';
import type { OrderMovesService } from '../application/order-moves.service.js';
import { OrderError } from '../domain/order-state.js';
import { actorNames } from './cookies.js';
import { retryOnDeadlock } from './deadlock.js';
import { TRACK_COOKIE } from './tracking.js';

const modifierIds = z
  .array(z.string().min(1).max(36))
  .max(50)
  .refine((ids) => new Set(ids).size === ids.length);

export const cartLine = z.strictObject({
  variant_id: z.string().min(1).max(36),
  qty: z.int().min(1).max(20),
  note: z.string().trim().min(1).max(140).optional(),
  modifiers: modifierIds.optional(),
});

const quoteSchema = z.strictObject({
  items: z.array(cartLine).min(1).max(30),
  pickup: z.string().min(1).max(40),
  promo_code: z.string().trim().min(1).max(40).optional(),
});

export const placeSchema = quoteSchema.extend({
  customer_name: z.string().trim().min(1).max(80),
  customer_email: z.email().max(254).optional(),
  customer_phone: z
    .string()
    .regex(/^\+?[0-9 ]{9,20}$/)
    .optional(),
  notes: z.string().trim().min(1).max(280).optional(),
  locale: z.enum(['es', 'gl']).optional(),
  payment_mode: z.enum(['at_pickup', 'online']).optional(),
});

/** "table" can be quoted here, but only POST /qr/{token}/orders places it. */
const orderSchema = placeSchema.refine((order) => order.pickup !== 'table');

const moveSchema = z.strictObject({ to: z.enum(['preparing', 'ready', 'collected', 'paid']) });
const cancelSchema = z.strictObject({ reason: z.string().trim().min(1).max(200) });
export const tokenSchema = z.string().regex(/^[0-9a-f]{32}$/);

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError('validation_error', 'The request body does not match the contract');
  return parsed.data;
}

/** Sends the refusals of ordering (409 product_unavailable, slot_full, invalid_transition, 404) as the contract says. */
export const orderErrors: ErrorRequestHandler = (error, _req, res, next) => {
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
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff' | 'requireCustomer'>;
  /** Limits POST /orders per client address. */
  placeLimit: RequestHandler;
  staffCookie: string;
  customerCookie: string;
}

const TRACK_MAX_AGE_MS = 86_400_000;

/** Sets the bp_track cookie the tracking stream reads, also when a replay answers the stored order. */
export const setTrackingCookie: RequestHandler = (_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body: { id?: unknown; tracking_token?: unknown }) => {
    if (res.statusCode === 201 && typeof body.id === 'string' && typeof body.tracking_token === 'string') {
      res.cookie(TRACK_COOKIE, body.tracking_token, {
        path: `/api/v1/orders/${body.id}`,
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        maxAge: TRACK_MAX_AGE_MS,
      });
    }
    return json(body);
  };
  next();
};

/** Signs the order to the customer when a valid customer session comes with it; otherwise it stays a guest order. */
export function optionalCustomer(deps: Pick<OrderCheckoutDeps, 'auth' | 'customerCookie'>): RequestHandler {
  const requireCustomer = deps.auth.requireCustomer();
  return async (req, res, next) => {
    if (req.header('cookie')?.includes(`${deps.customerCookie}=`) === true) {
      try {
        await requireCustomer(req, res, () => undefined);
      } catch {
        res.locals['customer'] = undefined;
      }
    }
    next();
  };
}

export function registerOrderCheckoutRoutes(app: Express, deps: OrderCheckoutDeps): void {
  const { checkout, moves, auth } = deps;
  const readCustomer = optionalCustomer(deps);

  app.post('/api/v1/orders/quote', readCustomer, async (req, res) => {
    const customer = res.locals['customer'] as CustomerIdentity | undefined;
    res.json(await checkout.quote(parse(quoteSchema, req.body), customer?.userId ?? null));
  });

  app.post(
    '/api/v1/orders',
    deps.placeLimit,
    readCustomer,
    setTrackingCookie,
    retryOnDeadlock(
      idempotent(deps.pool, 'orders.place', async (req, tx) => {
        const customer = req.res?.locals['customer'] as CustomerIdentity | undefined;
        return { status: 201, body: await checkout.place(tx, parse(orderSchema, req.body), customer?.userId ?? null) };
      }),
    ),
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
    const staff = res.locals.staff as StaffIdentity;
    res.json(await moves.move(String(req.params['id']), to, staff, actorNames(req, deps.staffCookie)));
  });

  app.post('/api/v1/orders/:id/cancel', auth.requireStaff('orders.cancel'), async (req, res) => {
    const { reason } = parse(cancelSchema, req.body);
    const staff = res.locals.staff as StaffIdentity;
    res.json(await moves.cancel(String(req.params['id']), reason, staff, actorNames(req, deps.staffCookie)));
  });

  app.use('/api/v1/orders', orderErrors);
}
