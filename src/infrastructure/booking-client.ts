import { z } from 'zod';

const TIMEOUT_MS = 2000;

const tableSchema = z.object({ table_id: z.string(), table_label: z.string() });
const refusalSchema = z.object({ error: z.object({ code: z.string() }) });

export type QrTable = z.infer<typeof tableSchema>;

export type BookingClient = (token: string) => Promise<QrTable | 'not_found' | 'rotated' | 'unavailable'>;

export interface BookingClientOptions {
  bookingUrl: string;
  getServiceToken: (scope: string) => Promise<string>;
}

/** Asks bp-booking with a service token which table a QR belongs to. Any failure of booking answers "unavailable". */
export function createBookingClient(options: BookingClientOptions): BookingClient {
  return async (token) => {
    try {
      const serviceToken = await options.getServiceToken('qr.resolve');
      const response = await fetch(`${options.bookingUrl}/internal/qr/${encodeURIComponent(token)}`, {
        headers: { authorization: `Bearer ${serviceToken}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 200) return tableSchema.parse(await response.json());
      if (response.status === 404) return 'not_found';
      if (response.status === 410) {
        const { error } = refusalSchema.parse(await response.json());
        if (error.code === 'qr_rotated') return 'rotated';
      }
      return 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
}
