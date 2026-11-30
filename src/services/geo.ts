import type { LatLon } from '../domain/types.js';

const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Vzdálenost dvou bodů po povrchu Země (haversine) v metrech. */
export function haversineM(a: LatLon, b: LatLon): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Doba cesty v minutách při konstantní rychlosti (km/h). */
export function travelMinutes(distanceM: number, speedKmh: number): number {
  return distanceM / 1000 / speedKmh * 60;
}
