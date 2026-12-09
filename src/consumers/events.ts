import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { VenueRules } from '../domain/slots.js';
import type { CatalogDish } from '../infrastructure/catalog-client.js';
import { saveDish } from '../infrastructure/catalog-variants.repository.js';
import { saveRules } from '../infrastructure/venue-rules.repository.js';

export interface EventsConsumerDeps {
  broker: Broker;
  pool: DbPool;
  venueId: string;
  readRules: () => Promise<VenueRules>;
  readDish: (productId: string) => Promise<CatalogDish | null>;
  onError: (error: unknown) => void;
}

/** Keeps ordering's copies fresh: the venue rules on venue events, one dish on catalog events. */
export function consumeEvents(deps: EventsConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: 'ordering.events',
    bindings: ['venue.status', 'venue.hours_changed', 'product.updated', 'menu.availability'],
    handler: async (event, tx) => {
      if (event.type === 'product.updated' || event.type === 'menu.availability') {
        await saveDish(tx, event.data.product_id, await deps.readDish(event.data.product_id));
        return;
      }
      await saveRules(tx, deps.venueId, await deps.readRules());
    },
    onError: deps.onError,
  });
}
