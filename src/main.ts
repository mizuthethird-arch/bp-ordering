import {
  createAuth,
  createBroker,
  createLogger,
  createPool,
  createSessionDenylist,
  listenForShutdown,
} from '@barpraza/service-kit';
import { Redis } from 'ioredis';
import { buildApp } from './app.js';
import { createOrdersService } from './application/orders.service.js';
import { createSlotsService } from './application/slots.service.js';
import { loadOrderingConfig } from './config.js';
import { consumeVenueEvents } from './consumers/venue.js';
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

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  orders: createOrdersService({ pool }),
  slots: createSlotsService({ pool, venueId: config.VENUE_ID, readRules }),
  auth,
});
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
const venueEvents = await consumeVenueEvents({
  broker,
  pool,
  venueId: config.VENUE_ID,
  readRules,
  onError: (error) => logger.error({ err: error }, 'venue event failed'),
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [venueEvents, { stop: () => broker.close() }, { stop: async () => valkey.disconnect() }],
});
