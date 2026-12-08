// Pomocné funkce pro zobrazení hodnot.
import { config } from './config.js';

export const STATE_LABELS = Object.freeze({
  IDLE: 'Čeká na cíl',
  SEARCHING: 'Hledá',
  NAVIGATING: 'Naviguje',
  PARKED: 'Zaparkováno',
  CANCELLED: 'Zrušeno',
});

export function stateLabel(state) {
  return STATE_LABELS[state] ?? state;
}

/** Třída barvy podle pravděpodobnosti volného místa: good | mid | bad | unknown. */
export function probabilityClass(item) {
  const p = item?.freeProbability;
  if (p === null || p === undefined || !Number.isFinite(p)) return 'unknown';
  if (p >= config.probabilityGood) return 'good';
  if (p >= config.probabilityMid) return 'mid';
  return 'bad';
}

export function formatDistance(m) {
  if (!Number.isFinite(m)) return '–';
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  return `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

export function formatMinutes(min) {
  if (!Number.isFinite(min)) return '–';
  if (min < 1) return '< 1 min';
  return `${Math.round(min)} min`;
}

export function formatPercent(p) {
  if (!Number.isFinite(p)) return '?';
  return `${Math.round(p * 100)} %`;
}

export function formatAge(sec) {
  if (!Number.isFinite(sec)) return 'neznámé stáří';
  if (sec < 60) return `${Math.round(sec)} s`;
  return `${Math.round(sec / 60)} min`;
}

/** Bezpečné vložení textu do HTML. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Vzdušná vzdálenost dvou bodů v metrech (haversine) – jen pro simulaci jízdy. */
export function haversineM(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
