import type { EventEnvelope } from '@barpraza/contracts';
import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { OrderPaymentsService, PaymentEvent } from '../application/order-payments.service.js';
import type { OrderSaga } from '../application/order-saga.js';

export interface PaymentsConsumerDeps {
  broker: Broker;
  pool: DbPool;
  payments: OrderPaymentsService;
  saga: Pick<OrderSaga, 'onPaymentReply'>;
  onError: (error: unknown) => void;
  /** Queue name; the default is the one ordering runs with. */
  queue?: string;
  retryDelaysMs?: number[];
}

/**
 * Feeds the payment, refund and comp events of bp-payments to the orders, and the online payment results to the
 * order saga; the inbox drops a message delivered twice.
 */
export function consumePayments(deps: PaymentsConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: deps.queue ?? 'ordering.payments',
    bindings: ['payment.succeeded', 'payment.refunded', 'payment.comped', 'payment.failed'],
    handler: async (event, tx) => {
      if (event.type === 'payment.failed') {
        const { data } = event as EventEnvelope<'payment.failed'>;
        await deps.saga.onPaymentReply(tx, {
          order_id: data.order_id,
          ok: false,
          payment_id: data.payment_id,
          amount_cents: 0,
        });
        return;
      }
      await deps.payments.apply(tx, event as PaymentEvent);
      if (event.type === 'payment.succeeded') {
        const { data } = event as EventEnvelope<'payment.succeeded'>;
        await deps.saga.onPaymentReply(tx, {
          order_id: data.order_id,
          ok: true,
          payment_id: data.payment_id,
          amount_cents: data.amount_cents,
        });
      }
    },
    onError: deps.onError,
    ...(deps.retryDelaysMs === undefined ? {} : { retryDelaysMs: deps.retryDelaysMs }),
  });
}
