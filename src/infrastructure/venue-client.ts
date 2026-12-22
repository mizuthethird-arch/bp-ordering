import { z } from 'zod';
import type { VenueRules } from '../domain/slots.js';

const TIMEOUT_MS = 2000;

const shift = z.object({ opens_at: z.string(), closes_at: z.string() });

const rulesSchema = z.object({
  read_at: z.iso.datetime(),
  accepting_orders: z.boolean(),
  paused: z.boolean(),
  paused_until: z.iso.datetime().nullable(),
  min_prep_minutes: z.int().min(0),
  last_order_before_close_min: z.int().min(0),
  slot_minutes: z.int().min(1),
  max_orders_per_slot: z.int().min(0),
  week: z.array(z.object({ weekday: z.int(), shifts: z.array(shift) })),
  closures: z.array(z.object({ date: z.string(), shifts: z.array(shift) })),
});

const tableSchema = z.object({ label: z.string() });

export interface VenueClientOptions {
  venueUrl: string;
  getServiceToken: (scope: string) => Promise<string>;
}

/** Reads the current rules from bp-venue with a service token. */
export function createVenueClient(options: VenueClientOptions): () => Promise<VenueRules> {
  return async () => {
    const token = await options.getServiceToken('venue.rules');
    const response = await fetch(`${options.venueUrl}/internal/venue/rules`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`venue rules request failed: ${String(response.status)}`);
    return rulesSchema.parse(await response.json());
  };
}

/** Reads the label of a table from bp-venue. Without an answer it is null, so the kitchen still gets its lines. */
export function createTableLabelReader(options: VenueClientOptions): (tableId: string) => Promise<string | null> {
  return async (tableId) => {
    try {
      const token = await options.getServiceToken('venue.tables');
      const response = await fetch(`${options.venueUrl}/internal/venue/tables/${encodeURIComponent(tableId)}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return tableSchema.parse(await response.json()).label;
    } catch {
      return null;
    }
  };
}
