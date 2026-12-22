import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { LineModifier } from '../domain/line-modifiers.js';

/** Stores the modifiers of order lines as they are now, so a later change of the carta does not change the order. */
export async function saveLineModifiers(
  tx: PoolConnection,
  lines: { id: string; modifiers: LineModifier[] }[],
): Promise<void> {
  const rows = lines.flatMap((line) =>
    line.modifiers.map((modifier, sort) => [
      randomUUID(),
      line.id,
      modifier.id,
      modifier.group_name,
      modifier.name,
      modifier.price_delta_cents,
      sort,
    ]),
  );
  if (rows.length === 0) return;
  await tx.query(
    `INSERT INTO order_item_modifiers (id, order_item_id, modifier_id, group_name, name, price_delta_cents, sort)
     VALUES ?`,
    [rows],
  );
}

/** Answers a function that gives the stored modifiers of each of these order lines. */
export async function readLineModifiers(
  db: DbPool | PoolConnection,
  itemIds: string[],
): Promise<(itemId: string) => LineModifier[]> {
  if (itemIds.length === 0) return () => [];
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT order_item_id, modifier_id, group_name, name, price_delta_cents FROM order_item_modifiers
      WHERE order_item_id IN (?) ORDER BY sort`,
    [itemIds],
  );
  return (itemId) =>
    rows
      .filter((row) => row['order_item_id'] === itemId)
      .map((row) => ({
        id: String(row['modifier_id']),
        group_name: String(row['group_name']),
        name: String(row['name']),
        price_delta_cents: Number(row['price_delta_cents']),
      }));
}
