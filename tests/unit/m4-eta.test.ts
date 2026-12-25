import { describe, expect, it } from 'vitest';
import { calculateOrderEta, haversineDistanceKm } from '../../src/modules/tracking/eta.service.js';

describe('ETA calculation service (Haversine)', () => {
  const restaurant = { lat: 12.9716, lng: 77.5946 };
  const customer = { lat: 12.9352, lng: 77.6245 };
  const riderNear = { lat: 12.9806, lng: 77.5946 };

  it('computes accurate Haversine distance in km', () => {
    const dist = haversineDistanceKm(restaurant, customer);
    expect(dist).toBeGreaterThan(4.5);
    expect(dist).toBeLessThan(6.0);
  });

  it('uses rider->restaurant->customer before pickup', () => {
    const res = calculateOrderEta({
      orderStatus: 'READY',
      riderLocation: riderNear,
      riderOnline: true,
      restaurantLocation: restaurant,
      deliveryLocation: customer,
      averageSpeedKmh: 25,
    });
    expect(res.basis).toBe('rider_to_restaurant_to_customer');
    expect(res.is_estimate).toBe(true);
    expect(res.distance_remaining_km).toBeGreaterThan(5.5);
    expect(res.eta_seconds).toBeGreaterThan(600);
  });

  it('uses rider->customer after pickup', () => {
    const res = calculateOrderEta({
      orderStatus: 'PICKED_UP',
      riderLocation: restaurant,
      riderOnline: true,
      restaurantLocation: restaurant,
      deliveryLocation: customer,
      averageSpeedKmh: 30,
    });
    expect(res.basis).toBe('rider_to_customer');
    expect(res.eta_seconds).toBeGreaterThan(0);
    expect(res.eta_minutes).toBeGreaterThan(0);
  });

  it('returns 0 ETA when DELIVERED and null when CANCELLED, missing location, or offline', () => {
    expect(
      calculateOrderEta({
        orderStatus: 'DELIVERED',
        riderLocation: null,
        riderOnline: false,
        restaurantLocation: restaurant,
        deliveryLocation: customer,
        averageSpeedKmh: 25,
      }),
    ).toMatchObject({ eta_seconds: 0, eta_minutes: 0, distance_remaining_km: 0, basis: 'delivered' });

    expect(
      calculateOrderEta({
        orderStatus: 'CANCELLED',
        riderLocation: riderNear,
        riderOnline: true,
        restaurantLocation: restaurant,
        deliveryLocation: customer,
        averageSpeedKmh: 25,
      }),
    ).toMatchObject({ eta_seconds: null, eta_minutes: null, basis: 'cancelled' });

    expect(
      calculateOrderEta({
        orderStatus: 'READY',
        riderLocation: null,
        riderOnline: false,
        restaurantLocation: restaurant,
        deliveryLocation: customer,
        averageSpeedKmh: 25,
      }),
    ).toMatchObject({ eta_seconds: null, basis: 'missing_rider_location' });

    expect(
      calculateOrderEta({
        orderStatus: 'PICKED_UP',
        riderLocation: riderNear,
        riderOnline: false,
        restaurantLocation: restaurant,
        deliveryLocation: customer,
        averageSpeedKmh: 25,
      }),
    ).toMatchObject({ eta_seconds: null, basis: 'rider_offline' });
  });
});
