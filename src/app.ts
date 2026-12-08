import { createService, pingBroker, pingDb, type Broker, type createAuth, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import type { OrdersService } from './application/orders.service.js';
import type { SlotsService } from './application/slots.service.js';
import { registerOrderRoutes } from './http/orders.js';
import { registerPickupSlotRoutes } from './http/pickup-slots.js';

export interface AppDeps {
  serviceName: string;
  pool: DbPool;
  logger: Logger;
  broker: Broker;
  orders: OrdersService;
  slots: SlotsService;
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
      registerPickupSlotRoutes(app, deps.slots);
    },
  });
}
