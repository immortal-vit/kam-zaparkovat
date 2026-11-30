// Integrační test: skutečný WS server B proti mocku ParkData (oba na náhodném portu).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createMock } from '../mock/parkdata-mock.js';

const DEST = { lat: 50.0875, lon: 14.4275 };
const POS = { lat: 50.075, lon: 14.41 };

let mock: ReturnType<typeof createMock>;
let mockUrl: string;
let b: Awaited<ReturnType<typeof buildApp>>;
let wsUrl: string;
let cfg: Config;

beforeAll(async () => {
  process.env.LOG_LEVEL = 'silent';
  mock = createMock({ tickMs: 0 });
  mockUrl = await mock.app.listen({ port: 0, host: '127.0.0.1' });
  cfg = loadConfig();
  cfg.parkdata.url = mockUrl;
  cfg.parkdata.forecastCacheMs = 0;
  cfg.parkdata.pollIntervalMs = 200;
  cfg.ws.heartbeatTimeoutMs = 800;
  cfg.ws.heartbeatCheckMs = 100;
  cfg.ws.authTimeoutMs = 300;
  b = await buildApp(cfg, { logger: false });
  const url = await b.app.listen({ port: 0, host: '127.0.0.1' });
  wsUrl = url.replace('http', 'ws') + '/ws';
});

afterAll(async () => {
  await b.app.close();
  await mock.app.close();
});

/** Malý testovací klient: fronta přijatých zpráv + čekání na konkrétní typ. */
async function connect(query = '?token=dev-token') {
  const ws = new WebSocket(wsUrl + query);
  const inbox: any[] = [];
  const waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else inbox.push(m);
  });
  const closed = new Promise<number>((res) => ws.on('close', (code) => res(code)));
  await new Promise((res, rej) => (ws.once('open', res), ws.once('error', rej)));
  const next = (pred: (m: any) => boolean, ms = 2000) =>
    new Promise<any>((resolve, reject) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
      const t = setTimeout(() => reject(new Error('timeout čekání na zprávu')), ms);
      waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  const type = (t: string, ms?: number) => next((m) => m.type === t, ms);
  const send = (m: unknown) => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  return { ws, send, next, type, closed };
}

describe('WebSocket /ws', () => {
  it('GET /health', async () => {
    const res = await b.app.inject({ method: 'GET', url: '/health' });
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('auth tokenem v query', async () => {
    const c = await connect();
    expect((await c.type('auth_ok')).clientId).toBeTruthy();
    c.ws.close();
  });

  it('auth první zprávou a odmítnutí špatného tokenu', async () => {
    const ok = await connect('');
    ok.send({ type: 'subscribe', position: POS, destination: DEST });
    expect(await ok.type('error')).toMatchObject({ code: 'UNAUTHORIZED' });
    ok.send({ type: 'auth', token: 'dev-token' });
    await ok.type('auth_ok');
    ok.ws.close();

    const bad = await connect('?token=spatny');
    expect(await bad.type('error')).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await bad.closed).toBe(4001);
  });

  it('bez auth do limitu → odpojení', async () => {
    const c = await connect('');
    expect(await c.closed).toBe(4001);
  });

  it('chybné zprávy vrací error a spojení nespadne', async () => {
    const c = await connect();
    await c.type('auth_ok');
    c.send('tohle není json');
    expect((await c.type('error')).code).toBe('INVALID_JSON');
    c.send({ type: 'teleport' });
    expect((await c.type('error')).code).toBe('UNKNOWN_TYPE');
    c.send({ type: 'subscribe', position: { lat: 200, lon: 0 }, destination: DEST });
    expect((await c.type('error')).code).toBe('VALIDATION_ERROR');
    c.send({ type: 'choose', lotId: 'palladium' });
    expect((await c.type('error')).code).toBe('NOT_SUBSCRIBED');
    c.send({ type: 'ping' });
    expect(await c.type('pong')).toHaveProperty('ts');
    c.ws.close();
  });

  it('celá relace: subscribe → recommendations → choose → parked', async () => {
    const c = await connect();
    await c.type('auth_ok');
    c.send({ type: 'subscribe', position: POS, destination: DEST });
    expect(await c.type('state_changed')).toMatchObject({ from: null, to: 'SEARCHING' });
    const rec = await c.type('recommendations');
    expect(rec.stale).toBe(false);
    expect(rec.items.length).toBeGreaterThan(0);
    expect(rec.recommendedLotId).toBe(rec.items[0].lotId);

    c.send({ type: 'parked' });
    expect(await c.type('error')).toMatchObject({ code: 'INVALID_STATE' });

    c.send({ type: 'choose', lotId: 'neexistuje' });
    expect(await c.type('error')).toMatchObject({ code: 'LOT_NOT_FOUND' });

    const lotId = rec.items[0].lotId;
    const before = mock.lots.get(lotId)!.occupied;
    c.send({ type: 'choose', lotId });
    expect(await c.type('state_changed')).toMatchObject({ from: 'SEARCHING', to: 'NAVIGATING', lotId });
    c.send({ type: 'parked' });
    expect(await c.type('state_changed')).toMatchObject({ from: 'NAVIGATING', to: 'PARKED' });
    // příjezd se nahlásil do ParkData
    await new Promise((r) => setTimeout(r, 100));
    expect(mock.lots.get(lotId)!.occupied).toBe(before + 1);
    c.ws.close();
  });

  it('zvolené parkoviště se zaplní → zpět do SEARCHING a nové doporučení', async () => {
    const c = await connect();
    await c.type('auth_ok');
    c.send({ type: 'subscribe', position: POS, destination: DEST });
    const rec = await c.type('recommendations');
    const lotId = rec.items[0].lotId;
    c.send({ type: 'choose', lotId });
    await c.next((m) => m.type === 'state_changed' && m.to === 'NAVIGATING');

    await fetch(`${mockUrl}/mock/lots/${lotId}/fill`, { method: 'POST' });
    // změna se projeví při dalším pollingu A
    const t = await c.next((m) => m.type === 'state_changed' && m.reason === 'LOT_FULL');
    expect(t).toMatchObject({ from: 'NAVIGATING', to: 'SEARCHING', lotId });
    const next = await c.next((m) => m.type === 'recommendations' && m.recommendedLotId !== lotId);
    expect(next.items.find((i: any) => i.lotId === lotId)).toBeUndefined();
    c.ws.close();
  });

  it('lot_update chodí jen klientům v okolí jejich cíle', async () => {
    const nearC = await connect();
    const farC = await connect();
    await nearC.type('auth_ok');
    await farC.type('auth_ok');
    nearC.send({ type: 'subscribe', position: POS, destination: DEST });
    farC.send({ type: 'subscribe', position: POS, destination: { lat: 49.19, lon: 16.6 } }); // Brno
    await nearC.type('recommendations');
    await farC.type('recommendations');

    await fetch(`${mockUrl}/mock/lots/kotva/occupied`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ occupied: 3 }),
    });
    const upd = await nearC.next((m) => m.type === 'lot_update' && m.lot.id === 'kotva');
    expect(upd.lot.freeSpots).toBe(mock.lots.get('kotva')!.capacity - 3);
    await expect(farC.next((m) => m.type === 'lot_update', 500)).rejects.toThrow();
    nearC.ws.close();
    farC.ws.close();
  });

  it('výpadek ParkData → warning, stale data; po obnovení PARTNER_RECOVERED', async () => {
    const c = await connect();
    await c.type('auth_ok');
    c.send({ type: 'subscribe', position: POS, destination: DEST });
    await c.type('recommendations');

    await fetch(`${mockUrl}/mock/down`, { method: 'POST' });
    expect(await c.type('warning')).toMatchObject({ code: 'PARTNER_UNAVAILABLE' });
    const rec = await c.next((m) => m.type === 'recommendations' && m.stale);
    expect(rec.items.length).toBeGreaterThan(0);

    await fetch(`${mockUrl}/mock/up`, { method: 'POST' });
    expect(await c.type('warning')).toMatchObject({ code: 'PARTNER_RECOVERED' });
    c.ws.close();
  });

  it('heartbeat: bez zpráv 30 s (v testu 0,8 s) → server spojení ukončí', async () => {
    const c = await connect();
    await c.type('auth_ok');
    expect(await c.closed).toBe(4000);
  });
});
