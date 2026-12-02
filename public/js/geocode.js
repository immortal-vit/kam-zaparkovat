// Hledání adres přes Nominatim (OpenStreetMap).
// Pravidla služby: max. 1 požadavek za sekundu, žádné hromadné dotazy
// (https://operations.osmfoundation.org/policies/nominatim/). Proto debounce + rušení starých dotazů.
import { config } from './config.js';

const BASE = 'https://nominatim.openstreetmap.org';
let lastRequestAt = 0;

async function politeFetch(url, signal) {
  // Nejvýš 1 požadavek za sekundu.
  const wait = lastRequestAt + 1000 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  lastRequestAt = Date.now();

  const res = await fetch(url, { signal, headers: { 'Accept-Language': 'cs' } });
  if (!res.ok) throw new Error(`Nominatim odpověděl ${res.status}`);
  return res.json();
}

/** Z odpovědi Nominatimu udělá krátký název a podtitul. */
function toPlace(r) {
  const a = r.address ?? {};
  const street = a.road ? `${a.road}${a.house_number ? ` ${a.house_number}` : ''}` : null;
  const label = r.name || street || r.display_name.split(',')[0];
  const area = [a.suburb || a.city_district || a.quarter, a.city || a.town || a.village]
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .join(', ');
  return {
    label,
    sub: area || r.display_name.split(',').slice(1, 3).join(',').trim(),
    lat: Number(r.lat),
    lon: Number(r.lon),
  };
}

/**
 * Najde místa podle textu (upřednostní okolí Prahy).
 * @returns {Promise<Array<{label:string, sub:string, lat:number, lon:number}>>}
 */
export async function searchPlaces(query, signal) {
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    addressdetails: '1',
    limit: '5',
    countrycodes: 'cz',
    viewbox: config.searchViewbox,
    'accept-language': 'cs',
  });
  const data = await politeFetch(`${BASE}/search?${params}`, signal);
  // Stejné místo bývá v OSM víckrát (ulice z více úseků) – zobrazit jen jednou.
  const seen = new Set();
  return data.map(toPlace).filter((p) => {
    const key = `${p.label.toLowerCase()}|${p.sub.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Krátký popis místa podle souřadnic, nebo null. */
export async function reverseLabel(lat, lon, signal) {
  const params = new URLSearchParams({
    lat: String(lat),
    lon: String(lon),
    format: 'jsonv2',
    zoom: '18',
    addressdetails: '1',
    'accept-language': 'cs',
  });
  try {
    const data = await politeFetch(`${BASE}/reverse?${params}`, signal);
    if (!data || data.error) return null;
    const p = toPlace(data);
    return p.sub ? `${p.label}, ${p.sub.split(',')[0]}` : p.label;
  } catch {
    return null;
  }
}
