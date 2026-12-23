import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { splitByVatRate, type VatTotal } from '../domain/vat-split.js';

/** Keeps on each new line the VAT rate its variant has now, so a later change of the carta does not touch the order. */
export async function saveLineVatRates(tx: PoolConnection, lineIds: string[]): Promise<void> {
  await tx.query(
    `UPDATE order_items i JOIN catalog_variants v ON v.variant_id = i.variant_id
        SET i.vat_rate_bp = v.vat_rate_bp WHERE i.id IN (?)`,
    [lineIds],
  );
}

/** The order total by VAT rate, voided lines left out. */
export async function readVatTotals(tx: PoolConnection, orderId: string, totalCents: number): Promise<VatTotal[]> {
  const [rows] = await tx.query<RowDataPacket[]>(
    `SELECT vat_rate_bp, SUM(price_cents * qty) AS total_cents FROM order_items
      WHERE order_id = ? AND voided_at IS NULL GROUP BY vat_rate_bp ORDER BY vat_rate_bp`,
    [orderId],
  );
  const lines = rows.map((row) => ({
    vat_rate_bp: Number(row['vat_rate_bp']),
    total_cents: Number(row['total_cents']),
  }));
  return splitByVatRate(lines, totalCents);
}
