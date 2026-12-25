import { z } from 'zod';

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1, 'Event id is required').max(200),
  type: z.string().trim().min(1, 'Event type is required').max(100),
  data: z.object({
    order_id: z.string().uuid('data.order_id must be a valid UUID'),
    amount: z
      .number()
      .finite()
      .nonnegative('Payment amount cannot be negative')
      .max(1_000_000, 'Payment amount exceeds limit')
      .refine(
        (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6,
        'Payment amount may have at most 2 decimal places',
      ),
  }),
});

export type PaymentWebhookInput = z.infer<typeof paymentWebhookSchema>;

export interface PaymentWebhookResult {
  received: boolean;
  id: string;
  order_id: string;
  payment_status: string;
  amount: number;
  ignored?: boolean;
}
