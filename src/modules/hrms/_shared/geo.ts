// Great-circle distance and nearest-geofence helpers for attendance.

// "85 m" below a kilometre (rounded to 10 m when `coarse`), "32.8 km" up to
// 100 km, then whole kilometres with separators ("12,411 km").
export function formatDistance(meters: number, coarse = false): string {
  if (meters < 1000) return `${coarse ? Math.round(meters / 10) * 10 : Math.round(meters)} m`;
  const km = meters / 1000;
  if (km < 100) return `${km.toFixed(1)} km`;
  return `${Math.round(km).toLocaleString('en-IN')} km`;
}

export interface LatLng {
  latitude: number;
  longitude: number;
}

export interface FenceLike extends LatLng {
  id: string;
  name: string;
  radiusM: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const toRad = (deg: number) => (deg * Math.PI) / 180;

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface FenceMatch<T extends FenceLike> {
  fence: T;
  distanceM: number; // to the fence centre
  inside: boolean;
}

// The fence the point is inside (closest centre if several), otherwise the
// fence whose edge is closest. Null when there are no fences.
export function nearestFence<T extends FenceLike>(point: LatLng, fences: T[]): FenceMatch<T> | null {
  let best: FenceMatch<T> | null = null;
  for (const fence of fences) {
    const distanceM = haversineMeters(point, fence);
    const match = { fence, distanceM, inside: distanceM <= fence.radiusM };
    if (!best) {
      best = match;
      continue;
    }
    if (match.inside !== best.inside) {
      if (match.inside) best = match;
      continue;
    }
    const score = (m: FenceMatch<T>) => (m.inside ? m.distanceM : m.distanceM - m.fence.radiusM);
    if (score(match) < score(best)) best = match;
  }
  return best;
}
