import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { VenueRules } from '../domain/slots.js';
import { saveRules } from '../infrastructure/venue-rules.repository.js';

export interface VenueConsumerDeps {
  broker: Broker;
  pool: DbPool;
  venueId: string;
  readRules: () => Promise<VenueRules>;
  onError: (error: unknown) => void;
}

/** Refreshes ordering's copy of the venue rules whenever bp-venue announces a change. */
export function consumeVenueEvents(deps: VenueConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: 'ordering.events',
    bindings: ['venue.status', 'venue.hours_changed'],
    handler: async (_event, tx) => saveRules(tx, deps.venueId, await deps.readRules()),
    onError: deps.onError,
  });
}
