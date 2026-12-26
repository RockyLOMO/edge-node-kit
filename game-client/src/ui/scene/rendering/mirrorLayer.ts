import { MIRROR_FACING, mirrorImages, resolveMirrorReflection, type MirrorInput } from '../../../renderers/interactiveObjects/bedroomObjects';
import type { Game } from '../../../game';
import type { ActorGaitState } from '../movement/footprintLayer';
import { ActorGaitRig } from '../actor/actorGaitRig';
import { humanActorArtKey } from '../actor/worldActorNode';
import type { HumanPresetLook } from '../../../core/actor/humanLooks';

/** A standing visitor with an exclusive place at a mirror, using the same effective look as the world actor. */
export interface MirrorResident extends Pick<HumanPresetLook,'id'|'look'|'bodyProfile'> {
  pose: NonNullable<MirrorInput['playerPose']>;
}

interface Surface {
  glass: SVGGElement;
  owner: SVGGElement;
  key: string;
  x: number;
  y: number;
  flipped: boolean;
  state?: string;
  player?: SVGGElement | null;
  pet?: SVGGElement | null;
  rig?: ActorGaitRig;
  playerOffset?: number;
  petOffset?: number;
}

/** Resolve transforms once per mount. Only changes in visibility, outfit or pose replace reflected art. */
export class MirrorLayer {
  private surfaces: Surface[] = [];

  mount(svg: SVGSVGElement): void {
    this.surfaces = [];
    const glasses = svg.querySelectorAll<SVGGElement>('[data-mirror-glass]');
    if (!glasses.length) return;
    const inverse = svg.getCTM()?.inverse();
    if (!inverse) return;
    for (const glass of glasses) {
      const matrix = glass.getCTM();
      if (!matrix) continue;
      const local = inverse.multiply(matrix);
      const { x, y } = new DOMPoint(0, Number(glass.dataset.mirrorGlass)).matrixTransform(local);
      const owner = glass.closest<SVGGElement>('.furn,[data-home-prop]') ?? glass;
      const key = owner.dataset.id ? 'furn:' + owner.dataset.id : 'builtin:' + owner.dataset.homeProp;
      this.surfaces.push({ glass, owner, key, x, y, flipped: local.a < 0 });
    }
  }

  invalidate(): void {
    for (const s of this.surfaces) s.state = undefined;
  }

  sync(game: Game, playerPose: MirrorInput['playerPose'], gait: ActorGaitState | null,
       petPose?: MirrorInput['petPose'], twirlKey?: string, playerSleeping = false, floorSit = false,
       residents?: readonly MirrorResident[]): void {
    if (!this.surfaces.length || !game.hasProfile) return;
    for (const s of this.surfaces) {
      const resident = residents?.find(r => resolveMirrorReflection({playerPose:r.pose,mirrorX:s.x,mirrorY:s.y}).showPlayer);
      const twirling = !resident && twirlKey === s.key;
      const input = { playerPose:resident?.pose ?? playerPose, petPose, twirling, playerSleeping:!resident && playerSleeping,
        floorSit:!resident && floorSit, mirrorX: s.x, mirrorY: s.y };
      const v = resolveMirrorReflection(input);
      const state = resident ? 'resident' : v.showPlayer ? v.showPet ? 'both' : 'player' : v.showPet ? 'pet' : 'empty';
      const key = resident ? [state,resident.id,humanActorArtKey(resident),v.showPet].join(':')
        : twirling ? state + '-twirl' : v.showPlayer && floorSit ? state + '-kneel' : state;
      if (s.state !== key) {
        const { profile, pet } = game.s;
        const images = mirrorImages({ ...input, content: game.content, look: resident?.look ?? profile, bodyProfile:resident?.bodyProfile, pet });
        s.glass.innerHTML = images.playerMarkup + images.petMarkup;
        s.owner.dataset.mirrorReflection = state;
        if (resident) s.owner.dataset.mirrorResident = resident.id;
        else delete s.owner.dataset.mirrorResident;
        s.owner.dataset.mirrorHasPlayer = String(!resident && v.showPlayer);
        s.owner.dataset.mirrorHasPet = String(v.showPet);
        s.owner.classList.toggle('is-twirling', twirling);
        s.player = s.glass.querySelector('.mirror-player-reflection');
        s.pet = s.glass.querySelector('.mirror-pet-reflection');
        s.rig = s.player && !resident && !twirling && !floorSit ? new ActorGaitRig(s.player) : undefined;
        s.playerOffset = s.petOffset = undefined;
        s.state = key;
      }
      if (s.player) {
        const dx = Math.round(v.playerOffsetX * 10) / 10;
        if (dx !== s.playerOffset) {
          s.playerOffset = dx;
          s.player.setAttribute('transform', `translate(${s.flipped ? -dx : dx} -12) scale(${s.flipped ? .195 : -.195} .195) translate(-160 -360)`);
        }
        const facing = MIRROR_FACING[input.playerPose?.facingDir ?? 'down'];
        if (s.player.dataset.facing !== facing) s.player.dataset.facing = facing;
        s.rig?.apply(gait, facing);
      }
      if (s.pet) {
        const dx = Math.round((v.showPlayer ? Math.min(9, v.petOffsetX + 6) : v.petOffsetX) * 10) / 10;
        if (dx !== s.petOffset) {
          s.petOffset = dx;
          s.pet.setAttribute('transform', `translate(${s.flipped ? -dx : dx} -14) scale(${s.flipped ? .32 : -.32} .32) translate(-50 -92)`);
        }
      }
    }
  }
}
