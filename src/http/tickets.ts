import { AppError, idempotent, type createAuth, type DbPool, type StaffIdentity } from '@barpraza/service-kit';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { TicketsService } from '../application/tickets.service.js';
import { actorNames } from './cookies.js';
import { orderErrors } from './order-checkout.js';

const openSchema = z
  .strictObject({
    channel: z.enum(['bar', 'table', 'phone']),
    table_id: z.string().min(1).max(36).optional(),
    customer_name: z.string().trim().min(1).max(80).optional(),
  })
  .refine((ticket) => ticket.channel !== 'table' || ticket.table_id !== undefined);

const linesSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        variant_id: z.string().min(1).max(36),
        qty: z.int().min(1).max(20),
        note: z.string().trim().min(1).max(140).optional(),
      }),
    )
    .min(1)
    .max(30),
});

const editSchema = z
  .strictObject({
    version: z.int().min(1),
    qty: z.int().min(1).max(20).optional(),
    note: z.string().trim().min(1).max(140).nullable().optional(),
  })
  .refine((change) => change.qty !== undefined || change.note !== undefined);

const voidSchema = z.strictObject({
  version: z.int().min(1),
  reason: z.string().trim().min(1).max(200).optional(),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError('validation_error', 'The request body does not match the contract');
  return parsed.data;
}

export interface TicketRouteDeps {
  pool: DbPool;
  tickets: TicketsService;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>;
  staffCookie: string;
}

/** Staff order taking: open tickets, edit lines, send to the kitchen and mark lines served. */
export function registerTicketRoutes(app: Express, deps: TicketRouteDeps): void {
  const { tickets, auth } = deps;
  const take = auth.requireStaff('orders.take');
  const staffOf = (res: Response) => res.locals.staff as StaffIdentity;
  const id = (req: Request) => String(req.params['id']);
  const itemId = (req: Request) => String(req.params['itemId']);
  const names = (req: Request) => actorNames(req, deps.staffCookie);

  app.get('/api/v1/staff/orders', take, async (_req, res) => {
    res.json({ tickets: await tickets.listOpen(staffOf(res)) });
  });

  app.post(
    '/api/v1/staff/orders',
    take,
    idempotent(deps.pool, 'orders.take', async (req, tx) => {
      const input = parse(openSchema, req.body);
      const staff = req.res?.locals['staff'] as StaffIdentity;
      return { status: 201, body: await tickets.open(tx, input, staff, names(req)) };
    }),
  );

  app.post(
    '/api/v1/orders/:id/items',
    take,
    idempotent(deps.pool, 'orders.items', async (req, tx) => {
      const { items } = parse(linesSchema, req.body);
      const staff = req.res?.locals['staff'] as StaffIdentity;
      return { status: 201, body: await tickets.addItems(tx, id(req), items, staff) };
    }),
  );

  app.patch('/api/v1/orders/:id/items/:itemId', take, async (req, res) => {
    const change = parse(editSchema, req.body);
    res.json(await tickets.editItem(id(req), itemId(req), change, staffOf(res)));
  });

  app.delete('/api/v1/orders/:id/items/:itemId', take, async (req, res) => {
    const input = parse(voidSchema, req.body);
    res.json(await tickets.voidItem(id(req), itemId(req), input, staffOf(res), names(req)));
  });

  app.post('/api/v1/orders/:id/send-to-kitchen', take, async (req, res) => {
    res.json(await tickets.sendToKitchen(id(req), staffOf(res), names(req)));
  });

  app.post('/api/v1/orders/:id/items/:itemId/served', auth.requireStaff('console.status'), async (req, res) => {
    res.json(await tickets.markServed(id(req), itemId(req), staffOf(res)));
  });

  app.use('/api/v1/staff/orders', orderErrors);
}
