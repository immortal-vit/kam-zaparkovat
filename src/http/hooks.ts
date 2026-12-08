// POST /hooks/parkdata – příjem webhooků z ParkData.
//  * ověří podpis X-Signature: sha256=<HMAC(secret, surové tělo)>,
//  * zahodí duplicitní X-Event-Id (ale odpoví 200, jinak by A opakovalo),
//  * odpoví hned 200 a zprávu zpracuje až potom.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { WEBHOOK_PATH } from '../services/lotSync.js';

export function verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex'));
  const got = Buffer.from(header ?? '');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Pamatuje si posledních N id zpráv (starší zapomíná, ať paměť neroste donekonečna). */
export class SeenIds {
  private ids = new Set<string>();
  constructor(private readonly max = 10_000) {}

  /** true = id je nové (a teď už ho známe), false = duplicita. */
  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.max) this.ids.delete(this.ids.values().next().value!);
    return true;
  }
}

const error = (code: string, message: string) => ({ error: { code, message, details: {} } });

export async function registerHooks(
  app: FastifyInstance,
  opts: { secret: string; onMessage: (payload: unknown) => void },
): Promise<void> {
  const seen = new SeenIds();

  await app.register(async (scope) => {
    // Podpis se počítá ze surových bajtů, proto tělo v tomhle scope neparsujeme.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post(WEBHOOK_PATH, async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const signature = req.headers['x-signature'] as string | undefined;
      const eventId = req.headers['x-event-id'] as string | undefined;

      if (!verifySignature(opts.secret, raw, signature)) {
        req.log.warn({ eventId }, 'Webhook s neplatným podpisem');
        return reply.code(401).send(error('INVALID_SIGNATURE', 'Neplatný podpis X-Signature.'));
      }
      if (!eventId) return reply.code(400).send(error('MISSING_EVENT_ID', 'Chybí hlavička X-Event-Id.'));

      let payload: { event?: string };
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.code(400).send(error('INVALID_JSON', 'Tělo není platný JSON.'));
      }

      if (!seen.add(eventId)) {
        req.log.debug({ eventId }, 'Duplicitní webhook, zahazuji');
        return { ok: true, duplicate: true };
      }
      req.log.info({ eventId, event: payload?.event }, 'Webhook z ParkData');
      if (payload?.event !== 'ping') setImmediate(() => opts.onMessage(payload));
      return { ok: true };
    });
  });
}
