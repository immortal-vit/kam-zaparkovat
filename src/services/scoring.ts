// Čistá logika skóre a hystereze – žádné I/O, snadno testovatelné.

export interface ScoringWeights {
  weightFree: number;
  weightWalk: number;
  weightDrive: number;
  maxWalkMin: number;
  maxDriveMin: number;
}

export interface ScoreInput {
  probabilityFree: number; // 0..1
  walkMin: number;
  driveMin: number;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Skóre 0..1, vyšší = lepší.
 * score = wFree·P(volno) + wWalk·(1 − chůze/maxChůze) + wDrive·(1 − jízda/maxJízda)
 * Váhy se normalizují na součet 1, takže v configu stačí poměr.
 */
export function score(input: ScoreInput, w: ScoringWeights): number {
  const sum = w.weightFree + w.weightWalk + w.weightDrive;
  if (sum <= 0) throw new Error('Součet vah musí být kladný');
  const free = clamp01(input.probabilityFree);
  const walk = 1 - clamp01(input.walkMin / w.maxWalkMin);
  const drive = 1 - clamp01(input.driveMin / w.maxDriveMin);
  return (w.weightFree * free + w.weightWalk * walk + w.weightDrive * drive) / sum;
}

export interface Scored {
  lotId: string;
  score: number;
}

/**
 * Hystereze: vybere, které parkoviště doporučit jako nejlepší.
 * - bez předchozího doporučení → nejlepší podle skóre,
 * - předchozí už v seznamu není → nejlepší podle skóre,
 * - jinak se přepne jen když je nový kandidát o víc než `threshold` (např. 0,15 = 15 %) lepší.
 */
export function pickWithHysteresis<T extends Scored>(
  ranked: T[],
  currentId: string | null,
  threshold: number,
): T | null {
  if (ranked.length === 0) return null;
  const best = ranked.reduce((a, b) => (b.score > a.score ? b : a));
  if (!currentId) return best;
  const current = ranked.find((r) => r.lotId === currentId);
  if (!current) return best;
  if (best.lotId === current.lotId) return current;
  return best.score > current.score * (1 + threshold) ? best : current;
}
