import { describe, expect, it } from 'vitest';
import { splitByVatRate } from '../src/domain/vat-split.js';

const food = { vat_rate_bp: 1000, total_cents: 2000 };
const drinks = { vat_rate_bp: 2100, total_cents: 1000 };

describe('splitByVatRate', () => {
  it('keeps the lines when nothing was taken off', () => {
    expect(splitByVatRate([food, drinks], 3000)).toEqual([food, drinks]);
  });

  it.each([2999, 2700, 1, 0])('spreads a total of %i in proportion and adds up to it', (total) => {
    const split = splitByVatRate([food, drinks], total);
    expect(split.reduce((sum, line) => sum + line.total_cents, 0)).toBe(total);
    expect(split.every((line) => line.total_cents >= 0)).toBe(true);
    expect(Math.abs((split[0]?.total_cents ?? 0) - (total * 2) / 3)).toBeLessThan(1);
  });

  it('puts an order without lines, or with free lines only, at 10%', () => {
    expect(splitByVatRate([], 500)).toEqual([{ vat_rate_bp: 1000, total_cents: 500 }]);
    expect(splitByVatRate([{ vat_rate_bp: 2100, total_cents: 0 }], 0)).toEqual([{ vat_rate_bp: 1000, total_cents: 0 }]);
  });
});
