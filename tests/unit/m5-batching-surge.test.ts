import { describe, expect, it } from 'vitest';
import {
  isBatchCompatible,
  isSurgeActive,
  scoreRiderCandidate,
} from '../../src/modules/dispatch/dispatch.scoring.js';

describe('Milestone 5 bonus scoring: route batching & surge-aware dispatch', () => {
  it('marks nearby pickup and delivery orders as batch-compatible', () => {
    const res = isBatchCompatible(
      { pickup: { lat: 12.9716, lng: 77.5946 }, delivery: { lat: 12.9616, lng: 77.6046 } },
      { pickup: { lat: 12.9736, lng: 77.5956 }, delivery: { lat: 12.9636, lng: 77.6066 } },
      2.0,
    );
    expect(res.compatible).toBe(true);
    expect(res.pickupGapKm).toBeLessThan(2.0);
    expect(res.deliveryGapKm).toBeLessThan(2.0);
  });

  it('rejects incompatible orders with large delivery detour', () => {
    const res = isBatchCompatible(
      { pickup: { lat: 12.9716, lng: 77.5946 }, delivery: { lat: 12.92, lng: 77.59 } },
      { pickup: { lat: 12.972, lng: 77.595 }, delivery: { lat: 13.05, lng: 77.68 } },
      2.0,
    );
    expect(res.compatible).toBe(false);
    expect(res.deliveryGapKm).toBeGreaterThan(10);
  });

  it('activates surge scoring when demand/supply meets threshold and penalizes loaded riders', () => {
    expect(isSurgeActive(10, 5, 1.5)).toBe(true);
    expect(isSurgeActive(3, 5, 1.5)).toBe(false);
    expect(isSurgeActive(0, 0, 1.5)).toBe(false);

    const loadedNormal = scoreRiderCandidate({ distanceKm: 0.5, activeLoad: 1, surgeActive: false });
    const idleNormal = scoreRiderCandidate({ distanceKm: 0.9, activeLoad: 0, surgeActive: false });
    expect(loadedNormal).toBeLessThan(idleNormal); // nearest-rider wins when surge is off

    const loadedSurge = scoreRiderCandidate({ distanceKm: 0.5, activeLoad: 1, surgeActive: true });
    const idleSurge = scoreRiderCandidate({ distanceKm: 0.9, activeLoad: 0, surgeActive: true });
    expect(idleSurge).toBeLessThan(loadedSurge); // idle rider preferred under surge
  });
});
