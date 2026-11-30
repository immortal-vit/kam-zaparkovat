import { createMock } from './parkdata-mock.js';

const { app } = createMock();
await app.listen({ port: Number(process.env.MOCK_PORT ?? 4000), host: '0.0.0.0' });
