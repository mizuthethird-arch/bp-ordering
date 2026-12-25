import { loadConfig, type EnvSource } from '@barpraza/service-kit';
import { z } from 'zod';

/** Reads the settings of bp-ordering on top of the common ones. */
export function loadOrderingConfig(source: EnvSource = process.env) {
  return loadConfig(
    {
      VENUE_ID: z.string().min(1),
      VENUE_URL: z.url(),
      CATALOG_URL: z.url(),
      GROWTH_URL: z.url().default('http://growth:3000'),
      ORDERS_PER_IP_PER_HOUR: z.coerce.number().int().min(1).default(20),
      BOOKING_URL: z.url().default('http://booking:3000'),
      QR_ORDERS_PER_TOKEN_PER_HOUR: z.coerce.number().int().min(1).default(30),
      QR_ORDERS_PER_IP_PER_HOUR: z.coerce.number().int().min(1).default(120),
      QR_CALLS_PER_TOKEN_PER_HOUR: z.coerce.number().int().min(1).default(20),
      QR_BILLS_PER_TOKEN_PER_HOUR: z.coerce.number().int().min(1).default(600),
      IDENTITY_URL: z.url(),
      SERVICE_CLIENT_SECRET: z.string().min(1),
      VALKEY_URL: z.url(),
      JWKS_URL: z.url(),
      JWT_ISSUER: z.string().min(1),
      STAFF_COOKIE: z.string().min(1).default('__Host-bp_s_at'),
      CUSTOMER_COOKIE: z.string().min(1).default('__Host-bp_c_at'),
      STREAM_POLL_MS: z.coerce.number().int().min(100).default(500),
      STREAMS_PER_IP: z.coerce.number().int().min(1).default(10),
      INVENTORY_RESERVE: z.enum(['on', 'off']).default('off'),
      ONLINE_PAYMENT_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(900),
      SAGA_SWEEP_MS: z.coerce.number().int().min(100).default(2000),
      RETENTION: z.enum(['on', 'off']).default('off'),
    },
    source,
  );
}
