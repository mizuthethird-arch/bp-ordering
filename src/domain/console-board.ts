export const LATE_WITHOUT_PICKUP_MINUTES = 15;

export function minutesWaiting(placedAt: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - placedAt.getTime()) / 60_000));
}

/** An order the kitchen owes: past its pickup time, or waiting too long when it has none. */
export function isLate(order: { status: string; pickupAt: Date | null; placedAt: Date }, now: Date): boolean {
  if (order.status === 'ready') return false;
  if (order.pickupAt !== null) return now > order.pickupAt;
  return minutesWaiting(order.placedAt, now) >= LATE_WITHOUT_PICKUP_MINUTES;
}
