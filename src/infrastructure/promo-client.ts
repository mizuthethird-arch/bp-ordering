import { z } from 'zod';

const TIMEOUT_MS = 2000;
const REFUSALS = ['promo_invalid', 'promo_expired', 'promo_used_up', 'promo_min_basket'];

const discountSchema = z.object({ promotion_id: z.string(), discount_cents: z.int().min(0) });
const refusalSchema = z.object({ error: z.object({ code: z.string() }) });

export type PromoResult = { promotion_id: string; discount_cents: number } | { refusal: string } | 'unavailable';

export type PromoClient = (input: {
  code: string;
  subtotal_cents: number;
  customer_id: string | null;
}) => Promise<PromoResult>;

export interface PromoClientOptions {
  growthUrl: string;
  getServiceToken: (scope: string) => Promise<string>;
}

/** Asks bp-growth with a service token what a promo code takes off a basket. Any failure of growth answers "unavailable". */
export function createPromoClient(options: PromoClientOptions): PromoClient {
  return async (input) => {
    try {
      const token = await options.getServiceToken('promotions.evaluate');
      const response = await fetch(`${options.growthUrl}/internal/promotions/evaluate`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 200) return discountSchema.parse(await response.json());
      if (response.status === 409) {
        const { error } = refusalSchema.parse(await response.json());
        if (REFUSALS.includes(error.code)) return { refusal: error.code };
      }
      return 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
}
