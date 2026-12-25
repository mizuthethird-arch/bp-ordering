import {
  byIp,
  createAuth,
  createBroker,
  createLogger,
  createPool,
  createRelay,
  createSessionDenylist,
  createValkeyStore,
  listenForShutdown,
  rateLimit,
} from '@barpraza/service-kit';
import type { Request } from 'express';
import { Redis } from 'ioredis';
import { createCustomerData } from './application/customer-data.service.js';
import { createOrderHistory } from './application/order-history.service.js';
import { createOrderTotals } from './application/order-total.service.js';
import { buildApp } from './app.js';
import { createChannelOrdersService } from './application/channel-orders.service.js';
import { createCheckoutService, hashToken } from './application/checkout.service.js';
import { createOrderExport } from './application/order-export.service.js';
import { createOrderPayments } from './application/order-payments.service.js';
import { createOrderSaga } from './application/order-saga.js';
import { forgetOldOrders } from './application/retention.js';
import { createOrderMovesService } from './application/order-moves.service.js';
import { createConsoleBoardService } from './application/console-board.service.js';
import { createDisplayService } from './application/display.service.js';
import { createOrdersService } from './application/orders.service.js';
import { createSlotsService } from './application/slots.service.js';
import { createTableBillService } from './application/table-bill.service.js';
import { createTicketsService } from './application/tickets.service.js';
import { createTrackingService } from './application/tracking.service.js';
import { loadOrderingConfig } from './config.js';
import { consumeEvents } from './consumers/events.js';
import { consumePayments } from './consumers/payments.js';
import { consumeSagaReplies } from './consumers/saga-replies.js';
import { createPaymentRequests } from './infrastructure/payment-adapters.js';
import { stockFor } from './infrastructure/stock-adapters.js';
import { createBookingClient } from './infrastructure/booking-client.js';
import { createCatalogClient } from './infrastructure/catalog-client.js';
import { startDailyJob } from './infrastructure/daily-job.js';
import { createTableLabelReader, createVenueClient } from './infrastructure/venue-client.js';
import { createPromoClient } from './infrastructure/promo-client.js';

const config = loadOrderingConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const valkey = new Redis(config.VALKEY_URL, { maxRetriesPerRequest: 1 });
valkey.on('error', (error) => logger.error({ err: error }, 'valkey failed'));

const auth = createAuth({
  jwksUrl: config.JWKS_URL,
  issuer: config.JWT_ISSUER,
  staffCookie: config.STAFF_COOKIE,
  customerCookie: config.CUSTOMER_COOKIE,
  denylist: createSessionDenylist(valkey),
  identityUrl: config.IDENTITY_URL,
  clientId: 'ordering',
  clientSecret: config.SERVICE_CLIENT_SECRET,
});
const readRules = createVenueClient({ venueUrl: config.VENUE_URL, getServiceToken: auth.getServiceToken });
const catalog = createCatalogClient({ catalogUrl: config.CATALOG_URL });
const customerData = createCustomerData({ pool });
const slots = createSlotsService({ pool, venueId: config.VENUE_ID, readRules });
const saga = createOrderSaga({
  pool,
  venueId: config.VENUE_ID,
  stock: stockFor(config.INVENTORY_RESERVE, config.VENUE_ID),
  payment: createPaymentRequests({ venueId: config.VENUE_ID }),
  onlinePaymentTimeoutMs: config.ONLINE_PAYMENT_TIMEOUT_SECONDS * 1000,
});
const limits = createValkeyStore(valkey);
const placeLimit = rateLimit(limits, [
  { name: 'orders-place-ip', limit: config.ORDERS_PER_IP_PER_HOUR, windowMs: 3_600_000, key: byIp },
]);
const perToken = (name: string, limit: number) => ({
  name,
  limit,
  windowMs: 3_600_000,
  key: (req: Request) => hashToken(String(req.params['token'])),
});
const qrLimit = rateLimit(limits, [
  perToken('qr-orders-token', config.QR_ORDERS_PER_TOKEN_PER_HOUR),
  { name: 'qr-orders-ip', limit: config.QR_ORDERS_PER_IP_PER_HOUR, windowMs: 3_600_000, key: byIp },
]);

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  orders: createOrdersService({ pool }),
  consoleBoard: createConsoleBoardService({ pool }),
  display: createDisplayService({ pool }),
  slots,
  checkout: createCheckoutService({
    pool,
    venueId: config.VENUE_ID,
    saga,
    slots,
    readMenu: catalog.readMenu,
    promo: createPromoClient({ growthUrl: config.GROWTH_URL, getServiceToken: auth.getServiceToken }),
  }),
  moves: createOrderMovesService({ pool, stock: stockFor(config.INVENTORY_RESERVE, config.VENUE_ID) }),
  tracking: createTrackingService({ pool }),
  tickets: createTicketsService({
    pool,
    readMenu: catalog.readMenu,
    readTableLabel: createTableLabelReader({ venueUrl: config.VENUE_URL, getServiceToken: auth.getServiceToken }),
  }),
  history: createOrderHistory({ pool }),
  customerData,
  totals: createOrderTotals({ pool }),
  channelOrders: createChannelOrdersService({
    pool,
    venueId: config.VENUE_ID,
    saga,
    slots,
    readMenu: catalog.readMenu,
  }),
  orderExport: createOrderExport({ pool, venueId: config.VENUE_ID }),
  stream: { pollMs: config.STREAM_POLL_MS, heartbeatMs: 25_000, maxPerIp: config.STREAMS_PER_IP },
  placeLimit,
  resolveQr: createBookingClient({ bookingUrl: config.BOOKING_URL, getServiceToken: auth.getServiceToken }),
  qrLimit,
  qrBillLimit: rateLimit(limits, [perToken('qr-bill', config.QR_BILLS_PER_TOKEN_PER_HOUR)]),
  qrCallLimit: rateLimit(limits, [perToken('qr-call', config.QR_CALLS_PER_TOKEN_PER_HOUR)]),
  tableBill: createTableBillService({ pool, venueId: config.VENUE_ID }),
  auth,
  staffCookie: config.STAFF_COOKIE,
  customerCookie: config.CUSTOMER_COOKIE,
});
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
const relay = createRelay({ pool, broker, onError: (error) => logger.error({ err: error }, 'relay failed') });
relay.start();
const events = await consumeEvents({
  broker,
  pool,
  venueId: config.VENUE_ID,
  customerData,
  readRules,
  readDish: catalog.readDish,
  readMenu: catalog.readMenu,
  onError: (error) => logger.error({ err: error }, 'venue event failed'),
});
const sagaReplies = await consumeSagaReplies({
  broker,
  pool,
  saga,
  onError: (error) => logger.error({ err: error }, 'saga reply failed'),
});
const paymentEvents = await consumePayments({
  broker,
  pool,
  payments: createOrderPayments(),
  saga,
  onError: (error) => logger.error({ err: error }, 'payment event failed'),
});
const sweeper = saga.startSweeper(config.SAGA_SWEEP_MS, (error) => logger.error({ err: error }, 'saga sweep failed'));
const retention = startDailyJob({
  name: 'retention',
  isOn: config.RETENTION === 'on',
  logger,
  run: () => forgetOldOrders(pool),
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [
    retention,
    sweeper,
    paymentEvents,
    sagaReplies,
    events,
    relay,
    { stop: () => broker.close() },
    { stop: async () => valkey.disconnect() },
  ],
});
