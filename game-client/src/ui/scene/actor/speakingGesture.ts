import { createKeyframeSampler } from '../../motion/workbenchMotion';

export type SpeechMovement = 'nod' | 'look' | 'smell';
interface Speaker {
  id: string;
  motion?: SpeechMovement;
  age: number;
  audioMs: number | null;
  ended: boolean;
  mouths: SVGElement[];
  heads: SVGElement[];
}

const gestures = {
  nod: [{ phase: 0, value: 0 }, { phase: .22, value: 8 }, { phase: .48, value: 0 },
    { phase: .68, value: 4 }, { phase: 1, value: 0 }],
  look: [{ phase: 0, value: 0 }, { phase: .25, value: 7 }, { phase: .7, value: 7 }, { phase: 1, value: 0 }],
  smell: [{ phase: 0, value: 0 }, { phase: .24, value: -5 }, { phase: .46, value: 0 },
    { phase: .7, value: -4 }, { phase: 1, value: 0 }],
} as const;
const headParts = '.rig-head, .rig-hair, .dir-down :is(.layer-face,.layer-front-hair,.layer-back-hair,.layer-ears,.layer-crown,.resident-head-detail,.layer-garment-head)';

/** One visible speaker at a time, sampled by its owner's scene tick. Individual CSS
 * transforms compose with the gait rig's SVG transforms, so the feet and arms keep moving. */
export class SpeakingGesture {
  private current?: Speaker;
  private readonly lips = createKeyframeSampler(340, [
    { phase: 0, value: 1 }, { phase: .21, value: 1.8 }, { phase: .48, value: 1.1 },
    { phase: .76, value: 1.5 }, { phase: 1, value: 1 },
  ]);
  private head?: ReturnType<typeof createKeyframeSampler>;

  constructor(private readonly actorNode: (id: string) => SVGElement | null) {}

  /** The gesture may play silently. Only an actual playback start opens the mouth. */
  begin(id: string, motion?: SpeechMovement): { started: () => void; ended: () => void } {
    this.cancel();
    const owner: Speaker = { id, motion, age: 0, audioMs: null, ended: false, mouths: [], heads: [] };
    this.current = owner;
    if (motion) this.head = createKeyframeSampler(1200, gestures[motion]);
    return {
      started: () => { if (this.current === owner && !owner.ended) owner.audioMs = 0; },
      ended: () => {
        if (this.current !== owner) return;
        owner.ended = true;
        owner.audioMs = null;
        for (const el of owner.mouths) el.style.removeProperty('scale');
      },
    };
  }

  tick(dtMs: number, enabled: boolean): void {
    const active = this.current;
    if (!active) return;
    active.age += dtMs;
    if (!enabled || active.age > 7000 || (active.ended && (active.age >= 1200 || !active.motion))) return this.cancel();
    const node = this.actorNode(active.id);
    if (!node?.isConnected) return this.cancel();
    // A change of outfit or hand pose can replace the four directional drawings.
    if (!active.mouths[0]?.isConnected) {
      active.mouths = Array.from(node.querySelectorAll<SVGElement>('.rig-mouth'));
      if (!active.mouths.length) return this.cancel();
      if (active.motion) active.heads = Array.from(node.querySelectorAll<SVGElement>(headParts));
    }
    if (active.audioMs !== null) {
      active.audioMs += dtMs;
      const scale = '1 ' + this.lips.sample(active.audioMs % 340, true).toFixed(2);
      for (const el of active.mouths) el.style.scale = scale;
    }
    if (this.head) {
      const shift = '0 ' + this.head.sample(active.age, true).toFixed(2) + 'px';
      for (const el of active.heads) el.style.translate = shift;
      if (active.age >= 1200) this.clearHead(active);
    }
  }

  private clearHead(owner: Speaker): void {
    for (const el of owner.heads) el.style.removeProperty('translate');
    this.head?.dispose();
    this.head = undefined;
  }

  cancel(): void {
    if (!this.current) return;
    this.clearHead(this.current);
    for (const el of this.current.mouths) el.style.removeProperty('scale');
    this.current = undefined;
  }

  dispose(): void {
    this.cancel();
    this.lips.dispose();
  }
}
