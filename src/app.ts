import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';
import { ParkDataClient, type ParkDataApi } from './clients/parkdata.js';
import { LotStore } from './services/lotStore.js';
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

  const api =
    deps.api ??
    new ParkDataClient({
      ...cfg.parkdata,
      log: app.log,
    });
  const store = new LotStore();
  const recommender = new Recommender(api, store, cfg);
  const gateway = new WsGateway(cfg, recommender, store, api, app.log);

  app.get('/health', async () => ({ status: 'ok' }));

  // Frontend (B2) se servíruje ze stejného serveru → stejný origin, žádné CORS.
  await app.register(fastifyStatic, { root: join(rootDir, 'public') });

  gateway.attach(app.server);
  app.addHook('onClose', async () => gateway.close());

  return { app, gateway, store, recommender };
}
