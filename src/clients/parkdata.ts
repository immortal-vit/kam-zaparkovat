// Klient na REST API ParkData (projekt A). Jediné místo, které ví, jak A vypadá zvenku.

import type { Forecast, LatLon, Lot } from '../domain/types.js';

export class ParkDataUnavailableError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
  }
}

export interface ParkDataOptions {
  url: string;
  apiKey: string;
  timeoutMs: number;
  forecastCacheMs: number;
  log?: { warn: (obj: unknown, msg?: string) => void; debug: (obj: unknown, msg?: string) => void };
}

export interface ArrivalEvent {
  eventId: string;
  type: 'arrival' | 'departure';
  timestamp: string;
  source: 'kam-zaparkovat';
}

/** Rozhraní, aby šel klient v testech nahradit fakem. */
export interface ParkDataApi {
  getLotsNear(center: LatLon, radiusM: number): Promise<Lot[]>;
  getForecast(lotId: string, at: Date): Promise<Forecast>;
  postEvent(lotId: string, event: ArrivalEvent): Promise<void>;
  health(): Promise<boolean>;
}

/** Zaokrouhlí čas na celou minutu dolů a vrátí ISO 8601 v UTC se Z. */
export function toIsoMinute(d: Date): string {
  const r = new Date(d);
  r.setUTCSeconds(0, 0);
  return r.toISOString().replace('.000Z', 'Z');
}

export class ParkDataClient implements ParkDataApi {
  private forecastCache = new Map<string, { value: Forecast; expires: number }>();
  /** Do kdy nevolat A kvůli 429 Retry-After (ms epoch). */
  private blockedUntil = 0;

  constructor(private readonly opts: ParkDataOptions) {}

  async getLotsNear(center: LatLon, radiusM: number): Promise<Lot[]> {
    const qs = new URLSearchParams({
      near: `${center.lat},${center.lon}`,
      radius: String(Math.round(radiusM)),
      sort: 'distance',
      page: '1',
      pageSize: '50',
    });
    const body = await this.request<unknown>('GET', `/api/v1/lots?${qs}`);
    const items = Array.isArray(body) ? body : (body as { items?: unknown[] })?.items;
    if (!Array.isArray(items)) throw new ParkDataUnavailableError('Neočekávaný formát odpovědi GET /lots');
    return items.map(normalizeLot);
  }

  async getForecast(lotId: string, at: Date): Promise<Forecast> {
    const atIso = toIsoMinute(at);
    const key = `${lotId}|${atIso}`;
    const hit = this.forecastCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/api/v1/lots/${encodeURIComponent(lotId)}/forecast?at=${encodeURIComponent(atIso)}`,
    );
    const value = normalizeForecast(lotId, atIso, raw);
    this.forecastCache.set(key, { value, expires: Date.now() + this.opts.forecastCacheMs });
    if (this.forecastCache.size > 2000) this.pruneCache();
    return value;
  }

  async postEvent(lotId: string, event: ArrivalEvent): Promise<void> {
    await this.request('POST', `/api/v1/lots/${encodeURIComponent(lotId)}/events`, event);
  }

  async health(): Promise<boolean> {
    try {
      const body = await this.request<{ status?: string }>('GET', '/health', undefined, false);
      return body?.status === 'ok';
    } catch {
      return false;
    }
  }

  private pruneCache() {
    const now = Date.now();
    for (const [k, v] of this.forecastCache) if (v.expires <= now) this.forecastCache.delete(k);
  }

  private async request<T>(method: string, path: string, body?: unknown, respectBlock = true): Promise<T> {
    if (respectBlock && Date.now() < this.blockedUntil) {
      throw new ParkDataUnavailableError('ParkData omezuje požadavky (429), čekám na Retry-After');
    }
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(this.opts.url + path, {
        method,
        headers: {
          'X-API-Key': this.opts.apiKey,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      this.opts.log?.warn({ method, path, err: String(err) }, 'ParkData nedostupné');
      throw new ParkDataUnavailableError(`ParkData nedostupné: ${String(err)}`, err);
    }
    this.opts.log?.debug({ method, path, status: res.status, ms: Date.now() - started }, 'ParkData volání');

    if (res.status === 429) {
      const retryAfterS = Number(res.headers.get('retry-after') ?? '5');
      this.blockedUntil = Date.now() + (Number.isFinite(retryAfterS) ? retryAfterS : 5) * 1000;
      throw new ParkDataUnavailableError(`ParkData 429, Retry-After ${retryAfterS} s`);
    }
    if (res.status >= 500) throw new ParkDataUnavailableError(`ParkData vrátilo ${res.status}`);
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      const code = json?.error?.code ?? `HTTP_${res.status}`;
      throw new ParkDataRequestError(res.status, code, json?.error?.message ?? text);
    }
    return json as T;
  }
}

/** Chyba 4xx z A – A běží, ale požadavek je špatně (např. LOT_NOT_FOUND). */
export class ParkDataRequestError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function normalizeLot(raw: any): Lot {
  const capacity = Number(raw.capacity);
  const occupied = Number(raw.occupied ?? raw.occupancy ?? 0);
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    lat: Number(raw.lat),
    lon: Number(raw.lon),
    capacity,
    occupied,
    freeSpots: Number(raw.freeSpots ?? capacity - occupied),
    address: raw.address,
    updatedAt: raw.updatedAt ?? raw.timestamp,
  };
}

function normalizeForecast(lotId: string, at: string, raw: any): Forecast {
  return {
    lotId,
    at: raw.at ?? at,
    predictedFree: Number(raw.predictedFree ?? raw.freeSpots ?? 0),
    probabilityFree: Number(raw.probabilityFree ?? raw.probability ?? 0),
    lowConfidence: Boolean(raw.lowConfidence),
  };
}
