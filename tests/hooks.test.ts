import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SeenIds, registerHooks, verifySignature } from '../src/http/hooks.js';
import { LotStore } from '../src/services/lotStore.js';

const SECRET = 'tajne';
const sign = (body: string, secret = SECRET) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

describe('verifySignature', () => {
  const body = Buffer.from('{"a":1}');
  it('správný podpis projde', () => expect(verifySignature(SECRET, body, sign('{"a":1}'))).toBe(true));
  it('jiný klíč neprojde', () => expect(verifySignature(SECRET, body, sign('{"a":1}', 'jiny'))).toBe(false));
  it('změněné tělo neprojde', () => expect(verifySignature(SECRET, Buffer.from('{"a": 1}'), sign('{"a":1}'))).toBe(false));
  it('chybějící hlavička neprojde', () => expect(verifySignature(SECRET, body, undefined)).toBe(false));
});

describe('SeenIds', () => {
  it('pozná duplicitu a staré id zapomene', () => {
    const s = new SeenIds(2);
    expect(s.add('a')).toBe(true);
    expect(s.add('a')).toBe(false);
    s.add('b');
    s.add('c'); // 'a' vypadne
    expect(s.add('a')).toBe(true);
  });
});

describe('POST /hooks/parkdata', () => {
  const app = Fastify({ logger: false });
  const received: unknown[] = [];

  beforeAll(async () => {
    await registerHooks(app, { secret: SECRET, onMessage: (p) => received.push(p) });
    await app.ready();
  });
  afterAll(() => app.close());

  const send = (body: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/hooks/parkdata',
      headers: { 'content-type': 'application/json', 'x-signature': sign(body), 'x-event-id': 'e-1', ...headers },
      payload: body,
    });
  const tick = () => new Promise((r) => setImmediate(r));

  it('ping odpoví 200 a nic nezpracuje', async () => {
    const res = await send('{"event":"ping","subscriptionId":"sub-1","timestamp":"2026-12-04T10:00:00Z"}', { 'x-event-id': 'ping-1' });
    expect(res.statusCode).toBe(200);
    await tick();
    expect(received).toHaveLength(0);
  });

  it('platná zpráva → 200 a předá se ke zpracování, duplicita se zahodí', async () => {
    const body = '{"event":"lot.occupancy_changed","lotId":"palladium","occupied":187,"capacity":200,"freeSpots":13,"timestamp":"2026-12-04T10:00:00Z"}';
    expect((await send(body, { 'x-event-id': 'parkdata-x1' })).statusCode).toBe(200);
    const dup = await send(body, { 'x-event-id': 'parkdata-x1' });
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toMatchObject({ duplicate: true });
    await tick();
    expect(received).toHaveLength(1);
  });

  it('neplatný podpis → 401', async () => {
    const res = await send('{"event":"ping"}', { 'x-signature': 'sha256=deadbeef' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_SIGNATURE');
  });

  it('chybí X-Event-Id → 400', async () => {
    const body = '{"event":"ping"}';
    const res = await app.inject({
      method: 'POST',
      url: '/hooks/parkdata',
      headers: { 'content-type': 'application/json', 'x-signature': sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('LotStore.applyUpdate (pořadí webhooků)', () => {
  const lot = { id: 'p', name: 'P', lat: 50, lon: 14, capacity: 100, occupied: 50, freeSpots: 50 };
  const upd = (occupied: number, timestamp: string) => ({ lotId: 'p', occupied, capacity: 100, freeSpots: 100 - occupied, timestamp });

  it('novější se použije, starší (opožděná) se ignoruje', () => {
    const s = new LotStore();
    s.upsert(lot);
    expect(s.applyUpdate(upd(60, '2026-12-04T10:00:10Z'))).toBe('applied');
    expect(s.applyUpdate(upd(55, '2026-12-04T10:00:05Z'))).toBe('outdated');
    expect(s.get('p')!.occupied).toBe(60);
  });
  it('neznámé parkoviště', () => {
    expect(new LotStore().applyUpdate(upd(1, '2026-12-04T10:00:00Z'))).toBe('unknown_lot');
  });
  it('změna vyšle událost changed', () => {
    const s = new LotStore();
    s.upsert(lot);
    let fired = 0;
    s.on('changed', () => fired++);
    s.applyUpdate(upd(70, '2026-12-04T10:00:00Z'));
    s.applyUpdate(upd(70, '2026-12-04T10:00:01Z')); // beze změny
    expect(fired).toBe(1);
  });
});
