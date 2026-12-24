import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ModifierGroup } from '../domain/line-modifiers.js';
import type { PriceOffer } from '../domain/price-offers.js';
import type { SaleHours } from '../domain/sale-hours.js';
import type { CatalogDish } from './catalog-client.js';

export interface CatalogVariant {
  variant_id: string;
  name: string;
  price_cents: number;
  is_available: boolean;
  modifier_groups: ModifierGroup[];
  /** When a combo is sold; null for a dish. */
  sale_hours: SaleHours | null;
  /** The lower prices by time of the variant. */
  offers: PriceOffer[];
}

export const DEFAULT_VAT_RATE_BP = 1000;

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
    JSON.stringify(dish.modifier_groups ?? []),
    dish.sale_hours === undefined ? null : JSON.stringify(dish.sale_hours),
    dish.sale_hours === undefined ? 0 : 1,
    variant.vat_rate_bp ?? DEFAULT_VAT_RATE_BP,
    JSON.stringify(variant.offers ?? []),
  ]);
  await db.query(
    `INSERT INTO catalog_variants
       (variant_id, product_id, name, price_cents, is_available, read_at, modifier_groups, sale_hours, is_bundle,
        vat_rate_bp, offers)
     VALUES ?`,
    [rows],
  );
}

export async function saveMenu(db: Db, dishes: CatalogDish[]): Promise<void> {
  for (const dish of dishes) await saveDish(db, dish.id, dish);
}

/** Lets one message at a time refresh the copy. Take it before reading the catalog, so an older read never overwrites a newer one. */
export async function lockCatalogCopy(tx: PoolConnection): Promise<void> {
  await tx.query('SELECT id FROM catalog_copy_lock WHERE id = 1 FOR UPDATE');
}

/** Replaces ordering's copy of every combo with the combos of the menu. Deletes by product, so it locks no other dish. */
export async function saveBundles(db: Db, dishes: CatalogDish[]): Promise<void> {
  const [bundles] = await db.query<RowDataPacket[]>(
    'SELECT DISTINCT product_id FROM catalog_variants WHERE is_bundle = 1',
  );
  for (const bundle of bundles) await saveDish(db, String(bundle['product_id']), null);
  await saveMenu(
    db,
    dishes.filter((dish) => dish.sale_hours !== undefined),
  );
}

export async function hasVariants(db: Db): Promise<boolean> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT 1 FROM catalog_variants LIMIT 1');
  return rows.length > 0;
}

export async function findVariants(db: Db, variantIds: string[]): Promise<CatalogVariant[]> {
  if (variantIds.length === 0) return [];
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT variant_id, name, price_cents, is_available, modifier_groups, sale_hours, offers FROM catalog_variants
      WHERE variant_id IN (?) ORDER BY price_cents, variant_id`,
    [variantIds],
  );
  return rows.map((row) => ({
    variant_id: String(row['variant_id']),
    name: String(row['name']),
    price_cents: Number(row['price_cents']),
    is_available: row['is_available'] === 1,
    modifier_groups: (row['modifier_groups'] ?? []) as ModifierGroup[],
    sale_hours: row['sale_hours'] as SaleHours | null,
    offers: (row['offers'] ?? []) as PriceOffer[],
  }));
}
