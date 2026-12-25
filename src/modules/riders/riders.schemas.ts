import { z } from 'zod';

export const riderIdParamSchema = z.object({
  id: z.string().uuid('Rider id must be a valid UUID'),
});

export const riderOfferParamsSchema = z.object({
  id: z.string().uuid('Rider id must be a valid UUID'),
  offerId: z.string().uuid('Offer id must be a valid UUID'),
});

export const updateLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  timestamp: z.union([z.number().finite().positive(), z.string().datetime()]).optional(),
});

export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;
