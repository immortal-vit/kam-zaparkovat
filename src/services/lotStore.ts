// Poslední známý stav parkovišť. Plní se z GET /lots (polling) a později i z webhooků A.
// Slouží jako cache pro náhradní režim, když A neběží.

import { EventEmitter } from 'node:events';
import type { LatLon, Lot } from '../domain/types.js';
import { haversineM } from './geo.js';

export interface LotStoreEvents {
  changed: [lot: Lot, previous: Lot | undefined];
}

export class LotStore extends EventEmitter<LotStoreEvents> {
  private lots = new Map<string, Lot>();
  private lastUpdateMs = 0;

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

  get(id: string): Lot | undefined {
    return this.lots.get(id);
  }

  near(center: LatLon, radiusM: number): Lot[] {
    return [...this.lots.values()].filter((l) => haversineM(center, l) <= radiusM);
  }

  all(): Lot[] {
    return [...this.lots.values()];
  }

  /** Stáří dat v sekundách (Infinity, když nic nemáme). */
  ageSeconds(): number {
    return this.lastUpdateMs ? (Date.now() - this.lastUpdateMs) / 1000 : Infinity;
  }
}
