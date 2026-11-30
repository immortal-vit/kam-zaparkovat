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
  parkdata: {
    url: string;
    apiKey: string;
    timeoutMs: number;
    forecastCacheMs: number;
    pollIntervalMs: number;
  };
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
  return {
    port: num('PORT', 3000),
    host: str('HOST', '0.0.0.0'),
    parkdata: {
      url: str('PARKDATA_URL', 'http://localhost:4000').replace(/\/$/, ''),
      apiKey: str('PARKDATA_API_KEY', 'dev-key-b'),
      timeoutMs: num('PARKDATA_TIMEOUT_MS', 3000),
      forecastCacheMs: num('FORECAST_CACHE_MS', 30_000),
      pollIntervalMs: num('PARKDATA_POLL_MS', 15_000),
    },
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
