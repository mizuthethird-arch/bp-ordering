import type { EventEnvelope } from '@barpraza/contracts';
import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { OrderSaga } from '../application/order-saga.js';

export interface SagaRepliesDeps {
  broker: Broker;
  pool: DbPool;
  saga: Pick<OrderSaga, 'onStockReply'>;
  onError: (error: unknown) => void;
}

/** Feeds the replies of other services to the order saga; the inbox drops a reply delivered twice. */
export function consumeSagaReplies(deps: SagaRepliesDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: 'ordering.saga',
    bindings: ['stock.reserved'],
    handler: (event, tx) => deps.saga.onStockReply(tx, (event as EventEnvelope<'stock.reserved'>).data),
    onError: deps.onError,
  });
}
