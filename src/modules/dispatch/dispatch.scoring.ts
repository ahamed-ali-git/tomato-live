import { haversineDistanceKm, type LatLng } from '../tracking/eta.service.js';

export interface ActiveOrderRoute {
  pickup: LatLng;
  delivery: LatLng;
}

/**
 * Evaluates whether a candidate new order can be batched onto a rider who
 * already carries an active order without causing excessive pickup or delivery detours.
 */
export function isBatchCompatible(
  existing: ActiveOrderRoute,
  candidate: ActiveOrderRoute,
  maxDetourKm: number,
): { compatible: boolean; pickupGapKm: number; deliveryGapKm: number; extraDistanceKm: number } {
  const pickupGapKm = haversineDistanceKm(existing.pickup, candidate.pickup);
  const deliveryGapKm = haversineDistanceKm(existing.delivery, candidate.delivery);

  const soloExisting = haversineDistanceKm(existing.pickup, existing.delivery);
  const soloCandidate = haversineDistanceKm(candidate.pickup, candidate.delivery);
  // Approximate combined route: pickup1 -> pickup2 -> delivery1 -> delivery2
  const batched =
    pickupGapKm +
    haversineDistanceKm(candidate.pickup, existing.delivery) +
    deliveryGapKm;
  const extraDistanceKm = Math.max(0, batched - Math.max(soloExisting, soloCandidate));

  const compatible = pickupGapKm <= maxDetourKm && deliveryGapKm <= maxDetourKm;
  return {
    compatible,
    pickupGapKm: Number(pickupGapKm.toFixed(3)),
    deliveryGapKm: Number(deliveryGapKm.toFixed(3)),
    extraDistanceKm: Number(extraDistanceKm.toFixed(3)),
  };
}

/**
 * Surge-aware candidate scoring:
 * Under normal demand, orders riders strictly by distanceKm (nearest-first).
 * Under surge (demand/supply >= threshold), applies a small load penalty per
 * active order to spread assignments across idle riders before saturating loaded ones.
 */
export function scoreRiderCandidate(input: {
  distanceKm: number;
  activeLoad: number;
  surgeActive: boolean;
  loadPenaltyKm?: number;
}): number {
  const penalty = input.surgeActive ? (input.loadPenaltyKm ?? 1.5) * input.activeLoad : 0;
  return Number((input.distanceKm + penalty).toFixed(4));
}

export function isSurgeActive(
  readyUnassignedCount: number,
  availableRiderCount: number,
  thresholdRatio: number,
): boolean {
  if (readyUnassignedCount <= 0) return false;
  const ratio = readyUnassignedCount / Math.max(availableRiderCount, 1);
  return ratio >= thresholdRatio;
}
