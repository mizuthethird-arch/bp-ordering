import { describe, expect, it } from 'vitest';
import { chooseModifiers } from '../src/domain/line-modifiers.js';
import { OrderError } from '../src/domain/order-state.js';
import {
  BACON,
  EXTRAS,
  HUEVO,
  MUY_HECHA,
  POCO_HECHA,
  PRIMERO_PULPO,
  PRIMERO_TORTILLA,
  PUNTO,
  QUESO,
  SEGUNDO_BURGER,
  menuWithoutPulpo,
} from './catalog-fixtures.js';

const groups = [PUNTO, EXTRAS];
const poco = { id: POCO_HECHA, group_name: 'Punto', name: 'Poco hecha', price_delta_cents: 0 };
const queso = { id: QUESO, group_name: 'Extras', name: 'Queso', price_delta_cents: 100 };
const bacon = { id: BACON, group_name: 'Extras', name: 'Bacon', price_delta_cents: 150 };

function refusal(choose: () => unknown): OrderError {
  try {
    choose();
  } catch (error) {
    expect(error).toBeInstanceOf(OrderError);
    return error as OrderError;
  }
  throw new Error('nothing was refused');
}

describe('chooseModifiers', () => {
  it.each([
    ['only the required choice', [POCO_HECHA], [poco]],
    ['one extra', [POCO_HECHA, QUESO], [poco, queso]],
    ['as many extras as allowed', [POCO_HECHA, QUESO, BACON], [poco, queso, bacon]],
    ['another order in the request', [BACON, QUESO, POCO_HECHA], [poco, queso, bacon]],
  ])('answers the chosen modifiers in the order of the menu: %s', (_name, chosen, expected) => {
    expect(chooseModifiers(groups, chosen)).toEqual(expected);
  });

  it('answers nothing for a dish without groups, or with optional ones and no choice', () => {
    expect(chooseModifiers([], [])).toEqual([]);
    expect(chooseModifiers([EXTRAS], [])).toEqual([]);
  });

  it.each([
    ['no choice in a required group', []],
    ['only extras', [QUESO]],
    ['two choices where one is allowed', [POCO_HECHA, MUY_HECHA]],
    ['three extras where two are allowed', [POCO_HECHA, QUESO, BACON, HUEVO]],
  ])('refuses %s with modifier_choices', (_name, chosen) => {
    const error = refusal(() => chooseModifiers(groups, chosen));
    expect([error.status, error.code]).toEqual([409, 'modifier_choices']);
  });

  it.each([
    ['an unknown id', groups, [POCO_HECHA, 'nope']],
    ['text that looks like SQL', groups, [POCO_HECHA, "' OR 1=1 --"]],
    ['a modifier of another dish', [PUNTO], [POCO_HECHA, QUESO]],
    ['any modifier on a dish without groups', [], [QUESO]],
  ])('refuses %s with modifier_unavailable', (_name, menu, chosen) => {
    const error = refusal(() => chooseModifiers(menu, chosen));
    expect([error.status, error.code]).toEqual([409, 'modifier_unavailable']);
  });

  it('refuses an option that is sold out, and takes the others', () => {
    const courses = menuWithoutPulpo().modifier_groups ?? [];
    expect(refusal(() => chooseModifiers(courses, [PRIMERO_PULPO, SEGUNDO_BURGER])).code).toBe('modifier_unavailable');
    expect(chooseModifiers(courses, [PRIMERO_TORTILLA, SEGUNDO_BURGER]).map((chosen) => chosen.name)).toEqual([
      'Tortilla de patatas',
      'Hamburguesa',
    ]);
  });
});
