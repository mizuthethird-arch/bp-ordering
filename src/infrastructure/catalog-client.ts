import { z } from 'zod';
import type { SaleHours } from '../domain/sale-hours.js';

const TIMEOUT_MS = 2000;
const PLAIN_ID = /^[0-9a-f-]{1,36}$/i;

const optionSchema = z.object({
  id: z.string(),
  name: z.string(),
  price_delta_cents: z.int().min(0),
  is_available: z.boolean().optional(),
  variant_id: z.string().optional(),
});

const groupSchema = z.object({
  id: z.string(),
  name: z.string(),
  min_choices: z.int().min(0),
  max_choices: z.int().min(1),
  modifiers: z.array(optionSchema),
});

const offerSchema = z.object({
  price_cents: z.int().min(0),
  days: z.array(z.int()),
  starts_at: z.string(),
  ends_at: z.string(),
  channels: z.array(z.string()),
});

const dishSchema = z.object({
  id: z.string(),
  name: z.string(),
  is_available: z.boolean(),
  variants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      price_cents: z.int().min(0),
      vat_rate_bp: z.int().min(0).optional(),
      offers: z.array(offerSchema).optional(),
    }),
  ),
  modifier_groups: z.array(groupSchema).optional(),
});

const bundleSchema = z.object({
  id: z.string(),
  name: z.string(),
  price_cents: z.int().min(0),
  days: z.array(z.int()),
  starts_at: z.string(),
  ends_at: z.string(),
  starts_on: z.string().nullable().optional(),
  ends_on: z.string().nullable().optional(),
  courses: z.array(z.object({ name: z.string(), options: z.array(optionSchema) })),
});

const menuSchema = z.object({
  categories: z.array(z.object({ items: z.array(dishSchema) })),
  bundles: z.array(bundleSchema).default([]),
});

export type CatalogDish = z.infer<typeof dishSchema> & {
  /** Only a combo has hours. */
  sale_hours?: SaleHours;
};

/** A combo is ordered like a dish with one required choice for each course. */
function toDish({ id, name, price_cents, courses, ...hours }: z.infer<typeof bundleSchema>): CatalogDish {
  return {
    id,
    name,
    is_available: true,
    variants: [{ id, name, price_cents }],
    modifier_groups: courses.map((course) => ({
      id: course.name,
      name: course.name,
      min_choices: 1,
      max_choices: 1,
      modifiers: course.options,
    })),
    sale_hours: hours,
  };
}

export interface CatalogClient {
  /** Every dish of the carta, then every combo as a dish. */
  readMenu(): Promise<CatalogDish[]>;
  /** The public dish, or null when the catalog no longer shows it. */
  readDish(productId: string): Promise<CatalogDish | null>;
}

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status !== 200 && response.status !== 404) {
    throw new Error(`catalog request failed: ${String(response.status)}`);
  }
  return { status: response.status, body: await response.json() };
}

/** Reads the public carta of bp-catalog: the prices and availability ordering copies. */
export function createCatalogClient(options: { catalogUrl: string }): CatalogClient {
  return {
    async readMenu() {
      const { status, body } = await getJson(`${options.catalogUrl}/api/v1/menu`);
      if (status !== 200) throw new Error(`catalog request failed: ${String(status)}`);
      const menu = menuSchema.parse(body);
      return [...menu.categories.flatMap((category) => category.items), ...menu.bundles.map(toDish)];
    },
    async readDish(productId) {
      if (!PLAIN_ID.test(productId)) throw new Error('not a product id');
      const { status, body } = await getJson(`${options.catalogUrl}/api/v1/products/${productId}`);
      return status === 404 ? null : dishSchema.parse(body);
    },
  };
}
