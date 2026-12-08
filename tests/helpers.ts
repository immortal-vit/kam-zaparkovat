// Společné věci pro integrační testy: spuštění mocku ParkData + serveru B a malý WS klient.

import WebSocket from 'ws';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createMock } from '../mock/parkdata-mock.js';

export const DEST = { lat: 50.0875, lon: 14.4275 }; // u Prašné brány
export const POS = { lat: 50.075, lon: 14.41 };

/** Rychlé časy, ať testy netrvají minuty. */
export function testConfig(mockUrl: string, patch: (c: Config) => void = () => {}): Config {
  process.env.LOG_LEVEL = 'silent';
  const cfg = loadConfig();
  cfg.parkdata.url = mockUrl;
  cfg.parkdata.forecastCacheMs = 30_000; // jako v provozu – testuje i zahazování cache
  cfg.parkdata.maxRequestsPerMin = 100_000;
  cfg.sync.tickMs = 50;
  cfg.sync.healthIntervalMs = 100;
  cfg.sync.registerRetryMs = 100;
  cfg.sync.webhookFallbackMs = 60_000;
  cfg.sync.pollIntervalMs = 200;
  cfg.sync.reRegisterMs = 500;
  cfg.recomputeIntervalMs = 300;
  cfg.ws.heartbeatTimeoutMs = 800;
  cfg.ws.heartbeatCheckMs = 100;
  cfg.ws.authTimeoutMs = 300;
  cfg.outbox.file = '';
  cfg.outbox.tickMs = 50;
  cfg.outbox.maxBackoffMs = 200;
  patch(cfg);
  return cfg;
}

export async function startMock(opts: Parameters<typeof createMock>[0] = {}) {
  const mock = createMock({ tickMs: 0, ...opts });
  const url = await mock.app.listen({ port: 0, host: '127.0.0.1' });
  return { ...mock, url };
}

export async function startB(cfg: Config, { background = true } = {}) {
  const b = await buildApp(cfg, { logger: false });
  const url = await b.app.listen({ port: 0, host: '127.0.0.1' });
  cfg.publicUrl = url; // A potřebuje vědět, kam posílat webhooky
  if (background) await b.startBackground();
  return { ...b, url, wsUrl: url.replace('http', 'ws') + '/ws' };
}

export async function waitFor(cond: () => boolean, ms = 3000, step = 20): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout čekání na podmínku');
    await new Promise((r) => setTimeout(r, step));
  }
}

/** Malý testovací klient: fronta přijatých zpráv + čekání na konkrétní typ. */
export async function connect(wsUrl: string, query = '?token=dev-token') {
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
  const next = (pred: (m: any) => boolean, ms = 3000) =>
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
