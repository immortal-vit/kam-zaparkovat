import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';
import { ParkDataClient, type ParkDataApi } from './clients/parkdata.js';
import { registerHooks } from './http/hooks.js';
import { LotStore } from './services/lotStore.js';
import { LotSync } from './services/lotSync.js';
import { Outbox } from './services/outbox.js';
import { Recommender } from './services/recommender.js';
import { WsGateway } from './ws/gateway.js';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..').replace(/[\\/]dist$/, '');

export interface AppDeps {
  api?: ParkDataApi;
  logger?: boolean | object;
}

export async function buildApp(cfg: Config, deps: AppDeps = {}) {
  const app: FastifyInstance = Fastify({
    logger: deps.logger ?? { level: process.env.LOG_LEVEL ?? 'info' },
  });

  const api = deps.api ?? new ParkDataClient({ ...cfg.parkdata, log: app.log });
  const store = new LotStore();
  // Předpověď A vychází z aktuální obsazenosti → po změně starou předpověď nepoužívat.
  store.on('changed', (lot) => api.invalidateForecasts(lot.id));
  const sync = new LotSync(api, store, cfg, app.log.child({ part: 'sync' }));
  const outbox = new Outbox(api, app.log.child({ part: 'outbox' }), cfg.outbox);
  const recommender = new Recommender(api, store, cfg);
  const gateway = new WsGateway(cfg, recommender, store, api, outbox, app.log);

  app.get('/health', async () => ({ status: 'ok' }));

  // Webhooky z ParkData (podpis, deduplikace, rychlá odpověď 200).
  await registerHooks(app, { secret: cfg.sync.webhookSecret, onMessage: (p) => sync.onWebhook(p) });

  // Frontend (B2) se servíruje ze stejného serveru → stejný origin, žádné CORS.
  await app.register(fastifyStatic, { root: join(rootDir, 'public') });

  gateway.attach(app.server);
  app.addHook('onClose', async () => {
    gateway.close();
    sync.stop();
    outbox.stop();
  });

  /** Spustit až po app.listen(): registrace webhooku potřebuje, aby B už poslouchalo. */
  async function startBackground() {
    outbox.start();
    await sync.start();
  }

  return { app, gateway, store, recommender, sync, outbox, api, startBackground };
}
