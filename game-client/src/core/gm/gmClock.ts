import type { ClockObservation, WorldClockSnapshot } from '../../../../shared/gm/gmClock';
import type { WorldClockService } from '../scene/clock/worldClock';

type ReadClock = () => Promise<WorldClockSnapshot>;

/** One authenticated flight per account generation, suspended when the page is hidden. */
export class WorldClockSync {
  private owner: string | null = null;
  private generation = 0;
  private active = false;
  private inFlight: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private staleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly clock: WorldClockService,
    private readonly read: ReadClock,
    private readonly reportSyncing: (syncing: boolean) => void = () => undefined,
  ) {}

  private updateSyncing(): void {
    clearTimeout(this.staleTimer);
    const syncing = this.active && this.clock.syncing;
    this.reportSyncing(syncing);
    const remaining = this.clock.syncFreshForMs();
    if (this.active && remaining > 0) this.staleTimer = setTimeout(() => this.updateSyncing(), Math.ceil(remaining));
  }

  get ownerKey(): string | null {
    return this.owner === null ? null : String(this.generation);
  }

  observation(): ClockObservation | undefined {
    return this.clock.observation();
  }

  update(owner: string | null, active: boolean, immediate = false): Promise<void> {
    const changed = owner !== this.owner;
    if (changed) {
      this.owner = owner;
      this.generation += 1;
      this.inFlight = undefined;
      this.clock.resetSession();
    }
    const wasActive = this.active;
    this.active = active && owner !== null;
    this.updateSyncing();
    if (!this.active) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return Promise.resolve();
    }
    return changed || !wasActive || immediate ? this.refresh() : this.inFlight ?? Promise.resolve();
  }

  refresh(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    clearTimeout(this.timer);
    const generation = this.generation;
    let delay = 5_000;
    this.inFlight = this.read().then((snapshot) => {
      if (generation !== this.generation) return;
      if (!this.clock.accept(snapshot)) delay = 250;
      else this.updateSyncing();
    }).catch(() => {
      // Keep the authenticated anchor through temporary failures.
    }).finally(() => {
      if (generation !== this.generation) return;
      this.inFlight = undefined;
      if (this.active) this.timer = setTimeout(() => { void this.refresh(); }, delay);
    });
    return this.inFlight;
  }
}
