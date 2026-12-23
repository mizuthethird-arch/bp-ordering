import type { DbPool } from '@barpraza/service-kit';
import { chooseModifiers, type LineModifier } from '../domain/line-modifiers.js';
import { OrderError } from '../domain/order-state.js';
import { priceAt } from '../domain/price-offers.js';
import { isOnSale, type SaleHours } from '../domain/sale-hours.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import {
  findVariants,
  hasVariants,
  saveMenu,
  type CatalogVariant,
} from '../infrastructure/catalog-variants.repository.js';
import type { StockLine } from '../ports/stock.js';

export interface CartLine {
  variant_id: string;
  qty: number;
  note?: string | undefined;
  modifiers?: string[] | undefined;
}

/** Where and when something is ordered: an offer can lower its price. */
export interface Sale {
  channel: string;
  at: Date;
}

export interface QuoteLine {
  variant_id: string;
  name: string;
  qty: number;
  unit_price_cents: number;
  line_cents: number;
  note: string | null;
  modifiers: LineModifier[];
}

export interface PricedLine {
  line: QuoteLine;
  sale_hours: SaleHours | null;
  /** The variants that leave the stock: the dish, or the chosen dishes of a combo. */
  stock_variant_ids: string[];
}

/** Prices one line with ordering's copy of the carta. Nothing the client sends sets a price. */
export function priceLine(variant: CatalogVariant, item: CartLine, sale: Sale): PricedLine {
  const modifiers = chooseModifiers(variant.modifier_groups, item.modifiers ?? []);
  const basePrice = priceAt(variant.price_cents, variant.offers, sale.channel, sale.at);
  const unitPrice = modifiers.reduce((sum, modifier) => sum + modifier.price_delta_cents, basePrice);
  const chosenDishes = variant.modifier_groups
    .flatMap((group) => group.modifiers)
    .filter((option) => modifiers.some((modifier) => modifier.id === option.id))
    .flatMap((option) => option.variant_id ?? []);
  return {
    line: {
      variant_id: item.variant_id,
      name: variant.name,
      qty: item.qty,
      unit_price_cents: unitPrice,
      line_cents: unitPrice * item.qty,
      note: item.note ?? null,
      modifiers,
    },
    sale_hours: variant.sale_hours,
    stock_variant_ids: chosenDishes.length > 0 ? chosenDishes : [item.variant_id],
  };
}

/** Prices the lines of a cart or a ticket. The first use copies the whole carta. */
export function createLinePricer(deps: { pool: DbPool; readMenu: () => Promise<CatalogDish[]> }) {
  const { pool, readMenu } = deps;
  return async (items: CartLine[], sale: Sale): Promise<PricedLine[]> => {
    if (!(await hasVariants(pool))) await saveMenu(pool, await readMenu());
    const variants = await findVariants(
      pool,
      items.map((item) => item.variant_id),
    );
    return items.map((item) => {
      const variant = variants.find((candidate) => candidate.variant_id === item.variant_id);
      if (variant === undefined || !variant.is_available) {
        throw new OrderError(409, 'product_unavailable', 'A product in the cart is not available', {
          variant_id: item.variant_id,
        });
      }
      return priceLine(variant, item, sale);
    });
  };
}

/** Refuses the lines when one of them is a combo that is not served at that time. */
export function refuseOutOfHours(lines: PricedLine[], at: Date): void {
  if (lines.some((priced) => !isOnSale(priced.sale_hours, at))) {
    throw new OrderError(409, 'bundle_not_served', 'A menu is not served at that time');
  }
}

/** What the lines take from the stock, with each variant once. */
export function stockLinesOf(lines: PricedLine[]): StockLine[] {
  const totals = new Map<string, number>();
  for (const { line, stock_variant_ids: variantIds } of lines) {
    for (const id of variantIds) totals.set(id, (totals.get(id) ?? 0) + line.qty);
  }
  return [...totals].map(([variant_id, qty]) => ({ variant_id, qty }));
}
