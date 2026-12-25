import type { CLOCK_TTLS, ClockMode, ClockState, WorldClockSnapshot } from './gmClock.ts';
import type { GAME_SETTINGS_CONSTRAINTS, GameSettings } from './gameSettings.ts';

export type GmRole = 'viewer' | 'operator' | 'admin';
export type GmScope = 'self' | 'global';

export const GM_CONFIRMATION = '全服';

export interface GmOverview extends WorldClockSnapshot {
  userId: string;
  role: GmRole;
  canWriteSelf: boolean;
  canWriteGlobal: boolean;
}

interface GmWriteBase {
  requestId: string;
  expectedRevision: number;
  reason: string;
  confirmation: string;
}

export interface GmClockWrite extends GmWriteBase {
  scope: GmScope;
  expectedLocalDate: string;
  mode: ClockMode;
  time: string | null;
  ttlMinutes: (typeof CLOCK_TTLS)[number] | null;
}

export interface GmSettingsWrite extends GmWriteBase {
  schemaVersion: 1;
  values: GameSettings;
}

export interface GmSettingsView {
  role: GmRole;
  revision: number;
  values: GameSettings;
  defaults: GameSettings;
  schemaVersion: 1;
  constraints: typeof GAME_SETTINGS_CONSTRAINTS;
}

export interface GmWriteReceipt {
  operationId: number;
  revision: number;
  expiresRealMs: number | null;
  overview: GmOverview;
}

interface GmAuditCommon {
  id: number;
  actorId: string;
  requestId: string;
  scopeKey: string;
  committedRealMs: number;
  reason: string;
}

export type GmAuditClock = ClockState & { worldTimeMs: number };
export interface GmAuditSettings { revision: number; values: GameSettings }
export type GmAuditEntry = GmAuditCommon & (
  | { kind: 'clock'; before: GmAuditClock; after: GmAuditClock; naturallyExpired: boolean }
  | { kind: 'settings'; before: GmAuditSettings; after: GmAuditSettings }
);

export interface GmAuditPage {
  items: GmAuditEntry[];
  nextBeforeId: number | null;
}
