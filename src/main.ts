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
import { Redis } from 'ioredis';
import { buildApp } from './app.js';
import { createCheckoutService } from './application/checkout.service.js';
import { createOrderMovesService } from './application/order-moves.service.js';
import { createOrdersService } from './application/orders.service.js';
import { createSlotsService } from './application/slots.service.js';
import { loadOrderingConfig } from './config.js';
import { consumeEvents } from './consumers/events.js';
import { createCatalogClient } from './infrastructure/catalog-client.js';
import { createVenueClient } from './infrastructure/venue-client.js';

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
  denylist: createSessionDenylist(valkey),
  identityUrl: config.IDENTITY_URL,
  clientId: 'ordering',
  clientSecret: config.SERVICE_CLIENT_SECRET,
});
const readRules = createVenueClient({ venueUrl: config.VENUE_URL, getServiceToken: auth.getServiceToken });
const catalog = createCatalogClient({ catalogUrl: config.CATALOG_URL });
const slots = createSlotsService({ pool, venueId: config.VENUE_ID, readRules });
const placeLimit = rateLimit(createValkeyStore(valkey), [
  { name: 'orders-place-ip', limit: config.ORDERS_PER_IP_PER_HOUR, windowMs: 3_600_000, key: byIp },
]);

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  orders: createOrdersService({ pool }),
  slots,
  checkout: createCheckoutService({ pool, venueId: config.VENUE_ID, slots, readMenu: catalog.readMenu }),
  moves: createOrderMovesService({ pool }),
  placeLimit,
  auth,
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
  readRules,
  readDish: catalog.readDish,
  onError: (error) => logger.error({ err: error }, 'venue event failed'),
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [events, relay, { stop: () => broker.close() }, { stop: async () => valkey.disconnect() }],
});
