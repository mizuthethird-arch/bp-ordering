/** Where each status may go next. Pickup orders: new → preparing → ready → collected. Tickets: open → paid. */
export const MOVES: Record<string, string[]> = {
  new: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['collected', 'cancelled'],
  collected: [],
  open: ['paid'],
  paid: [],
  cancelled: [],
};

export function canMove(from: string, to: string): boolean {
  return MOVES[from]?.includes(to) ?? false;
}

/** A refusal the client must see: its HTTP status, a lowercase code and optional details. */
export class OrderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
  }

  body(): { error: Record<string, string> } {
    return { error: { code: this.code, message: this.message, ...this.details } };
  }
}
