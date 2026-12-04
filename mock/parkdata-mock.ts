// Mock ParkData (projekt A) – chová se jako skutečné API od A2 (repo parkdata, větev a2-api):
// stejné endpointy, tvary odpovědí, kódy chyb, registrace webhooku s pingem a podepsané webhooky.
// Slouží k vývoji a testům B, když A neběží. Spuštění: npm run mock:parkdata (mock/run.ts, port 4000)
//
// Navíc oproti A (jen pro testy a prezentaci):
//   POST /mock/lots/:id/fill     – parkoviště okamžitě zaplní (ukázka přesměrování)
//   POST /mock/lots/:id/occupied – { "occupied": 120 } nastaví obsazenost
//   POST /mock/down | /mock/up   – simulace výpadku (API vrací 503 a webhooky se neposílají)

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
}

// Stejná parkoviště jako seed v ParkData (app/data/seed_data.py).
export const SEED: Omit<MockLot, 'occupied'>[] = [
  { id: 'palladium', name: 'OC Palladium', lat: 50.0893, lon: 14.429, capacity: 200, address: 'náměstí Republiky 1078/1' },
  { id: 'quadrio', name: 'OC Quadrio', lat: 50.0817, lon: 14.4196, capacity: 150, address: 'Spálená 2121/22' },
  { id: 'novy-smichov', name: 'OC Nový Smíchov', lat: 50.0716, lon: 14.4027, capacity: 300, address: 'Plzeňská 8' },
  { id: 'hlavni-nadrazi', name: 'Hlavní nádraží', lat: 50.083, lon: 14.435, capacity: 120, address: 'Wilsonova 300/8' },
  { id: 'forum-karlin', name: 'Forum Karlín', lat: 50.092, lon: 14.452, capacity: 80, address: 'Pernerova 51' },
  { id: 'ip-pavlova', name: 'Parkoviště I. P. Pavlova', lat: 50.0753, lon: 14.4307, capacity: 60, address: 'Legerova' },
  { id: 'dejvicka', name: 'Parkoviště Dejvická', lat: 50.1003, lon: 14.3924, capacity: 90, address: 'Vítězné náměstí' },
];

const API_KEYS = (process.env.MOCK_API_KEYS ?? 'dev-key-b,dev-key-sim').split(',');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'dev-secret';
const TICK_MS = Number(process.env.MOCK_TICK_MS ?? 5000);

const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export function createMock(opts: { tickMs?: number; seed?: number; secret?: string } = {}) {
  let rnd = opts.seed ?? 42; // deterministický pseudonáhodný generátor
  const random = () => (rnd = (rnd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const secret = opts.secret ?? WEBHOOK_SECRET;

  const lots = new Map<string, MockLot>(
    SEED.map((l) => [l.id, { ...l, occupied: Math.round(l.capacity * (0.4 + random() * 0.4)) }]),
  );
  const seenEvents = new Map<string, unknown>();
  const webhooks = new Map<string, { id: string; url: string; status: 'active' | 'inactive'; createdAt: string }>();
  /** Odeslané webhooky (pro testy). */
  const sent: { url: string; eventId: string; body: string; status: number | null }[] = [];
  let down = false;
  let nextSub = 1;

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

  const err = (code: string, message: string, details: unknown = {}) => ({ error: { code, message, details } });
  const view = (l: MockLot) => ({ ...l, freeSpots: l.capacity - l.occupied });

  app.addHook('onRequest', async (req, reply) => {
    if (down && !req.url.startsWith('/mock/')) {
      return reply.code(503).send(err('UNAVAILABLE', 'Mock je vypnutý (/mock/down).'));
    }
    if (!req.url.startsWith('/api/')) return;
    const key = req.headers['x-api-key'];
    if (key !== undefined && !API_KEYS.includes(String(key))) {
      return reply.code(401).send(err('INVALID_API_KEY', 'Neplatný API klíč v hlavičce X-API-Key.'));
    }
    const needsKey = req.method !== 'GET' || req.url.startsWith('/api/v1/webhooks');
    if (needsKey && key === undefined) {
      return reply.code(401).send(err('MISSING_API_KEY', 'Tento endpoint vyžaduje hlavičku X-API-Key.'));
    }
  });

  function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
    const r = (d: number) => (d * Math.PI) / 180;
    const h =
      Math.sin(r(b.lat - a.lat) / 2) ** 2 +
      Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  }

  async function post(url: string, body: string, eventId: string): Promise<number | null> {
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `sha256=${sig}`, 'X-Event-Id': eventId },
        body,
        signal: AbortSignal.timeout(3000),
      });
      sent.push({ url, eventId, body, status: res.status });
      return res.status;
    } catch (e) {
      sent.push({ url, eventId, body, status: null });
      app.log.warn({ url, err: String(e) }, 'webhook nedoručen');
      return null;
    }
  }

  function notify(lot: MockLot, eventId: string, timestamp: string) {
    if (down) return;
    const body = JSON.stringify({
      event: 'lot.occupancy_changed',
      lotId: lot.id,
      occupied: lot.occupied,
      capacity: lot.capacity,
      freeSpots: lot.capacity - lot.occupied,
      timestamp,
    });
    for (const w of webhooks.values()) if (w.status === 'active') void post(w.url, body, `parkdata-${eventId}`);
  }

  function setOccupied(lot: MockLot, occupied: number, eventId = `mock-${randomUUID()}`, timestamp = isoNow()) {
    const v = Math.max(0, Math.min(lot.capacity, Math.round(occupied)));
    if (v === lot.occupied) return false;
    lot.occupied = v;
    notify(lot, eventId, timestamp);
    return true;
  }

  app.get('/health', async () => ({ status: 'ok' }));

  app.get('/api/v1/lots', async (req, reply) => {
    const q = req.query as Record<string, string>;
    let items = [...lots.values()].map((l) => ({ ...view(l), distanceM: null as number | null }));
    if (q.near) {
      const [lat, lon] = q.near.split(',').map(Number);
      const radius = Number(q.radius ?? 1000);
      if (![lat, lon, radius].every(Number.isFinite)) {
        return reply.code(422).send(err('INVALID_PARAMETER', 'Špatný parametr near/radius.'));
      }
      items = items
        .map((l) => ({ ...l, distanceM: Math.round(distanceM({ lat, lon }, l)) }))
        .filter((l) => l.distanceM! <= radius)
        .sort((a, b) => a.distanceM! - b.distanceM!);
    } else {
      items.sort((a, b) => a.name.localeCompare(b.name));
    }
    const page = Number(q.page ?? 1);
    const pageSize = Number(q.pageSize ?? 20);
    return {
      items: items.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: items.length,
      totalPages: Math.ceil(items.length / pageSize),
    };
  });

  app.get('/api/v1/lots/:id', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    return view(lot);
  });

  app.get('/api/v1/lots/:id/forecast', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    const atRaw = (req.query as { at?: string }).at;
    const at = atRaw ? new Date(atRaw) : new Date();
    if (Number.isNaN(at.getTime())) return reply.code(422).send(err('INVALID_PARAMETER', 'at musí být ISO čas.'));
    if (at.getTime() > Date.now() + 24 * 3600_000) {
      return reply.code(422).send(err('INVALID_PARAMETER', 'Předpověď jde vyžádat nejvýš 24 hodin dopředu.'));
    }
    // Hrubý „model“: ráno se plní, odpoledne vyprazdňuje, plus vliv času dopředu.
    const minutesAhead = Math.max(0, Math.round((at.getTime() - Date.now()) / 60000));
    const hour = at.getUTCHours() + 1; // přibližně Praha
    const trend = hour >= 7 && hour < 11 ? 0.002 : hour >= 15 && hour < 19 ? -0.002 : 0;
    const predictedOccupied = Math.round(
      Math.min(lot.capacity, Math.max(0, lot.occupied + lot.capacity * trend * minutesAhead)),
    );
    const predictedFree = lot.capacity - predictedOccupied;
    const spread = Math.max(3, lot.capacity * 0.05);
    const p = 1 / (1 + Math.exp(-(predictedFree - spread / 2) / (spread / 2)));
    return {
      lotId: lot.id,
      at: at.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      capacity: lot.capacity,
      predictedOccupied,
      predictedFree,
      freeProbability: predictedFree <= 0 ? 0 : Math.round(p * 100) / 100,
      lowConfidence: false,
      basis: { currentOccupied: lot.occupied, historicalAverage: null, minutesAhead, tauMinutes: 30 },
    };
  });

  app.post('/api/v1/lots/:id/events', async (req, reply) => {
    const lot = lots.get((req.params as { id: string }).id);
    if (!lot) return reply.code(404).send(err('LOT_NOT_FOUND', 'Parkoviště neexistuje.'));
    const ev = req.body as { eventId?: string; type?: string; value?: number; timestamp?: string };
    if (!ev?.eventId || !['arrival', 'departure', 'snapshot'].includes(String(ev.type)) || !ev.timestamp) {
      return reply.code(422).send(err('INVALID_BODY', 'Chybí eventId / timestamp nebo neznámý type.'));
    }
    if (seenEvents.has(ev.eventId)) return seenEvents.get(ev.eventId); // stejné eventId = stejná odpověď
    const count = ev.value ?? 1;
    if (ev.type === 'arrival' && lot.occupied + count > lot.capacity) {
      return reply.code(409).send(err('CAPACITY_EXCEEDED', 'Parkoviště je plné.'));
    }
    if (ev.type === 'departure' && lot.occupied - count < 0) {
      return reply.code(409).send(err('INVALID_EVENT', 'Odjezd z prázdného parkoviště.'));
    }
    const target = ev.type === 'snapshot' ? Number(ev.value) : lot.occupied + (ev.type === 'arrival' ? count : -count);
    const changed = setOccupied(lot, target, ev.eventId, ev.timestamp);
    const res = {
      eventId: ev.eventId,
      lotId: lot.id,
      type: ev.type,
      timestamp: ev.timestamp,
      occupied: lot.occupied,
      capacity: lot.capacity,
      freeSpots: lot.capacity - lot.occupied,
      changed,
    };
    seenEvents.set(ev.eventId, res);
    return res;
  });

  app.post('/api/v1/webhooks', async (req, reply) => {
    const { url } = (req.body ?? {}) as { url?: string };
    if (!url || !/^https?:\/\/.+/.test(url)) {
      return reply.code(422).send(err('INVALID_URL', 'url musí být platná adresa http:// nebo https://.'));
    }
    let sub = [...webhooks.values()].find((w) => w.url === url);
    const created = !sub;
    const id = sub?.id ?? `sub-${nextSub}`;
    const status = await post(url, JSON.stringify({ event: 'ping', subscriptionId: id, timestamp: isoNow() }), `ping-${randomUUID()}`);
    if (!status || status < 200 || status >= 300) {
      return reply.code(422).send(err('WEBHOOK_UNREACHABLE', `Adresa ${url} neodpověděla 2xx na testovací ping.`, { url, statusCode: status }));
    }
    if (!sub) {
      nextSub++;
      sub = { id, url, status: 'active', createdAt: isoNow() };
      webhooks.set(id, sub);
    }
    sub.status = 'active';
    return reply.code(created ? 201 : 200).send(sub);
  });
  app.get('/api/v1/webhooks', async () => [...webhooks.values()]);
  app.delete('/api/v1/webhooks/:id', async (req, reply) => {
    if (!webhooks.delete((req.params as { id: string }).id)) {
      return reply.code(404).send(err('WEBHOOK_NOT_FOUND', 'Odběratel neexistuje.'));
    }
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

  return { app, lots, webhooks, sent, setOccupied };
}
