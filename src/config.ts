import { loadConfig, type EnvSource } from '@barpraza/service-kit';
import { z } from 'zod';

/** Reads the settings of bp-ordering on top of the common ones. */
export function loadOrderingConfig(source: EnvSource = process.env) {
  return loadConfig(
    {
      VENUE_ID: z.string().min(1),
      VENUE_URL: z.url(),
      CATALOG_URL: z.url(),
      ORDERS_PER_IP_PER_HOUR: z.coerce.number().int().min(1).default(20),
      IDENTITY_URL: z.url(),
      SERVICE_CLIENT_SECRET: z.string().min(1),
      VALKEY_URL: z.url(),
      JWKS_URL: z.url(),
      JWT_ISSUER: z.string().min(1),
      STAFF_COOKIE: z.string().min(1).default('__Host-bp_s_at'),
      INVENTORY_RESERVE: z.enum(['on', 'off']).default('off'),
      SAGA_SWEEP_MS: z.coerce.number().int().min(100).default(2000),
    },
    source,
  );
}
