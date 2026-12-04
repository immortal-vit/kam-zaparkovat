// Poslední známý stav parkovišť. Plní se z GET /lots (start a náhradní polling) a z webhooků A.
// Slouží jako zdroj dat pro doporučení i jako cache pro náhradní režim, když A neběží.

import { EventEmitter } from 'node:events';
import type { LatLon, Lot } from '../domain/types.js';
import { haversineM } from './geo.js';

export interface LotStoreEvents {
  changed: [lot: Lot, previous: Lot | undefined];
}

export interface OccupancyUpdate {
  lotId: string;
  occupied: number;
  capacity: number;
  freeSpots: number;
  /** Čas události v A (UTC ISO). Podle něj se zahazují starší zprávy. */
  timestamp: string;
}

export type ApplyResult = 'applied' | 'unchanged' | 'outdated' | 'unknown_lot';

export class LotStore extends EventEmitter<LotStoreEvents> {
  private lots = new Map<string, Lot>();
  /** Čas poslední použité webhook zprávy pro každé parkoviště. */
  private lastEventTs = new Map<string, number>();
  private lastUpdateMs = 0;

  /** Celý stav parkoviště (z GET /lots). */
  upsert(lot: Lot): void {
    const prev = this.lots.get(lot.id);
    this.lots.set(lot.id, lot);
    this.lastUpdateMs = Date.now();
    // První načtení není „změna“ – klient ta data dostane v recommendations.
    if (prev && (prev.occupied !== lot.occupied || prev.capacity !== lot.capacity)) {
      this.emit('changed', lot, prev);
    }
  }

  upsertMany(lots: Lot[]): void {
    for (const l of lots) this.upsert(l);
  }

  /**
   * Změna obsazenosti z webhooku. Webhooky nemají zaručené pořadí, takže starší zprávu,
   * než jakou už jsme u parkoviště použili, ignorujeme.
   */
  applyUpdate(u: OccupancyUpdate): ApplyResult {
    const prev = this.lots.get(u.lotId);
    if (!prev) return 'unknown_lot';
    const ts = Date.parse(u.timestamp);
    const last = this.lastEventTs.get(u.lotId);
    if (Number.isFinite(ts) && last !== undefined && ts < last) return 'outdated';
    if (Number.isFinite(ts)) this.lastEventTs.set(u.lotId, ts);
    this.lastUpdateMs = Date.now();
    if (prev.occupied === u.occupied && prev.capacity === u.capacity) return 'unchanged';
    const lot: Lot = { ...prev, occupied: u.occupied, capacity: u.capacity, freeSpots: u.freeSpots };
    this.lots.set(lot.id, lot);
    this.emit('changed', lot, prev);
    return 'applied';
  }

  get(id: string): Lot | undefined {
    return this.lots.get(id);
  }

  near(center: LatLon, radiusM: number): Lot[] {
    return [...this.lots.values()].filter((l) => haversineM(center, l) <= radiusM);
  }

  all(): Lot[] {
    return [...this.lots.values()];
  }

  get size(): number {
    return this.lots.size;
  }

  /** Stáří dat v sekundách (Infinity, když nic nemáme). */
  ageSeconds(): number {
    return this.lastUpdateMs ? (Date.now() - this.lastUpdateMs) / 1000 : Infinity;
  }
}
