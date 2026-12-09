import { createService, pingBroker, pingDb, type Broker, type createAuth, type DbPool } from '@barpraza/service-kit';
import type { Express, RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { CheckoutService } from './application/checkout.service.js';
import type { OrderMovesService } from './application/order-moves.service.js';
import type { OrdersService } from './application/orders.service.js';
import type { SlotsService } from './application/slots.service.js';
import { registerOrderCheckoutRoutes } from './http/order-checkout.js';
import { registerOrderRoutes } from './http/orders.js';
import { registerPickupSlotRoutes } from './http/pickup-slots.js';

export interface AppDeps {
  serviceName: string;
  pool: DbPool;
  logger: Logger;
  broker: Broker;
  orders: OrdersService;
  slots: SlotsService;
  checkout: CheckoutService;
  moves: OrderMovesService;
  placeLimit: RequestHandler;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>;
}

/** Builds bp-ordering: the health routes of service-kit and the order routes. */
export function buildApp(deps: AppDeps): Express {
  return createService({
    serviceName: deps.serviceName,
    logger: deps.logger,
    ping: () => pingDb(deps.pool),
    pingBroker: () => pingBroker(deps.broker),
    routes: (app) => {
      registerOrderRoutes(app, deps.orders, deps.auth);
      registerOrderCheckoutRoutes(app, deps);
      registerPickupSlotRoutes(app, deps.slots);
    },
  });
}
