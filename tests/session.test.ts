import { describe, expect, it } from 'vitest';
import { InvalidTransitionError, Session, nextState } from '../src/services/session.js';
import { parseClientMessage } from '../src/ws/protocol.js';

const P = { lat: 50.08, lon: 14.42 };

describe('stavový automat', () => {
  it('běžná relace: SEARCHING → NAVIGATING → PARKED', () => {
    const s = new Session('x', P, P);
    expect(s.state).toBe('SEARCHING');
    expect(s.apply('choose')).toEqual({ from: 'SEARCHING', to: 'NAVIGATING', reason: undefined });
    expect(s.apply('parked').to).toBe('PARKED');
  });
  it('zrušení ze SEARCHING i NAVIGATING', () => {
    expect(nextState('SEARCHING', 'cancel')).toBe('CANCELLED');
    expect(nextState('NAVIGATING', 'cancel')).toBe('CANCELLED');
  });
  it('zaplnění zvoleného parkoviště vrací do SEARCHING', () => {
    expect(nextState('NAVIGATING', 'lot_full')).toBe('SEARCHING');
  });
  it('změna volby během navigace je povolená', () => {
    expect(nextState('NAVIGATING', 'choose')).toBe('NAVIGATING');
  });
  it('parked ve stavu SEARCHING = INVALID_STATE', () => {
    expect(() => nextState('SEARCHING', 'parked')).toThrow(InvalidTransitionError);
  });
  it('z PARKED a CANCELLED jde jen restart', () => {
    for (const st of ['PARKED', 'CANCELLED'] as const) {
      expect(() => nextState(st, 'choose')).toThrow(InvalidTransitionError);
      expect(() => nextState(st, 'cancel')).toThrow(InvalidTransitionError);
      expect(nextState(st, 'restart')).toBe('SEARCHING');
    }
  });
  it('neúspěšný přechod nezmění stav', () => {
    const s = new Session('x', P, P);
    expect(() => s.apply('parked')).toThrow();
    expect(s.state).toBe('SEARCHING');
  });
});

describe('validace zpráv', () => {
  it('platný subscribe', () => {
    const r = parseClientMessage(JSON.stringify({ type: 'subscribe', position: P, destination: P }));
    expect(r.ok).toBe(true);
  });
  it('nevalidní JSON', () => {
    expect(parseClientMessage('{nope')).toMatchObject({ ok: false, code: 'INVALID_JSON' });
  });
  it('neznámý typ', () => {
    expect(parseClientMessage('{"type":"fly"}')).toMatchObject({ ok: false, code: 'UNKNOWN_TYPE' });
  });
  it('lat mimo rozsah', () => {
    const r = parseClientMessage(JSON.stringify({ type: 'position_update', position: { lat: 91, lon: 14 } }));
    expect(r).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
  });
  it('choose bez lotId', () => {
    expect(parseClientMessage('{"type":"choose"}')).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
  });
});
