import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { CustomerData } from '../application/customer-data.service.js';
import type { VenueRules } from '../domain/slots.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import { lockCatalogCopy, saveBundles, saveDish } from '../infrastructure/catalog-variants.repository.js';
import { saveRules } from '../infrastructure/venue-rules.repository.js';

export interface EventsConsumerDeps {
  broker: Broker;
  pool: DbPool;
  venueId: string;
  customerData: Pick<CustomerData, 'erase'>;
  readRules: () => Promise<VenueRules>;
  readDish: (productId: string) => Promise<CatalogDish | null>;
  readMenu: () => Promise<CatalogDish[]>;
  onError: (error: unknown) => void;
}

/** Keeps ordering's copies fresh (venue rules, one dish, the combos) and takes a customer's personal fields off the orders when they ask for erasure. */
export function consumeEvents(deps: EventsConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: 'ordering.events',
    bindings: [
      'venue.status',
      'venue.hours_changed',
      'product.updated',
      'menu.availability',
      'customer.erasure_requested',
    ],
    handler: async (event, tx) => {
      if (event.type === 'customer.erasure_requested') {
        await deps.customerData.erase(tx, event.venue_id, event.data);
        return;
      }
      if (event.type === 'product.updated' || event.type === 'menu.availability') {
        await lockCatalogCopy(tx);
        await saveDish(tx, event.data.product_id, await deps.readDish(event.data.product_id));
        await saveBundles(tx, await deps.readMenu());
        return;
      }
      await saveRules(tx, deps.venueId, await deps.readRules());
    },
    onError: deps.onError,
  });
}
