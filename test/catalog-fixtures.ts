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

export const BURGER = '0a000000-0000-4000-8000-000000000003';
export const BURGER_UNICA = '0b000000-0000-4000-8000-000000000004';
export const POCO_HECHA = '0c000000-0000-4000-8000-000000000001';
export const MUY_HECHA = '0c000000-0000-4000-8000-000000000002';
export const QUESO = '0c000000-0000-4000-8000-000000000003';
export const BACON = '0c000000-0000-4000-8000-000000000004';
export const HUEVO = '0c000000-0000-4000-8000-000000000005';

/** The required group of the burger: exactly one choice, free. */
export const PUNTO = {
  id: '0d000000-0000-4000-8000-000000000001',
  name: 'Punto',
  min_choices: 1,
  max_choices: 1,
  modifiers: [
    { id: POCO_HECHA, name: 'Poco hecha', price_delta_cents: 0 },
    { id: MUY_HECHA, name: 'Muy hecha', price_delta_cents: 0 },
  ],
};

/** The optional group of the burger: up to two choices, each with a price. */
export const EXTRAS = {
  id: '0d000000-0000-4000-8000-000000000002',
  name: 'Extras',
  min_choices: 0,
  max_choices: 2,
  modifiers: [
    { id: QUESO, name: 'Queso', price_delta_cents: 100 },
    { id: BACON, name: 'Bacon', price_delta_cents: 150 },
    { id: HUEVO, name: 'Huevo', price_delta_cents: 120 },
  ],
};

/** A dish of 9,00 € with a required group and an optional priced group. */
export const burger = (change: Partial<CatalogDish> = {}): CatalogDish => ({
  id: BURGER,
  name: 'Hamburguesa',
  is_available: true,
  variants: [{ id: BURGER_UNICA, name: 'Única', price_cents: 900 }],
  modifier_groups: [PUNTO, EXTRAS],
  ...change,
});

export const MENU = '0e000000-0000-4000-8000-000000000001';
export const PRIMERO_PULPO = '0f000000-0000-4000-8000-000000000001';
export const PRIMERO_TORTILLA = '0f000000-0000-4000-8000-000000000002';
export const SEGUNDO_BURGER = '0f000000-0000-4000-8000-000000000003';
export const SEGUNDO_TORTILLA = '0f000000-0000-4000-8000-000000000004';

const PRIMERO = {
  id: 'Primero',
  name: 'Primero',
  min_choices: 1,
  max_choices: 1,
  modifiers: [
    {
      id: PRIMERO_PULPO,
      name: 'Pulpo á feira · Media',
      price_delta_cents: 300,
      is_available: true,
      variant_id: PULPO_MEDIA,
    },
    {
      id: PRIMERO_TORTILLA,
      name: 'Tortilla de patatas',
      price_delta_cents: 0,
      is_available: true,
      variant_id: TORTILLA_PINCHO,
    },
  ],
};

const SEGUNDO = {
  id: 'Segundo',
  name: 'Segundo',
  min_choices: 1,
  max_choices: 1,
  modifiers: [
    { id: SEGUNDO_BURGER, name: 'Hamburguesa', price_delta_cents: 0, is_available: true, variant_id: BURGER_UNICA },
    {
      id: SEGUNDO_TORTILLA,
      name: 'Tortilla de patatas',
      price_delta_cents: 0,
      is_available: true,
      variant_id: TORTILLA_PINCHO,
    },
  ],
};

/** The menú del día of 14,00 €, Monday to Friday from 13:00 to 16:00, as readMenu returns it. */
export const menuDelDia = (change: Partial<CatalogDish> = {}): CatalogDish => ({
  id: MENU,
  name: 'Menú del día',
  is_available: true,
  variants: [{ id: MENU, name: 'Menú del día', price_cents: 1400 }],
  modifier_groups: [PRIMERO, SEGUNDO],
  sale_hours: { days: [1, 2, 3, 4, 5], starts_at: '13:00', ends_at: '16:00' },
  ...change,
});

/** The menú del día while the pulpo of its first course is sold out. */
export const menuWithoutPulpo = (): CatalogDish => {
  const [pulpo, ...others] = PRIMERO.modifiers;
  const soldOut = { ...pulpo, is_available: false } as (typeof PRIMERO.modifiers)[number];
  return menuDelDia({ modifier_groups: [{ ...PRIMERO, modifiers: [soldOut, ...others] }, SEGUNDO] });
};
