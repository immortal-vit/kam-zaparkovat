// Klient na REST API ParkData (projekt A). Jediné místo, které ví, jak A vypadá zvenku.
// Formát odpovědí odpovídá openapi.yaml v repu parkdata (větev a2-api).

import { EventEmitter } from 'node:events';
import type { Forecast, LatLon, Lot } from '../domain/types.js';

/** A neodpovídá (síť, timeout, 5xx) – přepínáme do náhradního režimu. */
export class ParkDataUnavailableError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
  }
}

/** A běží, ale teď nás nepustí (429 Retry-After nebo vlastní limit požadavků). Není to výpadek. */
export class ParkDataBusyError extends Error {}

/** Chyba 4xx z A – A běží, ale požadavek je špatně (např. LOT_NOT_FOUND, CAPACITY_EXCEEDED). */
export class ParkDataRequestError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

type Logger = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void; debug: (o: unknown, m?: string) => void };

export interface ParkDataOptions {
  url: string;
  apiKey: string;
  timeoutMs: number;
  forecastCacheMs: number;
  maxRequestsPerMin: number;
  log?: Logger;
}

export interface ParkDataEvent {
  eventId: string;
  type: 'arrival' | 'departure';
  timestamp: string;
  source: 'kam-zaparkovat';
}

export interface WebhookSubscription {
  id: string;
  url: string;
  status: string;
}

/** Rozhraní, aby šel klient v testech nahradit fakem. */
export interface ParkDataApi extends EventEmitter<{ availability: [available: boolean] }> {
  /** Odpověděl A na poslední požadavek? (false = výpadek) */
  readonly available: boolean;
  getLots(near?: { center: LatLon; radiusM: number }): Promise<Lot[]>;
  getForecast(lotId: string, at: Date): Promise<Forecast>;
  postEvent(lotId: string, event: ParkDataEvent): Promise<void>;
  registerWebhook(url: string): Promise<WebhookSubscription>;
  health(): Promise<boolean>;
  /** Zahodí uložené předpovědi parkoviště (změnila se obsazenost, ze které A počítá). */
  invalidateForecasts(lotId: string): void;
}

/** Zaokrouhlí čas na celou minutu dolů a vrátí ISO 8601 v UTC se Z. */
export function toIsoMinute(d: Date): string {
  const r = new Date(d);
  r.setUTCSeconds(0, 0);
  return r.toISOString().replace('.000Z', 'Z');
}

export class ParkDataClient extends EventEmitter<{ availability: [available: boolean] }> implements ParkDataApi {
  private forecastCache = new Map<string, { value: Forecast; expires: number }>();
  /** Do kdy nevolat A kvůli 429 Retry-After (ms epoch). */
  private blockedUntil = 0;
  /** Časy požadavků za poslední minutu (vlastní limit, ať nenarazíme na 429). */
  private recent: number[] = [];
  private _available = true;

  constructor(private readonly opts: ParkDataOptions) {
    super();
  }

  get available(): boolean {
    return this._available;
  }

  async getLots(near?: { center: LatLon; radiusM: number }): Promise<Lot[]> {
    const qs = new URLSearchParams({ page: '1', pageSize: '100' });
    if (near) {
      qs.set('near', `${near.center.lat},${near.center.lon}`);
      qs.set('radius', String(Math.min(20_000, Math.max(1, Math.round(near.radiusM)))));
      qs.set('sort', 'distance');
    }
    const body = await this.request<{ items?: unknown[] }>('GET', `/api/v1/lots?${qs}`);
    if (!Array.isArray(body?.items)) throw new ParkDataUnavailableError('Neočekávaný formát odpovědi GET /lots');
    return body.items.map(normalizeLot);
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

  invalidateForecasts(lotId: string): void {
    for (const k of this.forecastCache.keys()) if (k.startsWith(`${lotId}|`)) this.forecastCache.delete(k);
  }

  async postEvent(lotId: string, event: ParkDataEvent): Promise<void> {
    await this.request('POST', `/api/v1/lots/${encodeURIComponent(lotId)}/events`, event);
  }

  async registerWebhook(url: string): Promise<WebhookSubscription> {
    return this.request<WebhookSubscription>('POST', '/api/v1/webhooks', { url });
  }

  /** GET /health – A ho nepočítá do limitu, takže ho můžeme volat často. */
  async health(): Promise<boolean> {
    try {
      const body = await this.request<{ status?: string }>('GET', '/health', undefined, false);
      return body?.status === 'ok';
    } catch {
      return false;
    }
  }

  private setAvailable(v: boolean) {
    if (v === this._available) return;
    this._available = v;
    this.opts.log?.[v ? 'info' : 'warn']({ available: v }, v ? 'ParkData je zase dostupné' : 'ParkData je nedostupné');
    this.emit('availability', v);
  }

  private pruneCache() {
    const now = Date.now();
    for (const [k, v] of this.forecastCache) if (v.expires <= now) this.forecastCache.delete(k);
  }

  /** Vlastní limit požadavků na /api/v1, ať nepřekročíme limit A. */
  private takeBudget(): void {
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    if (this.recent.length >= this.opts.maxRequestsPerMin) {
      throw new ParkDataBusyError('Vlastní limit požadavků na ParkData vyčerpán, zkusím později');
    }
    this.recent.push(now);
  }

  private async request<T>(method: string, path: string, body?: unknown, limited = true): Promise<T> {
    if (limited) {
      if (Date.now() < this.blockedUntil) throw new ParkDataBusyError('ParkData omezuje požadavky (429), čekám na Retry-After');
      this.takeBudget();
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
      this.opts.log?.debug({ method, path, err: String(err) }, 'ParkData neodpovídá');
      this.setAvailable(false);
      throw new ParkDataUnavailableError(`ParkData nedostupné: ${String(err)}`, err);
    }
    this.opts.log?.debug({ method, path, status: res.status, ms: Date.now() - started }, 'ParkData volání');

    if (res.status >= 500) {
      this.setAvailable(false);
      throw new ParkDataUnavailableError(`ParkData vrátilo ${res.status}`);
    }
    this.setAvailable(true);

    if (res.status === 429) {
      const retryAfterS = Number(res.headers.get('retry-after') ?? '5');
      this.blockedUntil = Date.now() + (Number.isFinite(retryAfterS) ? retryAfterS : 5) * 1000;
      this.opts.log?.warn({ path, retryAfterS }, 'ParkData 429, čekám');
      throw new ParkDataBusyError(`ParkData 429, Retry-After ${retryAfterS} s`);
    }
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const code = json?.error?.code ?? `HTTP_${res.status}`;
      throw new ParkDataRequestError(res.status, code, json?.error?.message ?? text);
    }
    return json as T;
  }
}

function normalizeLot(raw: any): Lot {
  const capacity = Number(raw.capacity);
  const occupied = Number(raw.occupied ?? 0);
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    lat: Number(raw.lat),
    lon: Number(raw.lon),
    capacity,
    occupied,
    freeSpots: Number(raw.freeSpots ?? capacity - occupied),
    address: raw.address ?? undefined,
  };
}

function normalizeForecast(lotId: string, at: string, raw: any): Forecast {
  return {
    lotId,
    at: raw.at ?? at,
    predictedFree: Number(raw.predictedFree ?? 0),
    // A posílá freeProbability (openapi.yaml)
    probabilityFree: Number(raw.freeProbability ?? raw.probabilityFree ?? 0),
    lowConfidence: Boolean(raw.lowConfidence),
  };
}
