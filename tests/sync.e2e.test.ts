// Integrační testy synchronizace s ParkData: registrace, když A ještě neběží,
// přepnutí na polling, když nechodí webhooky, a fronta událostí.

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Outbox } from '../src/services/outbox.js';
import { ParkDataClient } from '../src/clients/parkdata.js';
import { startB, startMock, testConfig, waitFor } from './helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe('LotSync', () => {
  it('A při startu B neběží → B registraci opakuje, dokud A nenaběhne', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    await fetch(`${mock.url}/mock/down`, { method: 'POST' });

    const b = await startB(testConfig(mock.url));
    cleanup.push(() => b.app.close());
    expect(b.sync.registered).toBe(false);
    expect(b.api.available).toBe(false);

    await fetch(`${mock.url}/mock/up`, { method: 'POST' });
    await waitFor(() => b.sync.registered && b.store.size === 7);
    expect(b.api.available).toBe(true);
  });

  it('60 s (v testu 0,4 s) bez webhooku → polling GET /lots; s dalším webhookem zpět', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    const b = await startB(testConfig(mock.url, (c) => (c.sync.webhookFallbackMs = 400)));
    cleanup.push(() => b.app.close());
    await waitFor(() => b.sync.registered);
    expect(b.sync.mode).toBe('webhooks');

    // Odběratele „ztratíme“ (např. ho A označí jako inactive) → webhooky přestanou chodit.
    for (const w of mock.webhooks.values()) w.status = 'inactive';
    mock.setOccupied(mock.lots.get('quadrio')!, 42);
    await waitFor(() => b.sync.mode === 'polling', 2000);
    // polling si změnu stáhne sám
    await waitFor(() => b.store.get('quadrio')!.occupied === 42, 2000);
    // a opakovaná registrace odběratele znovu aktivuje → webhooky chodí, polling končí
    await waitFor(() => [...mock.webhooks.values()][0].status === 'active', 2000);
    mock.setOccupied(mock.lots.get('quadrio')!, 43);
    await waitFor(() => b.sync.mode === 'webhooks' && b.store.get('quadrio')!.occupied === 43, 2000);
  });

  it('PUBLIC_URL je špatně → A registraci odmítne (WEBHOOK_UNREACHABLE), B běží dál', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    const cfg = testConfig(mock.url);
    const b = await startB(cfg, { background: false });
    cleanup.push(() => b.app.close());
    cfg.publicUrl = 'http://127.0.0.1:1'; // nikdo tam neposlouchá
    await b.startBackground();
    expect(b.sync.registered).toBe(false);
    expect(b.store.size).toBe(7); // data má i bez webhooků
  });
});

describe('Outbox', () => {
  const silent = { info() {}, warn() {}, error() {} };

  it('neodeslané události přežijí restart (soubor) a pošlou se se stejným eventId', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    const file = join(mkdtempSync(join(tmpdir(), 'kz-')), 'outbox.json');
    const api = new ParkDataClient({ url: mock.url, apiKey: 'dev-key-b', timeoutMs: 500, forecastCacheMs: 0, maxRequestsPerMin: 1000 });
    const before = mock.lots.get('palladium')!.occupied;

    await fetch(`${mock.url}/mock/down`, { method: 'POST' });
    const first = new Outbox(api, silent, { file, maxBackoffMs: 100, tickMs: 20 });
    const eventId = first.enqueue('palladium', 'arrival');
    await first.flush();
    first.stop();
    expect(JSON.parse(readFileSync(file, 'utf8'))[0].event.eventId).toBe(eventId);

    // „restart“ B: nová instance načte frontu ze souboru
    await fetch(`${mock.url}/mock/up`, { method: 'POST' });
    const second = new Outbox(api, silent, { file, maxBackoffMs: 100, tickMs: 20 });
    expect(second.pending[0].event.eventId).toBe(eventId);
    await second.flush();
    expect(second.pending).toHaveLength(0);
    expect(mock.lots.get('palladium')!.occupied).toBe(before + 1);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('opakované poslání stejného eventId A započítá jen jednou', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    const api = new ParkDataClient({ url: mock.url, apiKey: 'dev-key-b', timeoutMs: 500, forecastCacheMs: 0, maxRequestsPerMin: 1000 });
    const before = mock.lots.get('quadrio')!.occupied;
    const ev = { eventId: 'b-test-1', type: 'arrival' as const, timestamp: '2026-12-04T10:00:00Z', source: 'kam-zaparkovat' as const };
    await api.postEvent('quadrio', ev);
    await api.postEvent('quadrio', ev); // např. odpověď se ztratila a posíláme znovu
    expect(mock.lots.get('quadrio')!.occupied).toBe(before + 1);
  });

  it('A událost odmítne (plné parkoviště) → zahodí se, neopakuje se donekonečna', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    const api = new ParkDataClient({ url: mock.url, apiKey: 'dev-key-b', timeoutMs: 500, forecastCacheMs: 0, maxRequestsPerMin: 1000 });
    mock.setOccupied(mock.lots.get('ip-pavlova')!, 60);
    const ob = new Outbox(api, silent, { file: '', maxBackoffMs: 100 });
    ob.enqueue('ip-pavlova', 'arrival');
    await waitFor(() => ob.pending.length === 0);
    expect(mock.lots.get('ip-pavlova')!.occupied).toBe(60);
  });
});

describe('ParkDataClient', () => {
  it('drží se vlastního limitu požadavků (A má 60/min)', async () => {
    const mock = await startMock();
    cleanup.push(() => mock.app.close());
    const api = new ParkDataClient({ url: mock.url, apiKey: 'dev-key-b', timeoutMs: 500, forecastCacheMs: 0, maxRequestsPerMin: 3 });
    await api.getLots();
    await api.getLots();
    await api.getLots();
    await expect(api.getLots()).rejects.toThrow(/limit/);
    expect(api.available).toBe(true); // limit není výpadek
  });
});
