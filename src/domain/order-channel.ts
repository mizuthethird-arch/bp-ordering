export const DELIVERY_CHANNELS = ['glovo', 'uber_eats', 'just_eat'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

const WITHOUT_SLOT: readonly string[] = ['table', ...DELIVERY_CHANNELS];

/** Orders at a table and orders of a delivery platform take no pickup slot. */
export const usesSlot = (channel: string): boolean => !WITHOUT_SLOT.includes(channel);
