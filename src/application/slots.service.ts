import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import { businessDate } from '../domain/business-clock.js';
import { openNow, slotTimes, type VenueRules } from '../domain/slots.js';
import { findRules, saveRules } from '../infrastructure/venue-rules.repository.js';

export interface PickupSlot {
  starts_at: string;
  remaining: number;
}

export interface PickupSlots {
  date: string;
  /** The first free slot of today, null for any other date. */
  asap: PickupSlot | null;
  slots: PickupSlot[];
}

export interface SlotsService {
  /** The free pickup slots of a business date, today when none is given. */
  free(date?: string): Promise<PickupSlots>;
  /** When an order at a table placed now is ready, null while the bar takes no orders. It holds no pickup slot. */
  tableReadyAt(): Promise<string | null>;
}

export interface SlotsDeps {
  pool: DbPool;
  venueId: string;
  /** Asks bp-venue; used only while ordering has no copy of the rules yet. */
  readRules: () => Promise<VenueRules>;
  now?: () => Date;
}

export function createSlotsService(deps: SlotsDeps): SlotsService {
  const { pool, venueId } = deps;
  const now = deps.now ?? ((): Date => new Date());

  async function currentRules(): Promise<VenueRules> {
    const stored = await findRules(pool, venueId);
    if (stored !== null) return stored;
    const rules = await deps.readRules();
    await saveRules(pool, venueId, rules);
    return rules;
  }

  /** How many orders already hold each of the times, by instant. */
  async function reservedAt(times: Date[]): Promise<Map<number, number>> {
    if (times.length === 0) return new Map();
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT starts_at, reserved FROM pickup_slots WHERE venue_id = ? AND starts_at IN (?)',
      [venueId, times],
    );
    return new Map(rows.map((row) => [(row['starts_at'] as Date).getTime(), Number(row['reserved'])]));
  }

  return {
    async free(date) {
      const at = now();
      const today = businessDate(at);
      const day = date ?? today;
      const rules = await currentRules();
      const times = slotTimes(rules, day, at);
      const reserved = await reservedAt(times);
      const slots = times
        .map((time) => ({
          starts_at: time.toISOString(),
          remaining: rules.max_orders_per_slot - (reserved.get(time.getTime()) ?? 0),
        }))
        .filter((slot) => slot.remaining > 0);
      return { date: day, asap: day === today ? (slots[0] ?? null) : null, slots };
    },

    async tableReadyAt() {
      const at = now();
      const rules = await currentRules();
      return openNow(rules, at) ? new Date(at.getTime() + rules.min_prep_minutes * 60_000).toISOString() : null;
    },
  };
}
