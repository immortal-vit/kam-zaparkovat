// Mock ParkData (projekt A) podle kontraktu. Slouží k vývoji B, dokud A neběží.
// Spuštění: npm run mock:parkdata   (mock/run.ts, port MOCK_PORT, výchozí 4000)
//
// Navíc oproti kontraktu (jen pro testování):
//   POST /mock/lots/:id/fill     – parkoviště okamžitě zaplní (ukázka přesměrování)
//   POST /mock/lots/:id/occupied – { "occupied": 120 } nastaví obsazenost
//   POST /mock/down | /mock/up   – simulace výpadku (všechny /api/v1 vrací 503)

import { createHmac, randomUUID } from 'node:crypto';
import Fastify from 'fastify';

interface MockLot {
  id: string;
  name: string;
  lat: number;
  lon: number;
  capacity: number;
  occupied: number;
  address: string;
  updatedAt: string;
}

// Testovací parkoviště v Praze – nahraďte společným seedem, až ho domluvíte s A.
export const SEED: Omit<MockLot, 'occupied' | 'updatedAt'>[] = [
  { id: 'palladium', name: 'Palladium', lat: 50.0893, lon: 14.429, capacity: 200, address: 'nám. Republiky 1' },
  { id: 'kotva', name: 'OD Kotva', lat: 50.0901, lon: 14.4313, capacity: 250, address: 'nám. Republiky 8' },
  { id: 'slovansky-dum', name: 'Slovanský dům', lat: 50.0857, lon: 14.426, capacity: 150, address: 'Na Příkopě 22' },
  { id: 'quadrio', name: 'Quadrio', lat: 50.0815, lon: 14.4196, capacity: 300, address: 'Spálená 22' },
  { id: 'karlovo-namesti', name: 'Karlovo náměstí', lat: 50.0756, lon: 14.4188, capacity: 120, address: 'Karlovo nám.' },
  { id: 'rudolfinum', name: 'Rudolfinum', lat: 50.0899, lon: 14.4155, capacity: 180, address: 'nám. Jana Palacha' },
  { id: 'florenc', name: 'Florenc', lat: 50.0905, lon: 14.44, capacity: 250, address: 'Křižíkova' },
  { id: 'hlavni-nadrazi', name: 'Hlavní nádraží', lat: 50.0832, lon: 14.4352, capacity: 400, address: 'Wilsonova 8' },
];

const API_KEYS = (process.env.MOCK_API_KEYS ?? 'dev-key-b,dev-key-sim').split(',');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'dev-secret';
const TICK_MS = Number(process.env.MOCK_TICK_MS ?? 5000);

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export function createMock(opts: { tickMs?: number; seed?: number } = {}) {
  let rnd = opts.seed ?? 42; // deterministický pseudonáhodný generátor
  const random = () => ((rnd = (rnd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

  const lots = new Map<string, MockLot>(
    SEED.map((l) => [l.id, { ...l, occupied: Math.round(l.capacity * (0.4 + random() * 0.4)), updatedAt: now() }]),
  );
  const seenEvents = new Map<string, unknown>();
  const webhooks = new Map<string, { id: string; url: string; status: 'active' | 'inactive'; createdAt: string }>();
  let down = false;

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

  const err = (code: string, message: string, details: unknown = {}) => ({ error: { code, message, details } });
  const view = (l: MockLot) => ({ ...l, freeSpots: l.capacity - l.occupied });

  app.addHook('onRequest', async (req, reply) => {
    if (down && req.url.startsWith('/api/')) {
      return reply.code(503).send(err('UNAVAILABLE', 'Mock je vypnutý (/mock/down).'));
    }
    if (req.method !== 'GET' && req.url.startsWith('/api/') && !API_KEYS.includes(String(req.headers['x-api-key']))) {
      return reply.code(401).send(err('UNAUTHORIZED', 'Chybí nebo neplatný X-API-Key.'));
    }
  });

  function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
    const r = (d: number) => (d * Math.PI) / 180;
    const h =
      Math.sin(r(b.lat - a.lat) / 2) ** 2 +
      Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  }

  async function notify(lot: MockLot) {
    const body = JSON.stringify({
      event: 'lot.occupancy_changed',
      lotId: lot.id,
      occupied: lot.occupied,
      capacity: lot.capacity,
      freeSpots: lot.capacity - lot.occupied,
      timestamp: lot.updatedAt,
    });
    for (const w of webhooks.values()) {
      if (w.status !== 'active') continue;
      const sig = createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
      fetch(w.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `sha256=${sig}`, 'X-Event-Id': randomUUID() },
        body,
        signal: AbortSignal.timeout(3000),
      }).catch((e) => app.log.warn({ url: w.url, err: String(e) }, 'webhook nedoručen'));
    }
  }

  function setOccupied(lot: MockLot, occupied: number) {
    const v = Math.max(0, Math.min(lot.capacity, Math.round(occupied)));
    if (v === lot.occupied) return;
    lot.occupied = v;
    lot.updatedAt = now();
    void notify(lot);
  }

  app.get('/health', async () => ({ status: 'ok' }));

  app.get('/api/v1/lots', async (req, reply) => {
    const q = req.query as Record<string, string>;
    let items = [...lots.values()].map(view);
    if (q.near) {
      const [lat, lon] = q.near.split(',').map(Number);
      const radius = Number(q.radius ?? 1000);
      if (![lat, lon, radius].every(Number.isFinite)) {
        return reply.code(400).send(err('VALIDATION_ERROR', 'Špatný parametr near/radius.'));
      }
      items = items
        .map((l) => ({ ...l, distance: Math.round(distanceM({ lat, lon }, l)) }))
        .filter((l) => l.distance <= radius)
        .sort((a, b) => a.distance - b.distance);
    }
    const page = Number(q.page ?? 1);
    const pageSize = Number(q.pageSize ?? 20);
    return { items: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length };
  });

  app.get('/api/v1/lots/:id', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    return view(lot);
  });

  app.get('/api/v1/lots/:id/forecast', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    const at = new Date(String((req.query as { at?: string }).at ?? ''));
    if (Number.isNaN(at.getTime())) return reply.code(400).send(err('VALIDATION_ERROR', 'Parametr at musí být ISO čas.'));
    // Hrubý „model“: ráno se plní, odpoledne vyprazdňuje, plus vliv času dopředu.
    const minutesAhead = Math.max(0, (at.getTime() - Date.now()) / 60000);
    const hour = at.getUTCHours() + 1; // přibližně Praha
    const trend = hour >= 7 && hour < 11 ? 0.002 : hour >= 15 && hour < 19 ? -0.002 : 0;
    const predictedOccupied = Math.min(lot.capacity, Math.max(0, lot.occupied + lot.capacity * trend * minutesAhead));
    const predictedFree = Math.round(lot.capacity - predictedOccupied);
    const spread = Math.max(3, lot.capacity * 0.05);
    const probabilityFree = Math.round((1 / (1 + Math.exp(-(predictedFree - spread / 2) / (spread / 2)))) * 100) / 100;
    return {
      lotId: lot.id,
      at: at.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      predictedOccupied: Math.round(predictedOccupied),
      predictedFree,
      capacity: lot.capacity,
      probabilityFree: predictedFree <= 0 ? 0 : probabilityFree,
      lowConfidence: false,
    };
  });

  app.post('/api/v1/lots/:id/events', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    const ev = req.body as { eventId?: string; type?: string; value?: number };
    if (!ev?.eventId || !['arrival', 'departure', 'snapshot'].includes(String(ev.type))) {
      return reply.code(400).send(err('VALIDATION_ERROR', 'Chybí eventId nebo neznámý type.'));
    }
    if (seenEvents.has(ev.eventId)) return seenEvents.get(ev.eventId);
    if (ev.type === 'arrival' && lot.occupied >= lot.capacity) {
      return reply.code(409).send(err('CAPACITY_EXCEEDED', 'Parkoviště je plné.'));
    }
    if (ev.type === 'departure' && lot.occupied <= 0) {
      return reply.code(409).send(err('INVALID_EVENT', 'Parkoviště je prázdné.'));
    }
    const delta = ev.type === 'arrival' ? 1 : ev.type === 'departure' ? -1 : 0;
    setOccupied(lot, ev.type === 'snapshot' ? Number(ev.value) : lot.occupied + delta);
    const res = { accepted: true, eventId: ev.eventId, lot: view(lot) };
    seenEvents.set(ev.eventId, res);
    return reply.code(201).send(res);
  });

  app.post('/api/v1/webhooks', async (req, reply) => {
    const { url } = (req.body ?? {}) as { url?: string };
    if (!url) return reply.code(400).send(err('VALIDATION_ERROR', 'Chybí url.'));
    const id = `sub-${webhooks.size + 1}`;
    webhooks.set(id, { id, url, status: 'active', createdAt: now() });
    return reply.code(201).send(webhooks.get(id));
  });
  app.get('/api/v1/webhooks', async () => ({ items: [...webhooks.values()] }));
  app.delete('/api/v1/webhooks/:id', async (req, reply) => {
    webhooks.delete((req.params as { id: string }).id);
    return reply.code(204).send();
  });

  // --- ovládání mocku ---
  app.post('/mock/lots/:id/fill', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    setOccupied(lot, lot.capacity);
    return view(lot);
  });
  app.post('/mock/lots/:id/occupied', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    setOccupied(lot, Number((req.body as { occupied?: number })?.occupied));
    return view(lot);
  });
  app.post('/mock/down', async () => ((down = true), { down }));
  app.post('/mock/up', async () => ((down = false), { down }));

  // Náhodný „provoz“, ať se něco hýbe.
  const tickMs = opts.tickMs ?? TICK_MS;
  const timer =
    tickMs > 0
      ? setInterval(() => {
          for (const lot of lots.values()) {
            if (random() < 0.5) setOccupied(lot, lot.occupied + Math.round((random() - 0.5) * lot.capacity * 0.04));
          }
        }, tickMs)
      : undefined;
  app.addHook('onClose', async () => clearInterval(timer));

  return { app, lots };
}
