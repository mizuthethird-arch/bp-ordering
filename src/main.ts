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
import { loadOrderingConfig } from './config.js';

const config = loadOrderingConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const valkey = new Redis(config.VALKEY_URL, { maxRetriesPerRequest: 1 });
valkey.on('error', (error) => logger.error({ err: error }, 'valkey failed'));

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  orders: createOrdersService({ pool }),
  auth: createAuth({
    jwksUrl: config.JWKS_URL,
    issuer: config.JWT_ISSUER,
    staffCookie: config.STAFF_COOKIE,
    denylist: createSessionDenylist(valkey),
  }),
});
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [{ stop: () => broker.close() }, { stop: async () => valkey.disconnect() }],
});
