import { migrationRoundTrip, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { runMigrations } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let mysql: MysqlHandle;
let db: TestDatabase;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

async function columns(table: string): Promise<string[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SHOW COLUMNS FROM \`${table}\``);
  return rows.map((row) => String(row['Field']));
}

describe('migrations', () => {
  it.each([
    ['orders', ['customer_id', 'table_id', 'device_id', 'business_date']],
    [
      'order_items',
      ['variant_id', 'name', 'price_cents', 'qty', 'note', 'station', 'sent_at', 'served_at', 'voided_at', 'version'],
    ],
    ['order_events', ['order_id', 'type', 'staff_name', 'device_name']],
    ['order_counters', ['venue_id', 'business_date', 'last_number']],
    ['pickup_slots', ['starts_at', 'capacity', 'reserved']],
    ['orders', ['tracking_token_hash', 'customer_email', 'locale']],
    ['catalog_variants', ['variant_id', 'product_id', 'name', 'price_cents', 'is_available', 'read_at']],
    ['order_sagas', ['order_id', 'step', 'status', 'attempts', 'stock_reserved', 'deadline_at']],
    ['orders', ['paid_cents', 'refunded_cents', 'comped_cents', 'payment_status', 'paid_at']],
    ['order_payment_facts', ['kind', 'fact_id', 'order_id', 'amount_cents']],
    ['orders', ['discount_cents', 'promotion_id']],
    ['orders', ['table_label']],
    ['order_item_modifiers', ['order_item_id', 'modifier_id', 'group_name', 'name', 'price_delta_cents', 'sort']],
    ['catalog_variants', ['modifier_groups', 'sale_hours', 'is_bundle', 'vat_rate_bp', 'offers']],
    ['order_items', ['vat_rate_bp']],
    ['catalog_copy_lock', ['id']],
  ])('gives %s its columns', async (table, expected) => {
    expect(await columns(table)).toEqual(expect.arrayContaining(expected));
  });

  it('gives catalog_copy_lock exactly one row to lock', async () => {
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id FROM catalog_copy_lock');
    expect(rows).toEqual([{ id: 1 }]);
  });

  it('has no foreign key leaving the ordering database tables', async () => {
    const [rows] = await db.pool.query<RowDataPacket[]>(
      `SELECT REFERENCED_TABLE_NAME AS target FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
    );
    expect(rows.map((row) => String(row['target'])).sort()).toEqual(['order_items', 'orders', 'orders', 'orders']);
  });

  it('refuses to reserve a slot over its capacity', async () => {
    await expect(
      db.pool.query('INSERT INTO pickup_slots (venue_id, starts_at, capacity, reserved) VALUES (?, NOW(3), 4, 5)', [
        'v',
      ]),
    ).rejects.toThrow(/chk_pickup_slots_capacity/);
  });

  it('gives the same schema after up, down and up', async () => {
    await migrationRoundTrip('migrations');
  });
});
