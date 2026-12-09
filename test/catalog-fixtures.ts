import type { CatalogDish } from '../src/infrastructure/catalog-client.js';

export const PULPO = '0a000000-0000-4000-8000-000000000001';
export const PULPO_MEDIA = '0b000000-0000-4000-8000-000000000001';
export const PULPO_ENTERA = '0b000000-0000-4000-8000-000000000002';
export const TORTILLA = '0a000000-0000-4000-8000-000000000002';
export const TORTILLA_PINCHO = '0b000000-0000-4000-8000-000000000003';

/** A dish as the public catalog serves it. */
export function dish(change: Partial<CatalogDish> = {}): CatalogDish {
  return {
    id: PULPO,
    name: 'Pulpo á feira',
    is_available: true,
    variants: [
      { id: PULPO_MEDIA, name: 'Media', price_cents: 1100 },
      { id: PULPO_ENTERA, name: 'Ración', price_cents: 1900 },
    ],
    ...change,
  };
}

export const tortilla = (): CatalogDish => ({
  id: TORTILLA,
  name: 'Tortilla de patatas',
  is_available: true,
  variants: [{ id: TORTILLA_PINCHO, name: 'Pincho', price_cents: 350 }],
});
