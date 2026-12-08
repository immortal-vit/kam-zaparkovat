// Udržuje LotStore v aktuálním stavu podle ParkData:
//  1. při startu načte všechna parkoviště (GET /lots),
//  2. zaregistruje se k webhookům (POST /webhooks) a opakuje to, dokud A nenaběhne,
//  3. změny přijímá webhookem (onWebhook),
//  4. když 60 s nepřijde žádný webhook, přepne na polling GET /lots (a zkouší se znovu registrovat,
//     kdyby nás A mezitím označilo jako inactive),
//  5. průběžně kontroluje GET /health, aby se výpadek A poznal rychle.

import type { Config } from '../config.js';
import {
  ParkDataBusyError,
  ParkDataRequestError,
  ParkDataUnavailableError,
  type ParkDataApi,
} from '../clients/parkdata.js';
import type { LotStore, OccupancyUpdate } from './lotStore.js';

type Logger = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void; debug: (o: unknown, m?: string) => void };

export type SyncMode = 'webhooks' | 'polling';

export const WEBHOOK_PATH = '/hooks/parkdata';

export class LotSync {
  private timer?: NodeJS.Timeout;
  private subscriptionId: string | null = null;
  private lastWebhookAt = 0;
  private lastPollAt = 0;
  private lastRegisterAttemptAt = 0;
  private lastHealthAt = 0;
  private startedAt = 0;
  private busy = false;
  private _mode: SyncMode = 'webhooks';

  constructor(
    private readonly api: ParkDataApi,
    private readonly store: LotStore,
    private readonly cfg: Config,
    private readonly log: Logger,
  ) {}

  get mode(): SyncMode {
    return this._mode;
  }

  get registered(): boolean {
    return this.subscriptionId !== null;
  }

  /** Spustit až ve chvíli, kdy server poslouchá – A při registraci hned posílá ping. */
  async start(): Promise<void> {
    this.startedAt = Date.now();
    await this.refreshAll('start');
    await this.tryRegister();
    this.timer = setInterval(() => void this.tick(), this.cfg.sync.tickMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Volá se z POST /hooks/parkdata po ověření podpisu a deduplikaci. */
  onWebhook(payload: unknown): void {
    const p = payload as Partial<OccupancyUpdate> & { event?: string };
    if (p?.event !== 'lot.occupancy_changed') return;
    this.lastWebhookAt = Date.now();
    if (this._mode === 'polling') this.setMode('webhooks');
    if (typeof p.lotId !== 'string' || typeof p.occupied !== 'number' || typeof p.capacity !== 'number') {
      this.log.warn({ payload }, 'Webhook má neočekávaný tvar, ignoruji');
      return;
    }
    const result = this.store.applyUpdate({
      lotId: p.lotId,
      occupied: p.occupied,
      capacity: p.capacity,
      freeSpots: typeof p.freeSpots === 'number' ? p.freeSpots : p.capacity - p.occupied,
      timestamp: String(p.timestamp ?? ''),
    });
    this.log.debug({ lotId: p.lotId, occupied: p.occupied, result }, 'Webhook zpracován');
    if (result === 'unknown_lot') void this.refreshAll('neznámé parkoviště z webhooku');
  }

  /** Jeden krok plánovače (každou sekundu). */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = Date.now();
      const s = this.cfg.sync;

      if (now - this.lastHealthAt >= s.healthIntervalMs) {
        this.lastHealthAt = now;
        await this.api.health(); // výsledek se promítne do api.available
      }

      if (!this.registered && now - this.lastRegisterAttemptAt >= s.registerRetryMs) {
        await this.tryRegister();
      }
      if (this.store.size === 0 && now - this.lastPollAt >= s.registerRetryMs) {
        await this.refreshAll('zatím nemáme data');
      }

      const silentSince = Math.max(this.lastWebhookAt, this.startedAt);
      if (now - silentSince >= s.webhookFallbackMs) {
        if (this._mode !== 'polling') this.setMode('polling');
        if (now - this.lastPollAt >= s.pollIntervalMs) await this.refreshAll('polling');
        if (now - this.lastRegisterAttemptAt >= s.reRegisterMs) await this.tryRegister();
      }
    } finally {
      this.busy = false;
    }
  }

  /** Načte všechna parkoviště z A. */
  async refreshAll(reason: string): Promise<boolean> {
    this.lastPollAt = Date.now();
    try {
      const lots = await this.api.getLots();
      this.store.upsertMany(lots);
      this.log.debug({ reason, count: lots.length }, 'Parkoviště načtena z ParkData');
      return true;
    } catch (err) {
      if (!(err instanceof ParkDataUnavailableError || err instanceof ParkDataBusyError)) throw err;
      this.log.debug({ reason, err: err.message }, 'Načtení parkovišť se nepovedlo');
      return false;
    }
  }

  private async tryRegister(): Promise<void> {
    this.lastRegisterAttemptAt = Date.now();
    const url = this.cfg.publicUrl + WEBHOOK_PATH;
    try {
      const sub = await this.api.registerWebhook(url);
      if (this.subscriptionId !== sub.id) this.log.info({ id: sub.id, url }, 'Zaregistrováno k webhookům ParkData');
      this.subscriptionId = sub.id;
    } catch (err) {
      if (err instanceof ParkDataRequestError) {
        // Typicky 422 WEBHOOK_UNREACHABLE: A se na nás nedovolá (špatné PUBLIC_URL nebo síť).
        this.log.warn({ url, code: err.code, msg: err.message }, 'ParkData registraci webhooku odmítlo');
      } else if (err instanceof ParkDataUnavailableError || err instanceof ParkDataBusyError) {
        this.log.debug({ err: err.message }, 'Registrace webhooku zatím nejde, zkusím znovu');
      } else {
        throw err;
      }
    }
  }

  private setMode(mode: SyncMode) {
    this._mode = mode;
    this.log.info(
      { mode },
      mode === 'polling'
        ? `Žádný webhook ${Math.round(this.cfg.sync.webhookFallbackMs / 1000)} s, přepínám na polling GET /lots`
        : 'Webhooky zase chodí, polling vypínám',
    );
  }
}
