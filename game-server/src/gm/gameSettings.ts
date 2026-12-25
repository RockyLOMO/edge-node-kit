import { SHOP_IDS, type ShopId } from '../../../shared/clock/worldSchedule.ts';
import { DEFAULT_GAME_SETTINGS, hasKeys, validateStoredGameSettings, type GameSettings } from '../../../shared/gm/gameSettings.ts';
import type { Db } from '../db.ts';
import { AppError } from '../errors.ts';

export interface SettingsRow {
  schema_version: number;
  revision: number;
  values_json: string;
  venue_revisions_json: string;
  driver_revision: number;
}

export interface SettingsState {
  revision: number;
  values: GameSettings;
  hoursRevisions: Readonly<Record<ShopId, number>>;
  driverRevision: number;
}

const defaultHoursRevisions: Readonly<Record<ShopId, number>> = Object.freeze(
  Object.fromEntries(SHOP_IDS.map(shop => [shop, 0])) as Record<ShopId, number>,
);
const STORED_OPTIONAL_SHOPS = ['boutique'] as const;
const STORED_REQUIRED_SHOPS = SHOP_IDS.filter(shop => !(STORED_OPTIONAL_SHOPS as readonly string[]).includes(shop));

const defaultSettings: SettingsState = {
  revision: 0,
  values: DEFAULT_GAME_SETTINGS,
  hoursRevisions: defaultHoursRevisions,
  driverRevision: 0,
};

export const settingsUnavailable = (): AppError => new AppError('TEMPORARY_UNAVAILABLE', 503, '营业规则暂时不可用，请稍后重试');

export class SettingsStore {
  private valid: SettingsState | undefined;
  private lastRow: SettingsRow | undefined;
  private warned = false;
  private readonly db: Db;
  private readonly warn: () => void;
  constructor(db: Db, warn: () => void) {
    this.db = db;
    this.warn = warn;
  }

  read(row: SettingsRow | undefined): SettingsState & { settingsUnavailable?: true } {
    if (!row) return defaultSettings;
    if (this.valid && row.schema_version === 1 && this.lastRow?.revision === row.revision && this.lastRow.values_json === row.values_json
        && this.lastRow.venue_revisions_json === row.venue_revisions_json && this.lastRow.driver_revision === row.driver_revision) {
      return this.valid;
    }
    this.lastRow = undefined;
    try {
      const values = validateStoredGameSettings(JSON.parse(row.values_json));
      const storedRevisions: unknown = JSON.parse(row.venue_revisions_json);
      const validRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= row.revision;
      if (row.schema_version === 1 && values && hasKeys(storedRevisions, STORED_REQUIRED_SHOPS, STORED_OPTIONAL_SHOPS) && validRevision(row.driver_revision)) {
        const hoursRevisions = {} as Record<ShopId, number>;
        let revisionsValid = true;
        for (const shop of SHOP_IDS) {
          const revision = Object.hasOwn(storedRevisions, shop) ? storedRevisions[shop] : 0;
          if (!validRevision(revision)) { revisionsValid = false; break; }
          hoursRevisions[shop] = revision;
        }
        if (revisionsValid) {
          this.valid = { revision: row.revision, values, hoursRevisions, driverRevision: row.driver_revision };
          this.lastRow = row;
          this.warned = false;
          return this.valid;
        }
      }
    } catch { /* Keep the last known valid snapshot. */ }
    if (!this.warned) this.warn();
    this.warned = true;
    return this.valid ?? { ...defaultSettings, revision: row.revision, settingsUnavailable: true };
  }

  current(): SettingsState & { corrupt?: true; settingsUnavailable?: true } {
    const row = this.db.raw.prepare('SELECT schema_version, revision, values_json, venue_revisions_json, driver_revision FROM game_settings WHERE id = 1').get() as SettingsRow | undefined;
    const state = this.read(row);
    return row && !this.lastRow ? { ...state, revision: row.revision, corrupt: true } : state;
  }

  write(previous: SettingsState, values: GameSettings, actor: string, now: number): SettingsState {
    const revision = previous.revision + 1;
    const hoursRevisions = { ...previous.hoursRevisions };
    for (const shop of SHOP_IDS) {
      const before = previous.values.hours[shop];
      const after = values.hours[shop];
      if (before.openMinute !== after.openMinute || before.closeMinute !== after.closeMinute) hoursRevisions[shop] = revision;
    }
    const driverRevision = hoursRevisions.bus_company === revision || previous.values.driver.cutoff !== values.driver.cutoff ? revision : previous.driverRevision;
    const result = this.db.raw.prepare(`
      INSERT INTO game_settings (id, revision, schema_version, values_json, venue_revisions_json, driver_revision, updated_by, updated_real_ms)
      VALUES (1, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, schema_version=excluded.schema_version, values_json=excluded.values_json,
        venue_revisions_json=excluded.venue_revisions_json, driver_revision=excluded.driver_revision, updated_by=excluded.updated_by,
        updated_real_ms=excluded.updated_real_ms WHERE game_settings.revision = ?
    `).run(revision, JSON.stringify(values), JSON.stringify(hoursRevisions), driverRevision, actor, now, previous.revision);
    if (result.changes !== 1) throw new AppError('GM_CONFLICT', 409, '设置版本已改变，请重新确认');
    return { revision, values, hoursRevisions, driverRevision };
  }
}
