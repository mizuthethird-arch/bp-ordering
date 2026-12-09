import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { CatalogDish } from './catalog-client.js';

export interface CatalogVariant {
  variant_id: string;
  name: string;
  price_cents: number;
  is_available: boolean;
}

type Db = DbPool | PoolConnection;

/** "Pulpo á feira · Media"; a dish with a single variant keeps its own name. */
function lineName(dish: CatalogDish, variantName: string): string {
  return dish.variants.length === 1 ? dish.name : `${dish.name} · ${variantName}`;
}

/** Replaces ordering's copy of one dish. A null dish (no longer on the carta) is removed. */
export async function saveDish(db: Db, productId: string, dish: CatalogDish | null): Promise<void> {
  await db.query('DELETE FROM catalog_variants WHERE product_id = ?', [productId]);
  if (dish === null || dish.variants.length === 0) return;
  const now = new Date();
  const rows = dish.variants.map((variant) => [
    variant.id,
    productId,
    lineName(dish, variant.name),
    variant.price_cents,
    dish.is_available ? 1 : 0,
    now,
  ]);
  await db.query(
    'INSERT INTO catalog_variants (variant_id, product_id, name, price_cents, is_available, read_at) VALUES ?',
    [rows],
  );
}

export async function saveMenu(db: Db, dishes: CatalogDish[]): Promise<void> {
  for (const dish of dishes) await saveDish(db, dish.id, dish);
}

export async function hasVariants(db: Db): Promise<boolean> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT 1 FROM catalog_variants LIMIT 1');
  return rows.length > 0;
}

export async function findVariants(db: Db, variantIds: string[]): Promise<CatalogVariant[]> {
  if (variantIds.length === 0) return [];
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT variant_id, name, price_cents, is_available FROM catalog_variants
      WHERE variant_id IN (?) ORDER BY price_cents, variant_id`,
    [variantIds],
  );
  return rows.map((row) => ({
    variant_id: String(row['variant_id']),
    name: String(row['name']),
    price_cents: Number(row['price_cents']),
    is_available: row['is_available'] === 1,
  }));
}
