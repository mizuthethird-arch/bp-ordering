import { createOutbox } from '@barpraza/service-kit';
import type { StockPort } from '../ports/stock.js';

/** Used until bp-inventory exists: every reservation succeeds at once. */
export const alwaysReservedStock: StockPort = {
  reserve: () => Promise.resolve('reserved'),
  release: () => Promise.resolve(),
};

/** Sends the reserve and release commands to bp-inventory through the outbox. */
export function createInventoryStock(settings: { venueId: string }): StockPort {
  const outbox = createOutbox({ producer: 'ordering', venueId: settings.venueId });
  return {
    async reserve(tx, orderId, lines) {
      await outbox.enqueue(tx, 'inventory.reserve_stock', { order_id: orderId, lines });
      return 'waiting';
    },
    async release(tx, orderId) {
      await outbox.enqueue(tx, 'inventory.release_stock', { order_id: orderId });
    },
  };
}

export function stockFor(inventoryReserve: 'on' | 'off', venueId: string): StockPort {
  return inventoryReserve === 'on' ? createInventoryStock({ venueId }) : alwaysReservedStock;
}
