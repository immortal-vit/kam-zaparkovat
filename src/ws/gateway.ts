// WebSocket vrstva: spojení, autentizace, heartbeat, směrování zpráv.
// Logika je v services/, tady se jen volá a výsledek posílá klientovi.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.js';
import type { Lot } from '../domain/types.js';
import type { ParkDataApi } from '../clients/parkdata.js';
import type { Outbox } from '../services/outbox.js';
import { haversineM } from '../services/geo.js';
import type { LotStore } from '../services/lotStore.js';
import type { Recommender } from '../services/recommender.js';
import { InvalidTransitionError, Session, canApply, type Transition } from '../services/session.js';
import { parseClientMessage, type ClientMessage, type ErrorCode, type WarningCode } from './protocol.js';

interface Client {
  id: string;
  ws: WebSocket;
  authed: boolean;
  lastSeen: number;
  session: Session | null;
  partnerDown: boolean;
  lastRecompute: number;
  recomputing: Promise<void> | null;
  authTimer?: NodeJS.Timeout;
}

const POSITION_RECOMPUTE_MIN_MS = 3_000;
/** Po změně parkoviště počkat chvíli, ať se víc změn naráz sloučí do jednoho přepočtu. */
const LOT_CHANGE_DEBOUNCE_MS = 500;

export class WsGateway {
  private wss = new WebSocketServer({ noServer: true });
  private clients = new Set<Client>();
  private heartbeatTimer?: NodeJS.Timeout;
  private recomputeTimer?: NodeJS.Timeout;
  private debounced = new Map<Client, NodeJS.Timeout>();

  constructor(
    private readonly cfg: Config,
    private readonly recommender: Recommender,
    private readonly store: LotStore,
    private readonly api: ParkDataApi,
    private readonly outbox: Outbox,
    private readonly log: FastifyBaseLogger,
  ) {
    this.store.on('changed', (lot) => this.onLotChanged(lot));
    // Výpadek / obnovení A: přepočítat všem hned, ať dostanou warning a stale data bez čekání.
    this.api.on('availability', () => void this.refreshAll());
  }

  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, url.searchParams.get('token')));
    });
    this.heartbeatTimer = setInterval(() => this.checkHeartbeats(), this.cfg.ws.heartbeatCheckMs);
    this.recomputeTimer = setInterval(() => void this.refreshAll(), this.cfg.recomputeIntervalMs);
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    clearInterval(this.recomputeTimer);
    for (const t of this.debounced.values()) clearTimeout(t);
    for (const c of this.clients) c.ws.terminate();
    this.wss.close();
  }

  get connectedCount(): number {
    return this.clients.size;
  }

  // ---------- spojení ----------

  private onConnection(ws: WebSocket, queryToken: string | null): void {
    const client: Client = {
      id: randomUUID(),
      ws,
      authed: false,
      lastSeen: Date.now(),
      session: null,
      partnerDown: false,
      lastRecompute: 0,
      recomputing: null,
    };
    this.clients.add(client);
    this.log.info({ client: client.id }, 'WS připojen');

    if (queryToken !== null) {
      if (!this.authenticate(client, queryToken)) return;
    } else {
      client.authTimer = setTimeout(() => {
        if (!client.authed) this.reject(client, 'Chybí autentizace (token v query nebo zpráva auth).');
      }, this.cfg.ws.authTimeoutMs);
    }

    ws.on('message', (data) => void this.onMessage(client, data.toString()));
    ws.on('close', () => this.cleanup(client, 'close'));
    ws.on('error', (err) => this.log.warn({ client: client.id, err: String(err) }, 'WS chyba'));
  }

  private authenticate(client: Client, token: string): boolean {
    if (!this.cfg.ws.tokens.includes(token)) {
      this.reject(client, 'Neplatný token.');
      return false;
    }
    client.authed = true;
    clearTimeout(client.authTimer);
    this.send(client, { type: 'auth_ok', clientId: client.id });
    return true;
  }

  private reject(client: Client, message: string): void {
    this.sendError(client, 'UNAUTHORIZED', message);
    client.ws.close(4001, 'unauthorized');
  }

  private cleanup(client: Client, reason: string): void {
    if (!this.clients.delete(client)) return;
    clearTimeout(client.authTimer);
    clearTimeout(this.debounced.get(client));
    this.debounced.delete(client);
    this.log.info({ client: client.id, reason, state: client.session?.state }, 'WS relace ukončena');
  }

  private checkHeartbeats(): void {
    const now = Date.now();
    for (const c of this.clients) {
      if (now - c.lastSeen > this.cfg.ws.heartbeatTimeoutMs) {
        this.log.info({ client: c.id }, 'Heartbeat timeout, ukončuji spojení');
        c.ws.close(4000, 'heartbeat timeout');
        this.cleanup(c, 'heartbeat');
      }
    }
  }

  // ---------- zprávy ----------

  private async onMessage(client: Client, raw: string): Promise<void> {
    client.lastSeen = Date.now();
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.log.debug({ client: client.id, code: parsed.code }, 'Neplatná zpráva');
      this.sendError(client, parsed.code, parsed.message, parsed.details);
      return;
    }
    const msg = parsed.msg;
    this.log.debug({ client: client.id, type: msg.type }, 'WS zpráva');

    if (msg.type === 'ping') {
      this.send(client, { type: 'pong', ts: new Date().toISOString() });
      return;
    }
    if (msg.type === 'auth') {
      if (client.authed) return; // opakovaná autentizace se ignoruje
      this.authenticate(client, msg.token);
      return;
    }
    if (!client.authed) {
      this.sendError(client, 'UNAUTHORIZED', 'Nejdřív pošli zprávu auth.');
      return;
    }

    try {
      await this.handle(client, msg);
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        this.sendError(client, 'INVALID_STATE', err.message, { state: err.from, action: err.event });
      } else {
        this.log.error({ client: client.id, err }, 'Chyba při zpracování zprávy');
        this.sendError(client, 'INTERNAL_ERROR', 'Interní chyba serveru.');
      }
    }
  }

  private async handle(client: Client, msg: Exclude<ClientMessage, { type: 'ping' | 'auth' }>): Promise<void> {
    if (msg.type === 'subscribe') {
      const s = client.session;
      if (!s) {
        client.session = new Session(client.id, msg.position, msg.destination);
        this.send(client, { type: 'state_changed', from: null, to: 'SEARCHING' });
      } else if (s.state === 'NAVIGATING') {
        throw new InvalidTransitionError(s.state, 'restart');
      } else {
        if (s.state === 'PARKED' || s.state === 'CANCELLED') {
          // Řidič zaparkoval a teď vyráží jinam = odjezd z parkoviště.
          if (s.state === 'PARKED' && s.chosenLotId) this.reportEvent(client, s.chosenLotId, 'departure');
          this.emitTransition(client, s.apply('restart'));
          s.chosenLotId = null;
          s.recommendedLotId = null;
        }
        s.position = msg.position;
        s.destination = msg.destination;
      }
      await this.recompute(client, true);
      return;
    }

    const s = client.session;
    if (!s) {
      this.sendError(client, 'NOT_SUBSCRIBED', 'Nejdřív pošli subscribe s polohou a cílem.');
      return;
    }

    switch (msg.type) {
      case 'position_update': {
        s.position = msg.position;
        if (Date.now() - client.lastRecompute >= POSITION_RECOMPUTE_MIN_MS) await this.recompute(client);
        return;
      }
      case 'choose': {
        if (!canApply(s.state, 'choose')) throw new InvalidTransitionError(s.state, 'choose');
        if (!this.store.get(msg.lotId)) {
          this.sendError(client, 'LOT_NOT_FOUND', `Parkoviště '${msg.lotId}' neexistuje.`, { lotId: msg.lotId });
          return;
        }
        const t = s.apply('choose');
        s.chosenLotId = msg.lotId;
        s.recommendedLotId = msg.lotId; // hystereze se teď vztahuje ke zvolenému parkovišti
        this.emitTransition(client, t, { lotId: msg.lotId });
        return;
      }
      case 'parked': {
        const t = s.apply('parked');
        this.emitTransition(client, t, { lotId: s.chosenLotId });
        if (s.chosenLotId) this.reportEvent(client, s.chosenLotId, 'arrival');
        return;
      }
      case 'cancel': {
        const t = s.apply('cancel');
        this.emitTransition(client, t);
        return;
      }
    }
  }

  // ---------- doporučení ----------

  /** Přepočítá doporučení klienta a pošle je. Souběžná volání se slučují. */
  private async recompute(client: Client, force = false): Promise<void> {
    const s = client.session;
    if (!s || (s.state !== 'SEARCHING' && s.state !== 'NAVIGATING')) return;
    if (client.recomputing) {
      if (!force) return client.recomputing;
      await client.recomputing;
    }
    client.recomputing = (async () => {
      try {
        const r = await this.recommender.recommend(s);
        client.lastRecompute = Date.now();
        this.setPartnerStatus(client, r.partnerUnavailable);
        this.send(client, {
          type: 'recommendations',
          items: r.items,
          recommendedLotId: r.recommendedLotId,
          changedFrom: r.changedFrom,
          stale: r.stale,
          dataAgeSeconds: r.dataAgeSeconds,
        });
      } finally {
        client.recomputing = null;
      }
    })();
    return client.recomputing;
  }

  private setPartnerStatus(client: Client, down: boolean): void {
    if (down === client.partnerDown) return;
    client.partnerDown = down;
    const code: WarningCode = down ? 'PARTNER_UNAVAILABLE' : 'PARTNER_RECOVERED';
    this.send(client, {
      type: 'warning',
      code,
      message: down ? 'ParkData je nedostupné, zobrazuji poslední známá data.' : 'ParkData je zase dostupné.',
    });
  }

  /** Pravidelný přepočet všech aktivních relací (zároveň obnovuje data z A). */
  private async refreshAll(): Promise<void> {
    await Promise.allSettled([...this.clients].map((c) => this.recompute(c)));
  }

  private onLotChanged(lot: Lot): void {
    for (const c of this.clients) {
      const s = c.session;
      if (!s || !c.authed) continue;
      if (haversineM(s.destination, lot) <= this.cfg.search.radiusM) {
        this.send(c, {
          type: 'lot_update',
          lot: { id: lot.id, name: lot.name, occupied: lot.occupied, capacity: lot.capacity, freeSpots: lot.freeSpots },
        });
      }
      if (s.state === 'NAVIGATING' && s.chosenLotId === lot.id && lot.freeSpots <= 0) {
        const t = s.apply('lot_full', 'LOT_FULL');
        s.chosenLotId = null;
        // recommendedLotId necháváme – plné parkoviště ze seznamu vypadne a nové doporučení
        // pak přijde s changedFrom = toto parkoviště.
        this.emitTransition(c, t, { lotId: lot.id });
        this.recompute(c, true).catch((err) => this.log.error({ err }, 'Přepočet doporučení selhal'));
      } else if (haversineM(s.destination, lot) <= this.cfg.search.radiusM) {
        this.scheduleRecompute(c);
      }
    }
  }

  /** Příjezd / odjezd uživatele do ParkData přes frontu s opakováním. */
  private reportEvent(client: Client, lotId: string, type: 'arrival' | 'departure'): void {
    const eventId = this.outbox.enqueue(lotId, type);
    this.log.info({ client: client.id, lotId, type, eventId }, 'Událost zařazena k odeslání do ParkData');
  }

  private scheduleRecompute(client: Client): void {
    if (this.debounced.has(client)) return;
    this.debounced.set(
      client,
      setTimeout(() => {
        this.debounced.delete(client);
        this.recompute(client).catch((err) => this.log.error({ err }, 'Přepočet doporučení selhal'));
      }, LOT_CHANGE_DEBOUNCE_MS),
    );
  }

  // ---------- odesílání ----------

  private emitTransition(client: Client, t: Transition, extra: Record<string, unknown> = {}): void {
    this.log.info({ client: client.id, ...t }, 'Přechod stavu');
    this.send(client, { type: 'state_changed', from: t.from, to: t.to, reason: t.reason ?? null, ...extra });
  }

  private sendError(client: Client, code: ErrorCode, message: string, details: unknown = {}): void {
    this.send(client, { type: 'error', code, message, details });
  }

  private send(client: Client, msg: Record<string, unknown>): void {
    if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(msg));
  }
}
