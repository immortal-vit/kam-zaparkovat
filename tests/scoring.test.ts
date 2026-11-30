import { describe, expect, it } from 'vitest';
import { haversineM, travelMinutes } from '../src/services/geo.js';
import { pickWithHysteresis, score } from '../src/services/scoring.js';

const W = { weightFree: 0.6, weightWalk: 0.25, weightDrive: 0.15, maxWalkMin: 20, maxDriveMin: 30 };

describe('geo', () => {
  it('haversine: Václavské nám. → Staroměstské nám. je cca 1 km', () => {
    const d = haversineM({ lat: 50.0812, lon: 14.428 }, { lat: 50.0875, lon: 14.4213 });
    expect(d).toBeGreaterThan(800);
    expect(d).toBeLessThan(1000);
  });
  it('stejný bod = 0 m', () => {
    expect(haversineM({ lat: 50, lon: 14 }, { lat: 50, lon: 14 })).toBe(0);
  });
  it('1,5 km chůzí 4,5 km/h = 20 min', () => {
    expect(travelMinutes(1500, 4.5)).toBeCloseTo(20);
  });
});

describe('score', () => {
  it('ideální parkoviště (jisté místo, 0 min) = 1', () => {
    expect(score({ probabilityFree: 1, walkMin: 0, driveMin: 0 }, W)).toBeCloseTo(1);
  });
  it('plné a daleko = 0', () => {
    expect(score({ probabilityFree: 0, walkMin: 99, driveMin: 99 }, W)).toBe(0);
  });
  it('vyšší pravděpodobnost volna = vyšší skóre', () => {
    const a = score({ probabilityFree: 0.9, walkMin: 5, driveMin: 10 }, W);
    const b = score({ probabilityFree: 0.3, walkMin: 5, driveMin: 10 }, W);
    expect(a).toBeGreaterThan(b);
  });
  it('kratší chůze = vyšší skóre', () => {
    const a = score({ probabilityFree: 0.8, walkMin: 2, driveMin: 10 }, W);
    const b = score({ probabilityFree: 0.8, walkMin: 12, driveMin: 10 }, W);
    expect(a).toBeGreaterThan(b);
  });
  it('váhy se normalizují (stejný poměr = stejné skóre)', () => {
    const input = { probabilityFree: 0.7, walkMin: 6, driveMin: 8 };
    const doubled = { ...W, weightFree: 1.2, weightWalk: 0.5, weightDrive: 0.3 };
    expect(score(input, doubled)).toBeCloseTo(score(input, W));
  });
  it('pravděpodobnost mimo 0..1 se ořízne', () => {
    expect(score({ probabilityFree: 5, walkMin: 0, driveMin: 0 }, W)).toBeCloseTo(1);
  });
  it('nulové váhy = chyba', () => {
    expect(() => score({ probabilityFree: 1, walkMin: 0, driveMin: 0 }, { ...W, weightFree: 0, weightWalk: 0, weightDrive: 0 })).toThrow();
  });
});

describe('hystereze', () => {
  const r = (lotId: string, s: number) => ({ lotId, score: s });

  it('bez předchozího doporučení vybere nejlepší', () => {
    expect(pickWithHysteresis([r('a', 0.5), r('b', 0.7)], null, 0.15)?.lotId).toBe('b');
  });
  it('prázdný seznam = null', () => {
    expect(pickWithHysteresis([], 'a', 0.15)).toBeNull();
  });
  it('nový lepší o méně než 15 % → drží původní', () => {
    // 0.68 / 0.60 = +13 %
    expect(pickWithHysteresis([r('a', 0.6), r('b', 0.68)], 'a', 0.15)?.lotId).toBe('a');
  });
  it('přesně o 15 % → ještě drží (musí být VÍC než 15 %)', () => {
    expect(pickWithHysteresis([r('a', 0.6), r('b', 0.69)], 'a', 0.15)?.lotId).toBe('a');
  });
  it('nový lepší o víc než 15 % → přepne', () => {
    // 0.70 / 0.60 = +16,7 %
    expect(pickWithHysteresis([r('a', 0.6), r('b', 0.7)], 'a', 0.15)?.lotId).toBe('b');
  });
  it('původní zmizel ze seznamu → vezme nejlepší', () => {
    expect(pickWithHysteresis([r('b', 0.4), r('c', 0.5)], 'a', 0.15)?.lotId).toBe('c');
  });
  it('původní je pořád nejlepší → zůstane', () => {
    expect(pickWithHysteresis([r('a', 0.8), r('b', 0.5)], 'a', 0.15)?.lotId).toBe('a');
  });
});
