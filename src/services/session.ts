// Stavový automat relace řidiče.
//   SEARCHING (HLEDÁ) → NAVIGATING (NAVIGUJE) → PARKED (ZAPARKOVÁNO)
//   SEARCHING | NAVIGATING → CANCELLED (ZRUŠENO)
//   NAVIGATING → SEARCHING, když se zvolené parkoviště zaplní

import type { LatLon } from '../domain/types.js';

export type SessionState = 'SEARCHING' | 'NAVIGATING' | 'PARKED' | 'CANCELLED';

export type SessionEvent = 'choose' | 'parked' | 'cancel' | 'lot_full' | 'restart';

const TRANSITIONS: Record<SessionState, Partial<Record<SessionEvent, SessionState>>> = {
  SEARCHING: { choose: 'NAVIGATING', cancel: 'CANCELLED' },
  NAVIGATING: { choose: 'NAVIGATING', parked: 'PARKED', cancel: 'CANCELLED', lot_full: 'SEARCHING' },
  PARKED: { restart: 'SEARCHING' },
  CANCELLED: { restart: 'SEARCHING' },
};

export class InvalidTransitionError extends Error {
  constructor(public readonly from: SessionState, public readonly event: SessionEvent) {
    super(`Akce "${event}" není ve stavu ${from} povolená.`);
  }
}

export function nextState(from: SessionState, event: SessionEvent): SessionState {
  const to = TRANSITIONS[from][event];
  if (!to) throw new InvalidTransitionError(from, event);
  return to;
}

export function canApply(from: SessionState, event: SessionEvent): boolean {
  return TRANSITIONS[from][event] !== undefined;
}

export interface Transition {
  from: SessionState;
  to: SessionState;
  reason?: string;
}

/** Data jedné relace (jeden připojený řidič). */
export class Session {
  state: SessionState = 'SEARCHING';
  position: LatLon;
  destination: LatLon;
  /** Aktuálně doporučené parkoviště (pro hysterezi). */
  recommendedLotId: string | null = null;
  /** Parkoviště, ke kterému řidič jede / kde stojí. */
  chosenLotId: string | null = null;

  constructor(public readonly id: string, position: LatLon, destination: LatLon) {
    this.position = position;
    this.destination = destination;
  }

  apply(event: SessionEvent, reason?: string): Transition {
    const from = this.state;
    this.state = nextState(from, event);
    return { from, to: this.state, reason };
  }
}
