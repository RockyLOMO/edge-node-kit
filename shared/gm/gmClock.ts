import { localDateTime, type ShopId } from '../clock/worldSchedule.ts';
import type { GameSettings } from './gameSettings.ts';

export type ClockMode = 'inherit' | 'run' | 'fixed';
export type ClockScope = 'real' | 'global' | 'self';
export const CLOCK_TTLS = [15, 30, 60] as const;
export const CLOCK_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface ClockState {
  readonly scopeKey: string;
  readonly revision: number;
  readonly mode: ClockMode;
  readonly anchorRealMs: number | null;
  readonly anchorWorldMs: number | null;
  readonly expiresRealMs: number | null;
}

export interface ClockObservation {
  readonly effectiveScope: ClockScope;
  readonly revision: number;
  readonly settingsRevision: number;
}

export interface WorldClockSnapshot {
  readonly serverTimeMs: number;
  readonly worldTimeMs: number;
  readonly global: ClockState;
  readonly self: ClockState | null;
  readonly effectiveScope: ClockScope;
  readonly settingsRevision: number;
  readonly settings: GameSettings;
  readonly hoursRevisions: Readonly<Record<ShopId, number>>;
  readonly driverRevision: number;
  readonly settingsUnavailable?: true;
}

export function inheritedClock(scopeKey: string, revision = 0): ClockState {
  return { scopeKey, revision, mode: 'inherit', anchorRealMs: null, anchorWorldMs: null, expiresRealMs: null };
}

export function resolveClock(realNowMs: number, global: ClockState, self: ClockState | null): { worldTimeMs: number; effectiveScope: ClockScope; revision: number } {
  // Both revisions participate so an old visit cannot regain validity when an override expires.
  const revision = global.revision + (self?.revision ?? 0);
  for (const [effectiveScope, clock] of [['self', self], ['global', global]] as const) {
    if (!clock || clock.mode === 'inherit' || clock.expiresRealMs === null || realNowMs >= clock.expiresRealMs
        || clock.anchorRealMs === null || clock.anchorWorldMs === null) continue;
    const worldTimeMs = clock.mode === 'fixed' ? clock.anchorWorldMs : clock.anchorWorldMs + (realNowMs - clock.anchorRealMs);
    return { worldTimeMs, effectiveScope, revision };
  }
  return { worldTimeMs: realNowMs, effectiveScope: 'real', revision };
}

export function observeClock(snapshot: WorldClockSnapshot, realNowMs = snapshot.serverTimeMs): ClockObservation {
  const { effectiveScope, revision } = resolveClock(realNowMs, snapshot.global, snapshot.self);
  return { effectiveScope, revision, settingsRevision: snapshot.settingsRevision };
}

/** Apply a wall time to the real sample's Shanghai day using the shared timezone projection. */
export function clockAnchorOnRealDay(realNowMs: number, time: string): number | null {
  if (!CLOCK_TIME_PATTERN.test(time)) return null;
  const real = localDateTime(realNowMs);
  const minute = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return Math.floor(realNowMs / 60_000) * 60_000 + (minute - real.minuteOfDay) * 60_000;
}
