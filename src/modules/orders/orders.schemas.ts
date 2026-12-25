import { z } from 'zod';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

const moneySchema = z
  .number()
  .finite()
  .positive('Amount must be greater than zero')
  .max(100_000, 'Unit price exceeds limit')
  .refine(
    (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6,
    'Monetary amounts may have at most 2 decimal places',
  );

export const orderItemSchema = z.object({
  name: z.string().trim().min(1, 'Item name is required').max(160),
  quantity: z.number().int('Quantity must be an integer').min(1).max(100),
  unit_price: moneySchema,
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().uuid('restaurant_id must be a valid UUID'),
  items: z.array(orderItemSchema).min(1, 'Order must contain at least one item').max(100),
  total: z
    .number()
    .finite()
    .positive('Order total must be greater than zero')
    .max(1_000_000, 'Order total exceeds limit')
    .refine(
      (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6,
      'Order total may have at most 2 decimal places',
    ),
  delivery_address: z.string().trim().min(1, 'Delivery address is required').max(300),
  delivery_lat: z.number().finite().min(-90).max(90),
  delivery_lng: z.number().finite().min(-180).max(180),
});

export const orderIdParamSchema = z.object({
  id: z.string().uuid('Order id must be a valid UUID'),
});

export const transitionOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().trim().max(300).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type TransitionOrderStatusInput = z.infer<typeof transitionOrderStatusSchema>;

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: string;
  items: Array<{ name: string; quantity: number; unit_price: number }>;
  total: number;
  total_amount_paise: number;
  delivery_address: string;
  delivery_lat: number;
  delivery_lng: number;
  eta_seconds: number | null;
  ready_at: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}
