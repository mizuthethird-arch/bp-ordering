export interface VatTotal {
  vat_rate_bp: number;
  total_cents: number;
}

/** Spreads the order total over the VAT rates of its lines, so a discount lowers each rate in proportion. */
export function splitByVatRate(lines: VatTotal[], totalCents: number): VatTotal[] {
  const subtotal = lines.reduce((sum, line) => sum + line.total_cents, 0);
  if (subtotal === 0) return [{ vat_rate_bp: 1000, total_cents: totalCents }];
  let left = totalCents;
  return lines.map((line, index) => {
    const share = index === lines.length - 1 ? left : Math.round((line.total_cents * totalCents) / subtotal);
    left -= share;
    return { vat_rate_bp: line.vat_rate_bp, total_cents: share };
  });
}
