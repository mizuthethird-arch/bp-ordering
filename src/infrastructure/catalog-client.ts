import { z } from 'zod';

const TIMEOUT_MS = 2000;
const PLAIN_ID = /^[0-9a-f-]{1,36}$/i;

const dishSchema = z.object({
  id: z.string(),
  name: z.string(),
  is_available: z.boolean(),
  variants: z.array(z.object({ id: z.string(), name: z.string(), price_cents: z.int().min(0) })),
});

const menuSchema = z.object({ categories: z.array(z.object({ items: z.array(dishSchema) })) });

export type CatalogDish = z.infer<typeof dishSchema>;

export interface CatalogClient {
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
      return menuSchema.parse(body).categories.flatMap((category) => category.items);
    },
    async readDish(productId) {
      if (!PLAIN_ID.test(productId)) throw new Error('not a product id');
      const { status, body } = await getJson(`${options.catalogUrl}/api/v1/products/${productId}`);
      return status === 404 ? null : dishSchema.parse(body);
    },
  };
}
