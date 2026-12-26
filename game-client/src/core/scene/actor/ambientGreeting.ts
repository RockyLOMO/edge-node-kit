/** Session history is independent of a mounted map. All times are visible milliseconds. */
export interface GreetingCandidate {
  readonly id: string;
  readonly group: string;
  readonly distance: number;
  readonly relevant: boolean;
  readonly facingPlayer: boolean;
  readonly eligible: boolean;
}

export interface GreetingHistory {
  readonly spoken: number[];
  readonly residents: Map<string, number>;
  readonly groups: Map<string, number>;
}

export const newGreetingHistory = (): GreetingHistory => ({ spoken: [], residents: new Map(), groups: new Map() });

export function greetingAvailable(history: GreetingHistory, now: number, candidate: GreetingCandidate): boolean {
  while (history.spoken.length && now - history.spoken[0] >= 300_000) history.spoken.shift();
  return history.spoken.length < 4
    && now - (history.spoken.at(-1) ?? -Infinity) >= 45_000
    && now - (history.residents.get(candidate.id) ?? -Infinity) >= 180_000
    && now - (history.groups.get(candidate.group) ?? -Infinity) >= 90_000;
}

/** Broad sampling belongs to the actor layer. Each candidate is examined once per sample.
 * Keep near-but-hidden actors in the input with eligible=false so panning can't greet them. */
export class AmbientGreetings {
  private readonly near = new Map<string, { since: number; consumed: boolean }>();
  constructor(readonly history: GreetingHistory, private readonly enteredAt: number) {}

  /** A real conversation has already satisfied the dwell condition. */
  parting(id: string, now: number): void {
    this.near.set(id, { since: now - 400, consumed: false });
  }

  choose<T extends GreetingCandidate>(now: number, candidates: readonly T[], blocked: boolean, walking = false): T | null {
    const present = new Set<string>();
    let winner: T | null = null;
    for (const c of candidates) {
      if (!Number.isFinite(c.distance) || c.distance > 112) continue;
      present.add(c.id);
      let contact = this.near.get(c.id);
      if (!contact) {
        contact = { since: now, consumed: false };
        this.near.set(c.id, contact);
      }
      if (contact.consumed) continue;
      if (c.distance > 76 || walking && !blocked) {
        contact.since = Infinity;
        continue;
      }
      // An explicit interaction or an ineligible pass consumes this encounter.
      if (blocked || !c.eligible) {
        contact.consumed = true;
        continue;
      }
      if (!Number.isFinite(contact.since)) contact.since = now;
      if (now - this.enteredAt < 3000 || now - contact.since < 400) continue;
      contact.consumed = true;
      if (!greetingAvailable(this.history, now, c)) continue;
      if (!winner || compareCandidates(c, winner) < 0) winner = c;
    }
    for (const id of this.near.keys()) if (!present.has(id)) this.near.delete(id);
    if (winner) for (const entry of this.near.values()) entry.consumed = true;
    return winner;
  }

  /** Commit only when the bubble is visible and the shared queue accepted the line. */
  spoken(now: number, candidate: GreetingCandidate): void {
    this.history.spoken.push(now);
    this.history.residents.set(candidate.id, now);
    this.history.groups.set(candidate.group, now);
  }
}

function compareCandidates(a: GreetingCandidate, b: GreetingCandidate): number {
  return Number(b.relevant) - Number(a.relevant)
    || Number(b.facingPlayer) - Number(a.facingPlayer)
    || a.distance - b.distance
    || a.id.localeCompare(b.id, 'en');
}
