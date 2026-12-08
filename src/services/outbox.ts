// Události B → A (příjezd / odjezd uživatele). Každá dostane vlastní eventId hned při vzniku
// a při selhání se posílá znovu se STEJNÝM eventId, takže ji A započítá jen jednou.
// Neodeslané události se ukládají do souboru, aby přežily restart B.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ParkDataBusyError,
  ParkDataRequestError,
  ParkDataUnavailableError,
  type ParkDataApi,
  type ParkDataEvent,
} from '../clients/parkdata.js';

type Logger = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };

export interface OutboxItem {
  lotId: string;
  event: ParkDataEvent;
  attempts: number;
  nextAttemptAt: number;
}

export class Outbox {
  private items: OutboxItem[] = [];
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(
    private readonly api: ParkDataApi,
    private readonly log: Logger,
    private readonly opts: { file: string; maxBackoffMs: number; tickMs?: number },
  ) {
    this.load();
  }

  start(): void {
    this.timer = setInterval(() => void this.flush(), this.opts.tickMs ?? 1000);
    void this.flush();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  get pending(): readonly OutboxItem[] {
    return this.items;
  }

  /** Zařadí událost a hned ji zkusí odeslat. Vrací eventId. */
  enqueue(lotId: string, type: ParkDataEvent['type']): string {
    const event: ParkDataEvent = {
      eventId: `b-${randomUUID()}`,
      type,
      timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      source: 'kam-zaparkovat',
    };
    this.items.push({ lotId, event, attempts: 0, nextAttemptAt: 0 });
    this.save();
    void this.flush();
    return event.eventId;
  }

  /** Pošle všechny události, na které už je čas. */
  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const now = Date.now();
      for (const item of [...this.items]) {
        if (item.nextAttemptAt > now) continue;
        const done = await this.send(item);
        if (done) this.items = this.items.filter((i) => i !== item);
        else if (this.isBlocked) break; // A neběží / limit – zbytek nemá smysl zkoušet teď
      }
      this.save();
    } finally {
      this.flushing = false;
    }
  }

  private isBlocked = false;

  /** true = hotovo (odesláno nebo definitivně odmítnuto), false = zkusit později. */
  private async send(item: OutboxItem): Promise<boolean> {
    const { lotId, event } = item;
    item.attempts++;
    try {
      await this.api.postEvent(lotId, event);
      this.isBlocked = false;
      this.log.info({ lotId, eventId: event.eventId, type: event.type, attempts: item.attempts }, 'Událost odeslána do ParkData');
      return true;
    } catch (err) {
      if (err instanceof ParkDataRequestError) {
        // 4xx: A běží, ale událost nikdy nepřijme (např. CAPACITY_EXCEEDED, LOT_NOT_FOUND) – nemá smysl opakovat.
        this.isBlocked = false;
        this.log.warn({ lotId, eventId: event.eventId, code: err.code }, 'ParkData událost odmítlo, zahazuji');
        return true;
      }
      if (err instanceof ParkDataUnavailableError || err instanceof ParkDataBusyError) {
        this.isBlocked = true;
        const backoff = Math.min(this.opts.maxBackoffMs, 1000 * 2 ** (item.attempts - 1));
        item.nextAttemptAt = Date.now() + backoff;
        this.log.warn(
          { lotId, eventId: event.eventId, attempts: item.attempts, retryInMs: backoff, err: err.message },
          'Událost se nepodařilo odeslat, zkusím znovu se stejným eventId',
        );
        return false;
      }
      this.log.error({ err }, 'Neočekávaná chyba při odesílání události');
      return true;
    }
  }

  private load(): void {
    if (!this.opts.file) return;
    try {
      const data = JSON.parse(readFileSync(this.opts.file, 'utf8'));
      if (Array.isArray(data)) this.items = data.map((i: OutboxItem) => ({ ...i, nextAttemptAt: 0 }));
      if (this.items.length) this.log.info({ count: this.items.length }, 'Načteny neodeslané události z minula');
    } catch {
      // soubor neexistuje nebo je poškozený – začínáme s prázdnou frontou
    }
  }

  private save(): void {
    if (!this.opts.file) return;
    try {
      mkdirSync(dirname(this.opts.file), { recursive: true });
      const tmp = this.opts.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(this.items, null, 2));
      renameSync(tmp, this.opts.file);
    } catch (err) {
      this.log.warn({ err: String(err) }, 'Frontu událostí se nepodařilo uložit');
    }
  }
}
