import { createService, pingBroker, pingDb, type Broker, type createAuth, type DbPool } from '@barpraza/service-kit';
import type { Express, RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { ConsoleBoardService } from './application/console-board.service.js';
import type { DisplayService } from './application/display.service.js';
import type { CheckoutService } from './application/checkout.service.js';
import type { OrderMovesService } from './application/order-moves.service.js';
import type { OrdersService } from './application/orders.service.js';
import type { TicketsService } from './application/tickets.service.js';
import type { SlotsService } from './application/slots.service.js';
import type { TrackingService } from './application/tracking.service.js';
import type { CustomerData } from './application/customer-data.service.js';
import type { OrderHistory } from './application/order-history.service.js';
import type { ChannelOrdersService } from './application/channel-orders.service.js';
import type { OrderExport } from './application/order-export.service.js';
import type { OrderTotals } from './application/order-total.service.js';
import { registerChannelOrderRoutes } from './http/channel-orders.js';
import { registerOrderHistoryRoutes } from './http/order-history.js';
import { registerInternalCancelRoute } from './http/internal-cancel.js';
import { registerInternalStatusRoute } from './http/internal-status.js';
import { registerOrderTotalRoutes } from './http/order-total.js';
import { registerConsoleRoutes } from './http/console.js';
import { registerDisplayRoutes } from './http/display.js';
import { registerOrderCheckoutRoutes } from './http/order-checkout.js';
import { registerOrderRoutes } from './http/orders.js';
import { registerPickupSlotRoutes } from './http/pickup-slots.js';
import { registerQrOrderRoutes, type QrOrderDeps } from './http/qr-orders.js';
import { registerTicketRoutes } from './http/tickets.js';
import { registerTrackingRoutes, type StreamOptions } from './http/tracking.js';

export interface AppDeps extends Pick<
  QrOrderDeps,
  'resolveQr' | 'qrLimit' | 'qrBillLimit' | 'qrCallLimit' | 'tableBill'
> {
  serviceName: string;
  pool: DbPool;
  logger: Logger;
  broker: Broker;
  orders: OrdersService;
  slots: SlotsService;
  consoleBoard: ConsoleBoardService;
  display: DisplayService;
  checkout: CheckoutService;
  moves: OrderMovesService;
  tracking: TrackingService;
  tickets: TicketsService;
  history: OrderHistory;
  customerData: CustomerData;
  totals: OrderTotals;
  channelOrders: ChannelOrdersService;
  orderExport: OrderExport;
  stream: StreamOptions;
  placeLimit: RequestHandler;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff' | 'requireCustomer' | 'requireService'>;
  staffCookie: string;
  customerCookie: string;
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
      registerConsoleRoutes(app, deps.consoleBoard, deps.auth);
      registerDisplayRoutes(app, deps.display, deps.auth);
      registerTrackingRoutes(app, deps);
      registerTicketRoutes(app, deps);
      registerOrderCheckoutRoutes(app, deps);
      registerQrOrderRoutes(app, deps);
      registerPickupSlotRoutes(app, deps.slots);
      registerOrderHistoryRoutes(app, deps.history, deps.customerData, deps.auth);
      registerOrderTotalRoutes(app, deps.totals, deps.auth);
      registerChannelOrderRoutes(app, deps);
      registerInternalCancelRoute(app, deps.moves, deps.auth);
      registerInternalStatusRoute(app, deps.moves, deps.auth);
    },
  });
}
