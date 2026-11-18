import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import {
  CHANNELS,
  PERIODS,
  STATUSES,
  type OrdersQuery,
  type OrdersService,
} from '../orders/orders.service.js';
import type { StaffPrincipal } from '../middleware/require-staff.js';

export const ORDERS_VALIDATION_MESSAGE =
  'period must be today, yesterday or last_7_days; channel and status must be known values; q at most 60 characters; limit between 1 and 100';

const querySchema = z.object({
  period: z.enum(PERIODS).default('today'),
  channel: z.enum(CHANNELS).optional(),
  status: z.enum(STATUSES).optional(),
  q: z.string().trim().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export interface OrdersRouterDeps {
  service: OrdersService;
  /** Builds the staff guard: any staff member when no permission is given. */
  guard: (permission?: string) => RequestHandler;
}

type GuardedRequest = Request & { staff: StaffPrincipal };

/** Turns the parsed query into the service's input, leaving out what was not asked for. */
function toOrdersQuery(data: z.infer<typeof querySchema>): OrdersQuery {
  const query: OrdersQuery = { period: data.period, limit: data.limit };
  if (data.channel !== undefined) query.channel = data.channel;
  if (data.status !== undefined) query.status = data.status;
  if (data.q !== undefined && data.q !== '') query.q = data.q;
  return query;
}

export function createOrdersRouter(deps: OrdersRouterDeps): Router {
  const router = Router();

  router.get(
    '/api/v1/orders',
    deps.guard('orders.view'),
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const parsed = querySchema.safeParse(req.query);
        if (!parsed.success) {
          res
            .status(400)
            .json({ error: { code: 'validation_error', message: ORDERS_VALIDATION_MESSAGE } });
          return;
        }
        const { staff } = req as GuardedRequest;
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(await deps.service.list(staff.venueId, toOrdersQuery(parsed.data)));
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
