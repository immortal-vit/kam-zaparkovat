// Výpočet doporučení pro jednu relaci: vezme parkoviště v okolí cíle z LotStore (drží ho aktuální LotSync),
// zeptá se A na předpověď na čas příjezdu, spočítá skóre, seřadí a použije hysterezi.
// Když A neběží, vrací poslední známá data se stale=true a řadí jen podle vzdálenosti.

import type { Config } from '../config.js';
import type { Lot, Recommendation } from '../domain/types.js';
import { ParkDataBusyError, ParkDataUnavailableError, type ParkDataApi } from '../clients/parkdata.js';
import { haversineM, travelMinutes } from './geo.js';
import type { LotStore } from './lotStore.js';
import { pickWithHysteresis, score } from './scoring.js';
import type { Session } from './session.js';

export interface RecommendationResult {
  items: Recommendation[];
  stale: boolean;
  /** Stáří dat v sekundách při stale (jinak 0). */
  dataAgeSeconds: number;
  recommendedLotId: string | null;
  /** Předchozí doporučené parkoviště, pokud se doporučení změnilo. */
  changedFrom: string | null;
  partnerUnavailable: boolean;
}

const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

export class Recommender {
  constructor(
    private readonly api: ParkDataApi,
    private readonly store: LotStore,
    private readonly cfg: Config,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async recommend(session: Session): Promise<RecommendationResult> {
    const { radiusM, maxResults } = this.cfg.search;
    let lots = this.store.near(session.destination, radiusM);
    if (lots.length === 0 && this.api.available) {
      // Store je prázdný (např. hned po startu) – zkusíme se A zeptat přímo.
      try {
        this.store.upsertMany(await this.api.getLots({ center: session.destination, radiusM }));
        lots = this.store.near(session.destination, radiusM);
      } catch (err) {
        if (!(err instanceof ParkDataUnavailableError || err instanceof ParkDataBusyError)) throw err;
      }
    }
    const stale = !this.api.available;

    let items = await Promise.all(lots.map((lot) => this.evaluate(session, lot, stale)));
    if (stale) {
      // Náhradní režim: bez předpovědí řadíme jen podle vzdálenosti k cíli.
      items = items.filter((i) => i.freeSpotsNow > 0).sort((a, b) => a.walkDistanceM - b.walkDistanceM);
    } else {
      // Plné parkoviště nedoporučujeme, i kdyby předpověď slibovala uvolnění.
      items = items.filter((i) => i.freeSpotsNow > 0 && i.probabilityFree > 0).sort((a, b) => b.score - a.score);
    }
    const previous = session.recommendedLotId;
    const pick = stale ? items[0] ?? null : pickWithHysteresis(items, previous, this.cfg.scoring.hysteresis);
    if (pick) {
      // Doporučené parkoviště dáme na první místo, zbytek nechá pořadí podle skóre.
      items = [pick, ...items.filter((i) => i.lotId !== pick.lotId)];
    }
    items = items.slice(0, maxResults);
    session.recommendedLotId = pick?.lotId ?? null;

    return {
      items,
      stale,
      dataAgeSeconds: stale ? Math.round(this.store.ageSeconds()) : 0,
      recommendedLotId: session.recommendedLotId,
      changedFrom: previous && previous !== session.recommendedLotId ? previous : null,
      partnerUnavailable: stale,
    };
  }

  private async evaluate(session: Session, lot: Lot, stale: boolean): Promise<Recommendation> {
    const s = this.cfg.scoring;
    const driveDistanceM = haversineM(session.position, lot);
    const walkDistanceM = haversineM(lot, session.destination);
    const driveMin = travelMinutes(driveDistanceM, s.carSpeedKmh);
    const walkMin = travelMinutes(walkDistanceM, s.walkSpeedKmh);
    const arrival = new Date(this.now().getTime() + driveMin * 60_000);

    let predictedFree = lot.freeSpots;
    let probabilityFree = lot.freeSpots > 0 ? 1 : 0;
    let lowConfidence = true;
    if (!stale) {
      try {
        const f = await this.api.getForecast(lot.id, arrival);
        predictedFree = f.predictedFree;
        probabilityFree = f.probabilityFree;
        lowConfidence = Boolean(f.lowConfidence);
      } catch (err) {
        if (!(err instanceof ParkDataUnavailableError || err instanceof ParkDataBusyError)) throw err;
        // Předpověď se nepovedla (výpadek / limit) – použijeme aktuální stav, ale s nízkou důvěrou.
      }
    }

    return {
      lotId: lot.id,
      name: lot.name,
      lat: lot.lat,
      lon: lot.lon,
      capacity: lot.capacity,
      freeSpotsNow: lot.freeSpots,
      predictedFree: Math.max(0, Math.round(predictedFree)),
      probabilityFree: round(probabilityFree, 2),
      lowConfidence,
      driveDistanceM: Math.round(driveDistanceM),
      walkDistanceM: Math.round(walkDistanceM),
      driveMin: round(driveMin),
      walkMin: round(walkMin),
      arrivalAt: arrival.toISOString(),
      score: round(score({ probabilityFree, walkMin, driveMin }, s), 3),
    };
  }

  /** Je zvolené parkoviště „plné“ (podle aktuálních dat)? */
  isLotFull(lotId: string): boolean {
    const lot = this.store.get(lotId);
    return lot ? lot.freeSpots <= 0 : false;
  }
}
