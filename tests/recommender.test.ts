import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ParkDataUnavailableError, type ParkDataApi } from '../src/clients/parkdata.js';
import type { Forecast, Lot } from '../src/domain/types.js';
import { LotStore } from '../src/services/lotStore.js';
import { Recommender } from '../src/services/recommender.js';
import { Session } from '../src/services/session.js';

const cfg = loadConfig();
const DEST = { lat: 50.087, lon: 14.4275 }; // u Prašné brány
const START = { lat: 50.07, lon: 14.4 };

const lot = (id: string, lat: number, lon: number, free: number, capacity = 100): Lot => ({
  id, name: id, lat, lon, capacity, occupied: capacity - free, freeSpots: free,
});

class FakeApi extends EventEmitter<{ availability: [boolean] }> implements ParkDataApi {
  down = false;
  constructor(public lots: Lot[], public prob: Record<string, number>) {
    super();
  }
  get available() {
    return !this.down;
  }
  async getLots() {
    if (this.down) throw new ParkDataUnavailableError('down');
    return this.lots;
  }
  async getForecast(lotId: string, at: Date): Promise<Forecast> {
    if (this.down) throw new ParkDataUnavailableError('down');
    return { lotId, at: at.toISOString(), predictedFree: 10, probabilityFree: this.prob[lotId] ?? 0.5 };
  }
  async postEvent() {}
  invalidateForecasts() {}
  async registerWebhook(url: string) {
    return { id: 'sub-1', url, status: 'active' };
  }
  async health() {
    return !this.down;
  }
}

describe('Recommender', () => {
  const near = lot('near', 50.0872, 14.4278, 20);   // pár metrů od cíle
  const far = lot('far', 50.0905, 14.44, 80);       // ~1 km od cíle

  it('řadí podle skóre a doporučí nejlepší', async () => {
    const api = new FakeApi([near, far], { near: 0.9, far: 0.9 });
    const r = new Recommender(api, new LotStore(), cfg);
    const res = await r.recommend(new Session('s', START, DEST));
    expect(res.stale).toBe(false);
    expect(res.recommendedLotId).toBe('near');
    expect(res.items.map((i) => i.lotId)).toEqual(['near', 'far']);
    expect(res.items[0].arrivalAt).toMatch(/Z$/);
  });

  it('teď plné parkoviště nedoporučí, i když předpověď slibuje volno', async () => {
    const full = lot('full', 50.0874, 14.4276, 0);
    const api = new FakeApi([full, far], { full: 0.99, far: 0.5 });
    const res = await new Recommender(api, new LotStore(), cfg).recommend(new Session('s', START, DEST));
    expect(res.items.map((i) => i.lotId)).toEqual(['far']);
  });

  it('parkoviště s nulovou pravděpodobností vyřadí', async () => {
    const api = new FakeApi([near, far], { near: 0, far: 0.8 });
    const res = await new Recommender(api, new LotStore(), cfg).recommend(new Session('s', START, DEST));
    expect(res.items.map((i) => i.lotId)).toEqual(['far']);
  });

  it('hystereze: malé zlepšení jiného parkoviště doporučení nezmění', async () => {
    const api = new FakeApi([near, far], { near: 0.9, far: 0.2 });
    const rec = new Recommender(api, new LotStore(), cfg);
    const s = new Session('s', START, DEST);
    expect((await rec.recommend(s)).recommendedLotId).toBe('near');
    api.prob = { near: 0.75, far: 0.95 }; // far je teď lepší, ale ne o 15 %
    const res = await rec.recommend(s);
    expect(res.recommendedLotId).toBe('near');
    expect(res.changedFrom).toBeNull();
  });

  it('hystereze: velké zlepšení doporučení změní a hlásí changedFrom', async () => {
    const api = new FakeApi([near, far], { near: 0.9, far: 0.2 });
    const rec = new Recommender(api, new LotStore(), cfg);
    const s = new Session('s', START, DEST);
    await rec.recommend(s);
    api.prob = { near: 0.1, far: 0.95 };
    const res = await rec.recommend(s);
    expect(res.recommendedLotId).toBe('far');
    expect(res.changedFrom).toBe('near');
  });

  it('bere data ze store (aktualizovaného webhooky), A se na parkoviště znovu neptá', async () => {
    const api = new FakeApi([near, far], { near: 0.9, far: 0.9 });
    const store = new LotStore();
    const rec = new Recommender(api, store, cfg);
    const s = new Session('s', START, DEST);
    await rec.recommend(s);
    api.lots = []; // kdyby se ptal A, nic by nenašel
    store.applyUpdate({ lotId: 'near', occupied: 99, capacity: 100, freeSpots: 1, timestamp: new Date().toISOString() });
    const res = await rec.recommend(s);
    expect(res.items.find((i) => i.lotId === 'near')?.freeSpotsNow).toBe(1);
  });

  it('A neběží: vrátí data z cache se stale a řadí podle vzdálenosti', async () => {
    const api = new FakeApi([far, near], { near: 0.1, far: 0.99 });
    const store = new LotStore();
    const rec = new Recommender(api, store, cfg);
    const s = new Session('s', START, DEST);
    await rec.recommend(s); // naplní cache
    api.down = true;
    const res = await rec.recommend(s);
    expect(res.stale).toBe(true);
    expect(res.partnerUnavailable).toBe(true);
    expect(res.items.map((i) => i.lotId)).toEqual(['near', 'far']);
  });

  it('A neběží a cache je prázdná: prázdný seznam, žádný pád', async () => {
    const api = new FakeApi([], {});
    api.down = true;
    const res = await new Recommender(api, new LotStore(), cfg).recommend(new Session('s', START, DEST));
    expect(res).toMatchObject({ items: [], stale: true, recommendedLotId: null });
  });
});
