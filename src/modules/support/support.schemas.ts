import { z } from 'zod';

export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_PREPARING',
  'RIDER_NOT_ASSIGNED',
  'RIDER_OFFLINE',
  'DELIVERY_IN_PROGRESS',
  'NO_DELAY_DETECTED',
  'UNKNOWN',
] as const;

export type DelayReason = (typeof DELAY_REASONS)[number];

export const supportAskSchema = z.object({
  order_id: z.string().uuid('order_id must be a valid UUID'),
  question: z.string().trim().min(1, 'Question is required').max(1000, 'Question is too long'),
});

export type SupportAskInput = z.infer<typeof supportAskSchema>;

export interface SupportAskResponse {
  order_id: string;
  answer: string;
  order_status: string;
  delay_reason: DelayReason;
  eta_seconds: number | null;
  evidence: string[];
  data_timestamp: string;
  mode: 'llm_tool_calling' | 'deterministic_fallback';
  tools_used: string[];
  fallback_reason?: string;
}
