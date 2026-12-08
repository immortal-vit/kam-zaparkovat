import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const cfg = loadConfig();
const { app, startBackground } = await buildApp(cfg);

await app.listen({ port: cfg.port, host: cfg.host });
app.log.info(`Kam zaparkovat běží na :${cfg.port}, ParkData: ${cfg.parkdata.url}, webhooky na ${cfg.publicUrl}/hooks/parkdata`);
await startBackground();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    app.log.info(`${sig}, vypínám`);
    void app.close().then(() => process.exit(0));
  });
}
