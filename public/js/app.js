// Hlavní logika frontendu: drží stav, reaguje na zprávy serveru a na uživatele.
// Formát zpráv: docs/websocket.md
import { config } from './config.js';
import { ParkingSocket } from './ws-client.js';
import { ParkingMap } from './map.js';
import { PlaceInput } from './place-input.js';
import { reverseLabel } from './geocode.js';
import { haversineM, stateLabel } from './format.js';
import { initDemoPanel } from './demo.js';
import * as ui from './ui.js';

const state = {
  // Stav relace podle serveru: SEARCHING | NAVIGATING | PARKED | CANCELLED.
  // IDLE je jen na straně klienta = relace ještě nezačala (žádný subscribe).
  session: 'IDLE',
  position: null,           // { lat, lon } řidiče
  destination: null,        // { lat, lon } cíle
  items: [],                // poslední recommendations.items (převedené přes normalizeItem)
  recommendedId: null,
  chosenId: null,
  parkedName: null,
  stale: false,
  dataAgeSec: null,
  staleSince: null,         // od kdy jsou data stará (pro odpočet v banneru)
  pickMode: 'position',     // co nastaví klik do mapy: position | destination | null
  sort: 'score',            // score | walk | free
  hasRecommendations: false,
  needFit: false,           // po novém hledání přiblížit mapu na výsledky
  pendingLotFull: null,     // { name } – po LOT_FULL čekáme na recommendations s náhradou
  restartAfterCancel: false, // změna cíle během NAVIGATING = cancel + subscribe
};

// ================================================================== spojení

const socket = new ParkingSocket({
  url: config.wsUrl,
  token: config.token,
  heartbeatIntervalSec: config.heartbeatIntervalSec,
  pongTimeoutMs: config.pongTimeoutMs,
  reconnectDelaysSec: config.reconnectDelaysSec,
  reconnectJitterMs: config.reconnectJitterMs,
});

socket.addEventListener('status', (e) => {
  ui.setConnection(e.detail);
  render();
});
socket.addEventListener('ready', () => restoreSession());
socket.addEventListener('message', (e) => handleServerMessage(e.detail));

/**
 * Po (znovu)připojení server o relaci nic neví (relace žije jen po dobu spojení)
 * → obnovíme ji: subscribe s poslední polohou a cílem, a když jsme jeli, i choose.
 */
function restoreSession() {
  const previous = state.session;
  const previousChosen = state.chosenId;
  state.session = 'IDLE';

  if (!state.position || !state.destination) return render();
  // Ukončenou relaci neobnovujeme – uživatel klikne na „Hledat znovu“.
  if (previous === 'PARKED' || previous === 'CANCELLED') {
    state.session = previous;
    return render();
  }

  if (previous !== 'IDLE') ui.toast('info', 'Spojení obnoveno', 'Pokračuji, kde jsme skončili.', { timeoutMs: 3000 });
  subscribe({ fit: false });
  if (previous === 'NAVIGATING' && previousChosen) socket.send({ type: 'choose', lotId: previousChosen });
  render();
}

// ================================================================== zprávy ze serveru

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'recommendations': return onRecommendations(msg);
    case 'lot_update': return onLotUpdate(msg);
    case 'state_changed': return onStateChanged(msg);
    case 'warning': return onWarning(msg);
    case 'error': return onError(msg);
    default:
      console.warn('[app] neznámá zpráva ze serveru', msg);
  }
}

/** Položka ze serveru → tvar, se kterým pracuje UI (při stale nemáme předpověď). */
function normalizeItem(i, stale) {
  return {
    lotId: i.lotId,
    name: i.name,
    lat: i.lat,
    lon: i.lon,
    capacity: i.capacity,
    freeNow: i.freeSpotsNow,
    predictedFree: stale ? null : i.predictedFree,
    freeProbability: stale ? null : i.probabilityFree,
    lowConfidence: !stale && Boolean(i.lowConfidence),
    driveDistanceM: i.driveDistanceM,
    walkDistanceM: i.walkDistanceM,
    driveEtaMin: i.driveMin,
    walkMin: i.walkMin,
    arrivalAt: i.arrivalAt,
    score: Math.round((i.score ?? 0) * 1000) / 10, // 0–1 → 0–100
  };
}

function onRecommendations(msg) {
  const previousItems = state.items;
  const stale = Boolean(msg.stale);
  state.items = (Array.isArray(msg.items) ? msg.items : []).map((i) => normalizeItem(i, stale));
  // items[0] je vždy doporučené parkoviště.
  state.recommendedId = msg.recommendedLotId ?? state.items[0]?.lotId ?? null;
  state.stale = stale;
  state.dataAgeSec = stale ? msg.dataAgeSeconds ?? 0 : null;

  if (stale) {
    state.staleSince = Date.now() - state.dataAgeSec * 1000;
    ui.setBanner('partner', 'warn', ui.staleText(state.dataAgeSec));
  } else {
    state.staleSince = null;
    ui.clearBanner('partner');
  }

  const recommended = findLot(state.recommendedId);
  if (state.pendingLotFull) {
    // Po LOT_FULL server pošle nové doporučení → nabídneme ho jako náhradu.
    const { name, lotId } = state.pendingLotFull;
    state.pendingLotFull = null;
    const alt = recommended && recommended.lotId !== lotId ? recommended : null;
    ui.toast(
      'warn',
      `${name ?? 'Tvoje parkoviště'} se zaplnilo`,
      alt ? `Zkus ${alt.name} – pěšky do cíle ${Math.round(alt.walkMin)} min.` : 'V okolí teď nic volného není. Zkus posunout cíl.',
      alt ? { action: { label: `Jet na ${alt.name}`, onClick: () => choose(alt.lotId) } } : {},
    );
  } else if (msg.changedFrom && state.session === 'SEARCHING' && state.hasRecommendations && recommended) {
    const old = previousItems.find((i) => i.lotId === msg.changedFrom);
    ui.toast('info', 'Doporučení se změnilo', `${old ? `Místo ${old.name} teď` : 'Teď'} vychází líp ${recommended.name}.`);
  }

  state.hasRecommendations = true;
  render();

  if (state.needFit && state.items.length) {
    state.needFit = false;
    if (ui.isMobile() && ui.getSheet() === 'mini') ui.setSheet('peek');
    requestAnimationFrame(() => map.fitAll(ui.sheetCoverPx()));
  }
}

function onLotUpdate(msg) {
  const lot = findLot(msg.lot?.id);
  if (!lot) return;
  lot.freeNow = msg.lot.freeSpots;
  lot.capacity = msg.lot.capacity;
  render();
}

function onStateChanged(msg) {
  const lot = msg.lotId ? findLot(msg.lotId) : null;

  switch (msg.to) {
    case 'NAVIGATING':
      state.chosenId = msg.lotId ?? state.chosenId;
      if (ui.isMobile()) ui.setSheet('peek');
      break;
    case 'SEARCHING':
      state.chosenId = null;
      stopDriveSim();
      if (msg.reason === 'LOT_FULL') state.pendingLotFull = { lotId: msg.lotId, name: lot?.name };
      break;
    case 'PARKED':
      stopDriveSim();
      state.parkedName = lot?.name ?? findLot(state.chosenId)?.name ?? null;
      state.chosenId = null;
      ui.toast('success', 'Zaparkováno', 'Parkoviště o tobě ví. Šťastnou cestu!');
      break;
    case 'CANCELLED':
      state.chosenId = null;
      stopDriveSim();
      if (state.restartAfterCancel) {
        // Změna cíle během jízdy: server subscribe v NAVIGATING nepovolí, proto cancel → subscribe.
        state.restartAfterCancel = false;
        state.session = 'CANCELLED';
        subscribe();
        return;
      }
      break;
    default:
      break;
  }
  setSession(msg.to);
}

function onWarning(msg) {
  switch (msg.code) {
    case 'PARTNER_UNAVAILABLE':
      ui.setBanner('partner', 'warn', ui.staleText(state.dataAgeSec));
      break;
    case 'PARTNER_RECOVERED':
      ui.clearBanner('partner');
      ui.toast('success', 'ParkData je zase dostupné', 'Předpovědi obsazenosti jsou zpátky.', { timeoutMs: 3500 });
      break;
    default:
      ui.toast('warn', 'Upozornění', msg.message || msg.code);
  }
}

const ERROR_TEXT = {
  UNAUTHORIZED: 'Server odmítl přístup',
  VALIDATION_ERROR: 'Server odmítl zadané údaje',
  NOT_SUBSCRIBED: 'Nejdřív zadej polohu a cíl',
  INVALID_STATE: 'Tohle teď nejde',
  LOT_NOT_FOUND: 'Parkoviště už neexistuje',
  INVALID_JSON: 'Server nerozuměl zprávě',
  UNKNOWN_TYPE: 'Server tuhle akci nezná',
  INTERNAL_ERROR: 'Chyba na serveru, zkus to znovu',
};

function onError(msg) {
  console.warn('[app] chyba ze serveru', msg);
  if (msg.code === 'UNAUTHORIZED') return; // řeší banner (spojení zavřené kódem 4001)
  ui.toast('error', ERROR_TEXT[msg.code] ?? 'Chyba', msg.message ? `${msg.message} (${msg.code})` : msg.code);
}

// ================================================================== akce uživatele

function subscribe({ fit = true } = {}) {
  if (!state.position || !state.destination) return;
  state.hasRecommendations = false;
  state.needFit = fit;
  socket.send({ type: 'subscribe', position: state.position, destination: state.destination });
}

function choose(lotId) {
  socket.send({ type: 'choose', lotId });
}

function parked() {
  socket.send({ type: 'parked' });
}

function cancel() {
  socket.send({ type: 'cancel' });
}

/**
 * Nastaví polohu řidiče.
 * @param {{lat:number, lon:number}} pos
 * @param {{source?: 'map'|'search'|'gps'|'drag'|'sim', label?: string}} opts
 */
function setPosition(pos, { source = 'map', label } = {}) {
  if (source !== 'gps' && source !== 'sim') stopGps();
  if (source !== 'sim') stopDriveSim();
  state.position = { lat: round6(pos.lat), lon: round6(pos.lon) };
  map.setPosition(state.position);
  updateLabel('position', source, label);

  if (state.session === 'SEARCHING' || state.session === 'NAVIGATING') {
    sendPositionThrottled();
  } else if (state.session === 'IDLE' && state.destination) {
    subscribe();
  }
  render();
}

function setDestination(dest, { source = 'map', label } = {}) {
  state.destination = { lat: round6(dest.lat), lon: round6(dest.lon) };
  map.setDestination(state.destination, config.searchRadiusM);
  updateLabel('destination', source, label);

  if (!state.position) return render();
  if (state.session === 'NAVIGATING') {
    state.restartAfterCancel = true;
    cancel();
  } else {
    subscribe(); // IDLE → nová relace, SEARCHING → změna cíle, PARKED/CANCELLED → nové hledání
  }
  render();
}

/** Po nastavení jednoho místa rovnou nabídne to druhé, dokud chybí. */
function advancePick(justSet) {
  const missing = !state.position ? 'position' : !state.destination ? 'destination' : null;
  setPickMode(missing && missing !== justSet ? missing : null);
}

function setPickMode(field) {
  state.pickMode = field;
  ui.setPicking(field);
  map.setPicking(Boolean(field));
}

// Klik do mapy – jen když je zapnutý výběr místa (jinak by šlo omylem posunout cíl).
function onMapClick(latlng) {
  if (state.pickMode === 'position') {
    setPosition(latlng, { source: 'map' });
    advancePick('position');
  } else if (state.pickMode === 'destination') {
    setDestination(latlng, { source: 'map' });
    advancePick('destination');
  }
}

// ---------------------------------------------------------------- popisky v polích

const placeInputs = {};
const reverseAbort = {};

function updateLabel(field, source, label) {
  const input = placeInputs[field];
  if (source === 'search' || source === 'sim') {
    if (label) input.setText(label);
    return;
  }
  if (source === 'gps') return input.setText('Moje poloha (GPS)');

  // Výběr nebo přetažení v mapě → zjistíme adresu.
  const p = field === 'position' ? state.position : state.destination;
  input.setText('Bod v mapě');
  reverseAbort[field]?.abort();
  reverseAbort[field] = new AbortController();
  reverseLabel(p.lat, p.lon, reverseAbort[field].signal).then((text) => {
    if (text) input.setText(text);
  });
}

// ---------------------------------------------------------------- position_update max 1×/s

let lastPositionSentAt = 0;
let positionTimer = null;
function sendPositionThrottled() {
  const wait = lastPositionSentAt + config.positionThrottleMs - Date.now();
  if (wait <= 0) {
    lastPositionSentAt = Date.now();
    socket.send({ type: 'position_update', position: state.position });
  } else if (!positionTimer) {
    positionTimer = setTimeout(() => {
      positionTimer = null;
      sendPositionThrottled();
    }, wait);
  }
}

// ================================================================== GPS

let gpsWatchId = null;
function startGps() {
  if (!('geolocation' in navigator)) {
    ui.toast('error', 'GPS není k dispozici', 'Tvůj prohlížeč neumí zjistit polohu. Napiš adresu nebo klikni do mapy.');
    return;
  }
  stopGps();
  stopDriveSim();
  let first = true;
  setGpsButtons(true);
  gpsWatchId = navigator.geolocation.watchPosition(
    (p) => {
      setPosition({ lat: p.coords.latitude, lon: p.coords.longitude }, { source: 'gps' });
      if (first) {
        first = false;
        map.showPoint(state.position, ui.sheetCoverPx());
        advancePick('position');
      }
    },
    (err) => {
      stopGps();
      const text = err.code === 1
        ? 'Prohlížeč nemá povolený přístup k poloze. Povol ho, nebo napiš adresu.'
        : 'Polohu se nepodařilo zjistit. Napiš adresu, nebo klikni do mapy.';
      ui.toast('error', 'GPS nefunguje', text);
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
  );
}
function stopGps() {
  if (gpsWatchId !== null) navigator.geolocation.clearWatch(gpsWatchId);
  gpsWatchId = null;
  setGpsButtons(false);
}
function setGpsButtons(on) {
  document.querySelectorAll('#fab-locate, [data-gps]').forEach((b) => b.setAttribute('aria-pressed', String(on)));
}

// ================================================================== simulace jízdy (demo)

let simTimer = null;
function toggleDriveSim() {
  if (simTimer) return stopDriveSim();
  if (!findLot(state.chosenId) || !state.position) return;
  stopGps();
  const stepM = (config.driveSimSpeedKmh / 3.6) * (config.driveSimStepMs / 1000);

  simTimer = setInterval(() => {
    const target = findLot(state.chosenId);
    if (!target || state.session !== 'NAVIGATING') return stopDriveSim();
    const from = state.position;
    const to = { lat: target.lat, lon: target.lon };
    const dist = haversineM(from, to);
    if (dist <= stepM) {
      setPosition(to, { source: 'sim', label: `U parkoviště ${target.name}` });
      stopDriveSim();
      ui.toast('info', `Jsi u parkoviště ${target.name}`, 'Až zaparkuješ, klepni na „Zaparkoval jsem“.');
      return;
    }
    const t = stepM / dist;
    setPosition({ lat: from.lat + (to.lat - from.lat) * t, lon: from.lon + (to.lon - from.lon) * t }, { source: 'sim', label: 'Na cestě…' });
  }, config.driveSimStepMs);
  render();
}
function stopDriveSim() {
  if (!simTimer) return;
  clearInterval(simTimer);
  simTimer = null;
  render();
}

// ================================================================== vykreslení

function setSession(next) {
  if (state.session !== next) console.info(`[app] relace ${stateLabel(state.session)} → ${stateLabel(next)}`);
  state.session = next;
  render();
}

const SORTERS = {
  score: null, // pořadí ze serveru (items[0] = doporučené)
  walk: (a, b) => a.walkMin - b.walkMin,
  free: (a, b) => (b.predictedFree ?? b.freeNow) - (a.predictedFree ?? a.freeNow),
};

function sortedItems() {
  const sorter = SORTERS[state.sort];
  return sorter ? [...state.items].sort(sorter) : state.items;
}

function render() {
  const items = sortedItems();
  const active = state.session === 'SEARCHING' || state.session === 'NAVIGATING';
  const canChoose = socket.isReady && active;
  document.getElementById('sheet').classList.toggle('has-result', Boolean(state.position && state.destination));

  ui.renderStatus({
    ready: socket.isReady,
    connStatus: socket.status,
    session: state.session,
    hasPosition: Boolean(state.position),
    hasDestination: Boolean(state.destination),
    recommended: findLot(state.recommendedId),
    chosen: findLot(state.chosenId),
    parkedName: state.parkedName,
    itemsCount: state.items.length,
    hasRecommendations: state.hasRecommendations,
    stale: state.stale,
    simRunning: Boolean(simTimer),
  }, {
    onChoose: choose,
    onParked: parked,
    onCancel: cancel,
    onNewSearch: () => subscribe(),
    onDriveSim: toggleDriveSim,
  });

  ui.renderLots(items, {
    recommendedId: state.recommendedId,
    chosenId: state.chosenId,
    session: state.session,
    ready: socket.isReady,
    show: active && state.items.length > 0,
    onChoose: choose,
    onFocus: focusLot,
  });

  map.renderLots(active ? items : [], { recommendedId: state.recommendedId, chosenId: state.chosenId, canChoose });
}

function focusLot(lotId) {
  if (ui.isMobile() && ui.getSheet() === 'full') ui.setSheet('peek');
  // Počkat, než se panel sbalí, ať se bod vystředí do viditelné části.
  setTimeout(() => map.focusLot(lotId, ui.sheetCoverPx()), ui.isMobile() ? 300 : 0);
}

function findLot(lotId) {
  return lotId ? state.items.find((i) => i.lotId === lotId) ?? null : null;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

// ================================================================== start

const map = new ParkingMap(document.getElementById('map'), { center: config.mapCenter, zoom: config.mapZoom }, {
  onClick: onMapClick,
  onPositionDrag: (p) => setPosition(p, { source: 'drag' }),
  onDestinationDrag: (d) => setDestination(d, { source: 'drag' }),
  onLotClick: (lotId) => ui.flashLot(lotId),
  onChoose: choose,
});

placeInputs.position = new PlaceInput(document.getElementById('in-position'), document.getElementById('sug-position'), {
  onPick: (place) => {
    setPosition(place, { source: 'search', label: place.label });
    map.showPoint(place, ui.sheetCoverPx());
    advancePick('position');
    if (!state.destination) document.getElementById('in-destination').focus();
  },
});
placeInputs.destination = new PlaceInput(document.getElementById('in-destination'), document.getElementById('sug-destination'), {
  onPick: (place) => {
    setDestination(place, { source: 'search', label: place.label });
    if (!state.position) map.showPoint(place, ui.sheetCoverPx());
    advancePick('destination');
  },
});

// Tlačítka „vybrat v mapě“ – druhé klepnutí výběr zruší.
document.querySelectorAll('[data-pick]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const field = btn.dataset.pick;
    setPickMode(state.pickMode === field ? null : field);
    if (state.pickMode && ui.isMobile()) ui.setSheet('mini'); // uvolnit mapu
  });
});
document.getElementById('pick-cancel').addEventListener('click', () => setPickMode(null));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.pickMode && !e.target.closest('.place')) setPickMode(null);
});

document.querySelectorAll('#fab-locate, [data-gps]').forEach((b) => b.addEventListener('click', () => {
  if (gpsWatchId !== null) stopGps();
  else startGps();
}));
document.getElementById('fab-fit').addEventListener('click', () => map.fitAll(ui.sheetCoverPx()));

document.querySelectorAll('[data-sort]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.sort = btn.dataset.sort;
    ui.setSort(state.sort);
    render();
  });
});

ui.initSheet();

// Mapa musí vědět, že se změnila její velikost (okno, bannery, otočení telefonu).
new ResizeObserver(() => map.invalidateSize()).observe(document.getElementById('map'));

// Stáří dat v banneru odpočítáváme i bez nových zpráv ze serveru.
setInterval(() => {
  if (state.stale && state.staleSince) ui.setBanner('partner', 'warn', ui.staleText((Date.now() - state.staleSince) / 1000));
}, 5000);

if (config.demo) {
  initDemoPanel({
    mockUrl: config.mockUrl,
    // Zaplnit to, kam jedu, jinak doporučené parkoviště.
    targetLot: () => findLot(state.chosenId) ?? findLot(state.recommendedId),
  });
}

setPickMode('position');
render();
socket.connect();

// Pro ladění v konzoli prohlížeče.
window.__app = { state, socket, map };
