import { getPool } from '../../db/pool.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors.js';
import { fromPaise, toPaise } from '../orders/orders.service.js';
import type { PaymentWebhookInput, PaymentWebhookResult } from './payments.schemas.js';

export class PaymentsService {
  async processWebhook(
    event: PaymentWebhookInput,
    rawPayload: Record<string, unknown>,
  ): Promise<PaymentWebhookResult> {
    if (event.type !== 'payment.succeeded') {
      return {
        received: true,
        ignored: true,
        id: event.id,
        order_id: event.data.order_id,
        payment_status: 'ignored',
        amount: event.data.amount,
      };
    }

    const eventAmountPaise = toPaise(event.data.amount);
    const client = await getPool().connect();

    try {
      await client.query('BEGIN');

      const existingEvent = await client.query<{ id: string }>(
        'SELECT id FROM payments WHERE event_id = $1 LIMIT 1',
        [event.id],
      );
      if (existingEvent.rowCount && existingEvent.rowCount > 0) {
        throw new ConflictError('Duplicate payment webhook event');
      }

      const orderRes = await client.query<{
        id: string;
        status: string;
        payment_status: string;
        total_amount_paise: number;
      }>(
        `SELECT id, status, payment_status, total_amount_paise
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [event.data.order_id],
      );

      const order = orderRes.rows[0];
      if (!order) {
        throw new NotFoundError('Order not found for payment webhook');
      }
      const expectedPaise = Number(order.total_amount_paise);

      if (order.payment_status === 'captured') {
        throw new ConflictError('Order payment has already been processed');
      }

      if (eventAmountPaise !== expectedPaise) {
        throw new BadRequestError(
          `Payment amount (${fromPaise(eventAmountPaise)}) does not match order total (${fromPaise(expectedPaise)})`,
        );
      }

      await client.query(
        `INSERT INTO payments (
           order_id, event_id, amount_paise, currency, status, signature_verified, payload
         )
         VALUES ($1, $2, $3, 'INR', 'captured', TRUE, $4::jsonb)`,
        [order.id, event.id, expectedPaise, JSON.stringify(rawPayload)],
      );

      await client.query(
        `UPDATE orders
         SET payment_status = 'captured',
             updated_at = NOW()
         WHERE id = $1`,
        [order.id],
      );

      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, NULL, 'payment_webhook', $2, $2, $3::jsonb)`,
        [
          order.id,
          order.status,
          JSON.stringify({
            event_id: event.id,
            event_type: event.type,
            payment_status: 'captured',
            amount_paise: expectedPaise,
          }),
        ],
      );

      await client.query('COMMIT');

      return {
        received: true,
        id: event.id,
        order_id: order.id,
        payment_status: 'captured',
        amount: fromPaise(expectedPaise),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      const pgCode =
        typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (pgCode === '23505') {
        throw new ConflictError('Duplicate payment webhook event');
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
