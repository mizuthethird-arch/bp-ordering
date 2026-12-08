import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { VenueRules } from '../domain/slots.js';

export async function findRules(db: DbPool, venueId: string): Promise<VenueRules | null> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT rules FROM venue_rules WHERE venue_id = ?', [venueId]);
  return rows[0] ? (rows[0]['rules'] as VenueRules) : null;
}

/** Keeps the newest copy: rules read earlier than the stored ones are ignored. */
export async function saveRules(db: DbPool | PoolConnection, venueId: string, rules: VenueRules): Promise<void> {
  await db.query(
    `INSERT INTO venue_rules (venue_id, rules, read_at) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE rules = IF(VALUES(read_at) >= read_at, VALUES(rules), rules),
       read_at = GREATEST(read_at, VALUES(read_at))`,
    [venueId, JSON.stringify(rules), new Date(rules.read_at)],
  );
}
