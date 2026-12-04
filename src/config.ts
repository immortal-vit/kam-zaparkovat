// Veškerá konfigurace z proměnných prostředí (viz .env.example).

function num(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Proměnná ${name} musí být číslo, je "${raw}"`);
  return n;
}

function str(name: string, def: string): string {
  return process.env[name] ?? def;
}

export interface Config {
  port: number;
  host: string;
  /** Adresa, na které je B vidět z ParkData (pro registraci webhooku). */
  publicUrl: string;
  parkdata: {
    url: string;
    apiKey: string;
    timeoutMs: number;
    forecastCacheMs: number;
    /** Max. požadavků na /api/v1 za minutu (A má limit 60/min na klíč). */
    maxRequestsPerMin: number;
  };
  sync: {
    webhookSecret: string;
    /** Po kolika ms bez webhooku přepnout na polling GET /lots. */
    webhookFallbackMs: number;
    /** Interval pollingu v náhradním režimu. */
    pollIntervalMs: number;
    /** Jak často zkoušet registraci webhooku, dokud A nenaběhne. */
    registerRetryMs: number;
    /** Jak často znovu registrovat v náhradním režimu (obnoví inactive odběratele). */
    reRegisterMs: number;
    healthIntervalMs: number;
    tickMs: number;
  };
  outbox: {
    /** Soubor pro neodeslané události (prázdné = jen v paměti). */
    file: string;
    maxBackoffMs: number;
    tickMs: number;
  };
  /** Pravidelný přepočet doporučení všech relací. */
  recomputeIntervalMs: number;
  ws: {
    tokens: string[];
    authTimeoutMs: number;
    heartbeatTimeoutMs: number;
    heartbeatCheckMs: number;
  };
  search: {
    radiusM: number;
    maxResults: number;
  };
  scoring: {
    weightFree: number;
    weightWalk: number;
    weightDrive: number;
    maxWalkMin: number;
    maxDriveMin: number;
    carSpeedKmh: number;
    walkSpeedKmh: number;
    hysteresis: number;
    fullProbability: number;
  };
}

export function loadConfig(): Config {
  const port = num('PORT', 3000);
  return {
    port,
    host: str('HOST', '0.0.0.0'),
    publicUrl: str('PUBLIC_URL', `http://localhost:${port}`).replace(/\/$/, ''),
    parkdata: {
      url: str('PARKDATA_URL', 'http://localhost:4000').replace(/\/$/, ''),
      apiKey: str('PARKDATA_API_KEY', 'dev-key-b'),
      timeoutMs: num('PARKDATA_TIMEOUT_MS', 3000),
      forecastCacheMs: num('FORECAST_CACHE_MS', 30_000),
      maxRequestsPerMin: num('PARKDATA_MAX_RPM', 50),
    },
    sync: {
      webhookSecret: str('WEBHOOK_SECRET', 'dev-secret'),
      webhookFallbackMs: num('WEBHOOK_FALLBACK_MS', 60_000),
      pollIntervalMs: num('PARKDATA_POLL_MS', 15_000),
      registerRetryMs: num('WEBHOOK_REGISTER_RETRY_MS', 5_000),
      reRegisterMs: num('WEBHOOK_REREGISTER_MS', 60_000),
      healthIntervalMs: num('PARKDATA_HEALTH_MS', 10_000),
      tickMs: num('SYNC_TICK_MS', 1_000),
    },
    outbox: {
      file: str('OUTBOX_FILE', 'data/outbox.json'),
      maxBackoffMs: num('OUTBOX_MAX_BACKOFF_MS', 60_000),
      tickMs: num('OUTBOX_TICK_MS', 1_000),
    },
    recomputeIntervalMs: num('RECOMPUTE_MS', 15_000),
    ws: {
      tokens: str('WS_TOKENS', 'dev-token').split(',').map((t) => t.trim()).filter(Boolean),
      authTimeoutMs: num('WS_AUTH_TIMEOUT_MS', 5_000),
      heartbeatTimeoutMs: num('WS_HEARTBEAT_TIMEOUT_MS', 30_000),
      heartbeatCheckMs: num('WS_HEARTBEAT_CHECK_MS', 5_000),
    },
    search: {
      radiusM: num('SEARCH_RADIUS_M', 1500),
      maxResults: num('SEARCH_MAX_RESULTS', 5),
    },
    scoring: {
      weightFree: num('WEIGHT_FREE', 0.6),
      weightWalk: num('WEIGHT_WALK', 0.25),
      weightDrive: num('WEIGHT_DRIVE', 0.15),
      maxWalkMin: num('MAX_WALK_MIN', 20),
      maxDriveMin: num('MAX_DRIVE_MIN', 30),
      carSpeedKmh: num('CAR_SPEED_KMH', 25),
      walkSpeedKmh: num('WALK_SPEED_KMH', 4.5),
      hysteresis: num('HYSTERESIS', 0.15),
      fullProbability: num('FULL_PROBABILITY', 0.1),
    },
  };
}
