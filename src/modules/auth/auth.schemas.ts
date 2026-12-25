import { z } from 'zod';
import { PUBLIC_USER_ROLES } from '../../types/auth.js';

export const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().trim().min(1).max(120),
  role: z.enum(PUBLIC_USER_ROLES),
  // Optional role-specific fields
  riderCapacity: z.number().int().min(1).max(20).optional(),
  restaurant: z
    .object({
      name: z.string().trim().min(1).max(160),
      address: z.string().trim().min(1).max(300),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

export const ownerParamSchema = z.object({
  ownerId: z.string().uuid(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
