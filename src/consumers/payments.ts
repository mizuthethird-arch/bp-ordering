import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { OrderPaymentsService, PaymentEvent } from '../application/order-payments.service.js';

export interface PaymentsConsumerDeps {
  broker: Broker;
  pool: DbPool;
  payments: OrderPaymentsService;
  onError: (error: unknown) => void;
  /** Queue name; the default is the one ordering runs with. */
  queue?: string;
  retryDelaysMs?: number[];
}

/** Feeds the payment, refund and comp events of bp-payments to the orders; the inbox drops a message delivered twice. */
export function consumePayments(deps: PaymentsConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: deps.queue ?? 'ordering.payments',
    bindings: ['payment.succeeded', 'payment.refunded', 'payment.comped'],
    handler: (event, tx) => deps.payments.apply(tx, event as PaymentEvent),
    onError: deps.onError,
    ...(deps.retryDelaysMs === undefined ? {} : { retryDelaysMs: deps.retryDelaysMs }),
  });
}
