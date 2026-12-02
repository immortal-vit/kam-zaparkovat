// Konfigurace frontendu.
// Hodnoty jde přepsat parametry v URL, např.:
//   /?token=muj-token                      jiný token pro /ws
//   /?ws=ws://192.168.1.20:3000/ws         server B na jiném stroji
//   /?demo=1                               panel pro prezentaci (ovládání mocku ParkData)
//   /?demo=1&mock=http://192.168.1.20:4000 mock ParkData na jiném stroji

const params = new URLSearchParams(location.search);

function defaultWsUrl() {
  // Frontend servíruje stejný server jako WebSocket (B1) → stejný origin, žádné CORS.
  if (location.host) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws`;
  }
  // Otevřeno jako soubor (file://) → lokální vývojový server.
  return 'ws://localhost:3000/ws';
}

export const config = Object.freeze({
  wsUrl: params.get('ws') || defaultWsUrl(),
  token: params.get('token') || 'dev-token',

  // Panel pro prezentaci: tlačítka, která volají ovládání mocku ParkData (/mock/...).
  demo: params.has('demo'),
  mockUrl: (params.get('mock') || `${location.protocol}//${location.hostname || 'localhost'}:4000`).replace(/\/$/, ''),

  // Výchozí pohled mapy – centrum Prahy.
  mapCenter: [50.0835, 14.4241],
  mapZoom: 14,

  // Heartbeat a znovupřipojení (viz docs/websocket.md). Server zavře spojení po 30 s ticha.
  heartbeatIntervalSec: 15,
  pongTimeoutMs: 10_000,
  reconnectDelaysSec: [1, 2, 4, 8, 16, 30],
  reconnectJitterMs: 500,

  // position_update posíláme nejvýš 1× za sekundu (server stejně přepočítává max. 1× za 3 s).
  positionThrottleMs: 1000,

  // Okruh hledání kolem cíle – jen pro kružnici v mapě, skutečný okruh určuje server (SEARCH_RADIUS_M).
  searchRadiusM: 1500,

  // Simulace jízdy pro prezentaci: rychlost v km/h a krok v ms.
  driveSimSpeedKmh: 180, // zrychleně, ať demo netrvá 10 minut
  driveSimStepMs: 1000,

  // Prahy pro barvy (pravděpodobnost volného místa).
  probabilityGood: 0.7,
  probabilityMid: 0.3,

  // Hledání adres (Nominatim): upřednostnit okolí Prahy (lon1,lat1,lon2,lat2).
  searchViewbox: '14.22,50.18,14.71,49.94',
  searchMinChars: 3,
  searchDebounceMs: 450,

  // Pod touto šířkou se panel mění na vysouvací panel ze spodu (mobil).
  mobileBreakpointPx: 760,
});
