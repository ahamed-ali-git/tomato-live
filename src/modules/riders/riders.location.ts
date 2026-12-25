import { getRedis } from '../../db/redis.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDER_LAST_SEEN_KEY = 'rider:last_seen';

// Atomic compare-and-update in Redis so stale out-of-order pings can never
// overwrite a newer coordinate or last-seen timestamp.
const UPDATE_LOCATION_LUA = `
local geoKey = KEYS[1]
local seenKey = KEYS[2]
local riderId = ARGV[1]
local lng = ARGV[2]
local lat = ARGV[3]
local incomingMs = tonumber(ARGV[4])

local prev = redis.call('HGET', seenKey, riderId)
if prev and tonumber(prev) > incomingMs then
  return {0, prev}
end

redis.call('GEOADD', geoKey, lng, lat, riderId)
redis.call('HSET', seenKey, riderId, tostring(incomingMs))
return {1, tostring(incomingMs)}
`;

export interface LocationUpdateResult {
  updated: boolean;
  stale: boolean;
  lastSeenMs: number;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lastSeenMs: number;
}

async function ensureConnected() {
  const redis = getRedis();
  if (redis.status === 'wait') {
    await redis.connect();
  }
  return redis;
}

export function normalizeTimestampMs(input?: number | string): number {
  if (input === undefined) {
    return Date.now();
  }
  if (typeof input === 'string') {
    return Date.parse(input);
  }
  // Treat values < 1e12 as unix seconds, otherwise milliseconds
  return input < 1_000_000_000_000 ? Math.round(input * 1000) : Math.round(input);
}

export async function recordRiderLocationInRedis(
  riderId: string,
  lat: number,
  lng: number,
  timestampMs: number,
): Promise<LocationUpdateResult> {
  const redis = await ensureConnected();
  const result = (await redis.eval(
    UPDATE_LOCATION_LUA,
    2,
    RIDERS_GEO_KEY,
    RIDER_LAST_SEEN_KEY,
    riderId,
    String(lng),
    String(lat),
    String(timestampMs),
  )) as [number, string];

  const updated = Number(result[0]) === 1;
  const lastSeenMs = Number(result[1]);
  return { updated, stale: !updated, lastSeenMs };
}

export async function findNearbyFreshRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  offlineSeconds: number,
  nowMs: number = Date.now(),
): Promise<NearbyRider[]> {
  const redis = await ensureConnected();
  const raw = (await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
  )) as Array<[string, string]>;

  if (!raw || raw.length === 0) {
    return [];
  }

  const riderIds = raw.map(([id]) => id);
  const lastSeenValues = await redis.hmget(RIDER_LAST_SEEN_KEY, ...riderIds);
  const cutoffMs = nowMs - offlineSeconds * 1000;

  const fresh: NearbyRider[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry) continue;
    const [riderId, distStr] = entry;
    const lastSeenRaw = lastSeenValues[i];
    if (!lastSeenRaw) continue;
    const lastSeenMs = Number(lastSeenRaw);
    if (!Number.isFinite(lastSeenMs) || lastSeenMs < cutoffMs) {
      continue;
    }
    fresh.push({
      riderId,
      distanceKm: Number(distStr),
      lastSeenMs,
    });
  }

  return fresh;
}

export async function removeRiderFromGeo(riderId: string): Promise<void> {
  const redis = await ensureConnected();
  await redis.zrem(RIDERS_GEO_KEY, riderId);
  await redis.hdel(RIDER_LAST_SEEN_KEY, riderId);
}
