// Integrační test: skutečný server B proti mocku ParkData (chová se jako API od A2).
// Data z A tečou webhooky (polling je v těchto testech vypnutý dlouhým WEBHOOK_FALLBACK_MS).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEST, POS, connect, startB, startMock, testConfig, waitFor } from './helpers.js';

let mock: Awaited<ReturnType<typeof startMock>>;
let b: Awaited<ReturnType<typeof startB>>;

beforeAll(async () => {
  mock = await startMock();
  b = await startB(testConfig(mock.url));
});

afterAll(async () => {
  await b.app.close();
  await mock.app.close();
});

const c = () => connect(b.wsUrl);

describe('napojení na ParkData', () => {
  it('GET /health', async () => {
    const res = await b.app.inject({ method: 'GET', url: '/health' });
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('při startu se zaregistruje k webhookům (A poslalo ping a dostalo 200)', async () => {
    await waitFor(() => b.sync.registered);
    const subs = [...mock.webhooks.values()];
    expect(subs).toHaveLength(1);
    expect(subs[0].url).toBe(`${b.url}/hooks/parkdata`);
    expect(mock.sent.find((s) => s.eventId.startsWith('ping-'))?.status).toBe(200);
    expect(b.store.size).toBe(7); // seed z ParkData
  });
});

describe('WebSocket /ws', () => {
  it('auth tokenem v query', async () => {
    const cl = await c();
    expect((await cl.type('auth_ok')).clientId).toBeTruthy();
    cl.ws.close();
  });

  it('auth první zprávou a odmítnutí špatného tokenu', async () => {
    const ok = await connect(b.wsUrl, '');
    ok.send({ type: 'subscribe', position: POS, destination: DEST });
    expect(await ok.type('error')).toMatchObject({ code: 'UNAUTHORIZED' });
    ok.send({ type: 'auth', token: 'dev-token' });
    await ok.type('auth_ok');
    ok.ws.close();

    const bad = await connect(b.wsUrl, '?token=spatny');
    expect(await bad.type('error')).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await bad.closed).toBe(4001);
  });

  it('bez auth do limitu → odpojení', async () => {
    const cl = await connect(b.wsUrl, '');
    expect(await cl.closed).toBe(4001);
  });

  it('chybné zprávy vrací error a spojení nespadne', async () => {
    const cl = await c();
    await cl.type('auth_ok');
    cl.send('tohle není json');
    expect((await cl.type('error')).code).toBe('INVALID_JSON');
    cl.send({ type: 'teleport' });
    expect((await cl.type('error')).code).toBe('UNKNOWN_TYPE');
    cl.send({ type: 'subscribe', position: { lat: 200, lon: 0 }, destination: DEST });
    expect((await cl.type('error')).code).toBe('VALIDATION_ERROR');
    cl.send({ type: 'choose', lotId: 'palladium' });
    expect((await cl.type('error')).code).toBe('NOT_SUBSCRIBED');
    cl.send({ type: 'ping' });
    expect(await cl.type('pong')).toHaveProperty('ts');
    cl.ws.close();
  });

  it('celá relace: subscribe → recommendations → choose → parked → příjezd v ParkData', async () => {
    const cl = await c();
    await cl.type('auth_ok');
    cl.send({ type: 'subscribe', position: POS, destination: DEST });
    expect(await cl.type('state_changed')).toMatchObject({ from: null, to: 'SEARCHING' });
    const rec = await cl.type('recommendations');
    expect(rec.stale).toBe(false);
    expect(rec.items.length).toBeGreaterThan(0);
    expect(rec.recommendedLotId).toBe(rec.items[0].lotId);
    expect(rec.items[0].probabilityFree).toBeGreaterThan(0); // freeProbability z A se správně přečetla

    cl.send({ type: 'parked' });
    expect(await cl.type('error')).toMatchObject({ code: 'INVALID_STATE' });
    cl.send({ type: 'choose', lotId: 'neexistuje' });
    expect(await cl.type('error')).toMatchObject({ code: 'LOT_NOT_FOUND' });

    const lotId = rec.items[0].lotId;
    const before = mock.lots.get(lotId)!.occupied;
    cl.send({ type: 'choose', lotId });
    expect(await cl.type('state_changed')).toMatchObject({ from: 'SEARCHING', to: 'NAVIGATING', lotId });
    cl.send({ type: 'parked' });
    expect(await cl.type('state_changed')).toMatchObject({ from: 'NAVIGATING', to: 'PARKED' });
    await waitFor(() => mock.lots.get(lotId)!.occupied === before + 1);

    // nový cíl z PARKED = odjezd z parkoviště
    cl.send({ type: 'subscribe', position: POS, destination: DEST });
    expect(await cl.next((m) => m.type === 'state_changed' && m.to === 'SEARCHING')).toMatchObject({ from: 'PARKED' });
    await waitFor(() => mock.lots.get(lotId)!.occupied === before);
    cl.ws.close();
  });

  it('zvolené parkoviště se zaplní (přijde webhook) → SEARCHING a nové doporučení', async () => {
    const cl = await c();
    await cl.type('auth_ok');
    cl.send({ type: 'subscribe', position: POS, destination: DEST });
    const rec = await cl.type('recommendations');
    const lotId = rec.items[0].lotId;
    cl.send({ type: 'choose', lotId });
    await cl.next((m) => m.type === 'state_changed' && m.to === 'NAVIGATING');

    await fetch(`${mock.url}/mock/lots/${lotId}/fill`, { method: 'POST' });
    const t = await cl.next((m) => m.type === 'state_changed' && m.reason === 'LOT_FULL');
    expect(t).toMatchObject({ from: 'NAVIGATING', to: 'SEARCHING', lotId });
    const next = await cl.next((m) => m.type === 'recommendations');
    expect(next.recommendedLotId).not.toBe(lotId);
    expect(next.changedFrom).toBe(lotId);
    expect(next.items.find((i: any) => i.lotId === lotId)).toBeUndefined();
    cl.ws.close();
    await fetch(`${mock.url}/mock/lots/${lotId}/occupied`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ occupied: 10 }),
    });
  });

  it('lot_update (z webhooku) chodí jen klientům v okolí jejich cíle', async () => {
    const nearC = await c();
    const farC = await c();
    await nearC.type('auth_ok');
    await farC.type('auth_ok');
    nearC.send({ type: 'subscribe', position: POS, destination: DEST });
    farC.send({ type: 'subscribe', position: POS, destination: { lat: 49.19, lon: 16.6 } }); // Brno
    await nearC.type('recommendations');
    await farC.type('recommendations');

    await fetch(`${mock.url}/mock/lots/palladium/occupied`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ occupied: 3 }),
    });
    const upd = await nearC.next((m) => m.type === 'lot_update' && m.lot.id === 'palladium');
    expect(upd.lot.freeSpots).toBe(200 - 3);
    await expect(farC.next((m) => m.type === 'lot_update', 500)).rejects.toThrow();
    nearC.ws.close();
    farC.ws.close();
  });

  it('výpadek ParkData → warning, stale data; po obnovení PARTNER_RECOVERED', async () => {
    const cl = await c();
    await cl.type('auth_ok');
    cl.send({ type: 'subscribe', position: POS, destination: DEST });
    await cl.type('recommendations');

    await fetch(`${mock.url}/mock/down`, { method: 'POST' });
    expect(await cl.type('warning')).toMatchObject({ code: 'PARTNER_UNAVAILABLE' });
    const rec = await cl.next((m) => m.type === 'recommendations' && m.stale);
    expect(rec.items.length).toBeGreaterThan(0);
    // náhradní režim řadí podle vzdálenosti k cíli
    const walk = rec.items.map((i: any) => i.walkDistanceM);
    expect(walk).toEqual([...walk].sort((a, x) => a - x));

    await fetch(`${mock.url}/mock/up`, { method: 'POST' });
    expect(await cl.type('warning')).toMatchObject({ code: 'PARTNER_RECOVERED' });
    cl.ws.close();
  });

  it('příjezd při výpadku A se uloží a po obnovení odešle (jen jednou)', async () => {
    const cl = await c();
    await cl.type('auth_ok');
    cl.send({ type: 'subscribe', position: POS, destination: DEST });
    const rec = await cl.type('recommendations');
    const lotId = rec.items[0].lotId;
    const before = mock.lots.get(lotId)!.occupied;
    cl.send({ type: 'choose', lotId });
    await cl.next((m) => m.type === 'state_changed' && m.to === 'NAVIGATING');

    await fetch(`${mock.url}/mock/down`, { method: 'POST' });
    cl.send({ type: 'parked' });
    await cl.next((m) => m.type === 'state_changed' && m.to === 'PARKED');
    await waitFor(() => (b.outbox.pending[0]?.attempts ?? 0) >= 2); // zkouší to opakovaně
    expect(mock.lots.get(lotId)!.occupied).toBe(before);

    await fetch(`${mock.url}/mock/up`, { method: 'POST' });
    await waitFor(() => b.outbox.pending.length === 0);
    expect(mock.lots.get(lotId)!.occupied).toBe(before + 1);
    cl.ws.close();
  });

  it('heartbeat: bez zpráv 30 s (v testu 0,8 s) → server spojení ukončí', async () => {
    const cl = await c();
    await cl.type('auth_ok');
    expect(await cl.closed).toBe(4000);
  });
});
