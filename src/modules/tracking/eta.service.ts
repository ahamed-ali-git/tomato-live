export interface LatLng {
  lat: number;
  lng: number;
}

export interface EtaCalculationInput {
  orderStatus: string;
  riderLocation: LatLng | null;
  riderOnline: boolean;
  restaurantLocation: LatLng;
  deliveryLocation: LatLng;
  averageSpeedKmh: number;
}

export interface EtaCalculationResult {
  eta_seconds: number | null;
  eta_minutes: number | null;
  distance_remaining_km: number | null;
  is_estimate: true;
  assumption_speed_kmh: number;
  basis:
    | 'delivered'
    | 'cancelled'
    | 'rider_to_restaurant_to_customer'
    | 'rider_to_customer'
    | 'missing_rider_location'
    | 'rider_offline';
}

const EARTH_RADIUS_KM = 6371;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function haversineDistanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return EARTH_RADIUS_KM * c;
}

export function calculateOrderEta(input: EtaCalculationInput): EtaCalculationResult {
  const status = input.orderStatus.toUpperCase();
  const speed = input.averageSpeedKmh > 0 ? input.averageSpeedKmh : 25;

  if (status === 'DELIVERED') {
    return {
      eta_seconds: 0,
      eta_minutes: 0,
      distance_remaining_km: 0,
      is_estimate: true,
      assumption_speed_kmh: speed,
      basis: 'delivered',
    };
  }

  if (status === 'CANCELLED') {
    return {
      eta_seconds: null,
      eta_minutes: null,
      distance_remaining_km: null,
      is_estimate: true,
      assumption_speed_kmh: speed,
      basis: 'cancelled',
    };
  }

  if (!input.riderLocation) {
    return {
      eta_seconds: null,
      eta_minutes: null,
      distance_remaining_km: null,
      is_estimate: true,
      assumption_speed_kmh: speed,
      basis: 'missing_rider_location',
    };
  }

  if (!input.riderOnline) {
    return {
      eta_seconds: null,
      eta_minutes: null,
      distance_remaining_km: null,
      is_estimate: true,
      assumption_speed_kmh: speed,
      basis: 'rider_offline',
    };
  }

  let distanceKm: number;
  let basis: EtaCalculationResult['basis'];

  if (status === 'PICKED_UP') {
    distanceKm = haversineDistanceKm(input.riderLocation, input.deliveryLocation);
    basis = 'rider_to_customer';
  } else {
    const leg1 = haversineDistanceKm(input.riderLocation, input.restaurantLocation);
    const leg2 = haversineDistanceKm(input.restaurantLocation, input.deliveryLocation);
    distanceKm = leg1 + leg2;
    basis = 'rider_to_restaurant_to_customer';
  }

  const etaSeconds = Math.max(0, Math.round((distanceKm / speed) * 3600));
  const etaMinutes = Number((etaSeconds / 60).toFixed(1));

  return {
    eta_seconds: etaSeconds,
    eta_minutes: etaMinutes,
    distance_remaining_km: Number(distanceKm.toFixed(3)),
    is_estimate: true,
    assumption_speed_kmh: speed,
    basis,
  };
}
