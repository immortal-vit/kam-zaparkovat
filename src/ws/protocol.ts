// Formát WebSocket zpráv (klient → server) + validace. Popis pro B2 je v docs/websocket.md.

import { z } from 'zod';

const latLon = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

export const clientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), token: z.string().min(1) }),
  z.object({ type: z.literal('subscribe'), position: latLon, destination: latLon }),
  z.object({ type: z.literal('position_update'), position: latLon }),
  z.object({ type: z.literal('choose'), lotId: z.string().min(1) }),
  z.object({ type: z.literal('parked') }),
  z.object({ type: z.literal('cancel') }),
  z.object({ type: z.literal('ping') }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;

export const KNOWN_TYPES: ReadonlySet<string> = new Set<string>(clientMessage.options.map((o) => o.shape.type.value));

export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_JSON'
  | 'UNKNOWN_TYPE'
  | 'VALIDATION_ERROR'
  | 'NOT_SUBSCRIBED'
  | 'INVALID_STATE'
  | 'LOT_NOT_FOUND'
  | 'INTERNAL_ERROR';

export type WarningCode = 'PARTNER_UNAVAILABLE' | 'PARTNER_RECOVERED';

export type ParseResult =
  | { ok: true; msg: ClientMessage }
  | { ok: false; code: ErrorCode; message: string; details?: unknown };

export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_JSON', message: 'Zpráva není platný JSON.' };
  }
  const type = (data as { type?: unknown })?.type;
  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
    return { ok: false, code: 'UNKNOWN_TYPE', message: `Neznámý typ zprávy: ${String(type)}`, details: { type } };
  }
  const parsed = clientMessage.safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'Zpráva má špatná data.',
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  return { ok: true, msg: parsed.data };
}
