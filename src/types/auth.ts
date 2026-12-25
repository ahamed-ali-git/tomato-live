export const USER_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const PUBLIC_USER_ROLES = ['customer', 'restaurant', 'rider'] as const;
export type PublicUserRole = (typeof PUBLIC_USER_ROLES)[number];

export interface AuthActor {
  id: string;
  role: UserRole;
  email: string;
  riderId?: string;
  restaurantId?: string;
}

export interface JwtClaims {
  sub: string;
  role: UserRole;
  email: string;
  riderId?: string;
  restaurantId?: string;
  iat?: number;
  exp?: number;
}
