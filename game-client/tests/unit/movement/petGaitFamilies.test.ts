import { describe, expect, it, vi } from 'vitest';
import type { FacingDir, PetKind } from '../../../src/core/types';
import { PET_ALL_ACTIONS } from '../../../src/core/scene/actor/petSpecies';
import { ActorMotionController, petMotionProfile, validateProfile, type ActorGaitState } from '../../../src/core/scene/movement/actorMotion';
import { animalPose, petLegReach, petLegSafeRadius } from '../../../src/core/scene/movement/animalSolver';
import { DUCK_SWIM_PROFILE, PET_FAMILIES_V2_PROFILES, petFamilyIdOf, solvePetFamilyPose } from '../../../src/core/scene/movement/petGaitFamilies';
import { bindAnimalRig } from '../../../src/ui/scene/actor/animalRig';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { petLabMarkup, readPetRigTable } from '../../dynamic-visual/adapters/pet';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const content = loadContent();
const speciesList = ['cat', 'dog', 'rabbit', 'duck'] as const;
const gaits = ['walk', 'run'] as const;
type Gait = typeof gaits[number];

function stateOf(species: PetKind, kind: Gait, phase = 0): ActorGaitState {
  return { species, kind, phase, time: phase, blend: 1 };
}

function sample(species: PetKind, kind: Gait, phase: number, swimming = false) {
  const state = { ...stateOf(species, kind, phase), swimming };
  return solvePetFamilyPose(species, state, 1, petMotionProfile(species, state));
}

function cycle(species: PetKind, kind: Gait, swimming = false) {
  return Array.from({ length: 100 }, (_, i) => sample(species, kind, i / 100, swimming));
}

function mount(species: PetKind, facing: FacingDir) {
  const root = parseFakeSvg(petLabMarkup(species, facing, content.petDef(species)!));
  const rig = bindAnimalRig(root as unknown as Element)!;
  const viewName = facing === 'up' ? 'back' : facing === 'down' ? 'front' : 'side';
  const view = root.querySelector('.pet-view-' + viewName)!;
  const nodes = view.querySelectorAll().filter(node => [...node.classes].some(c => c.startsWith('pet-')))
    .map(node => ({ node, rest: node.getAttribute('transform') }));
  return { rig, view, nodes };
}

// 60 号会按尾部 translate 反推枢轴，再读唯一的旋转角。覆盖整棵 pet-* 子树，不能只看躯干。
const number = '-?\\d+(?:\\.\\d+)?';
const pair = '\\(' + number + ' ' + number + '\\)';
const singleRotate = new RegExp('^translate' + pair + ' rotate\\(' + number + '\\)(?: scale' + pair + ')? translate' + pair + '$');
const artPaw = new RegExp('^translate' + pair + '(?: rotate\\(' + number + '\\))?$');
const driven = '.pet-head,.pet-ears,.pet-tail,.pet-wing,.pet-torso,.pet-chest,.pet-belly,.pet-paw-wrap';
function checkTransforms(nodes: ReturnType<typeof mount>['nodes']) {
  for (const { node, rest } of nodes) {
    const transform = node.getAttribute('transform');
    const label = node.getAttribute('class')!;
    // 猫狗的 .pet-paw 是静态美术，原点由上层 .pet-paw-wrap 驱动。保留原值并锁定其自身语法。
    if (!node.matches(driven)) expect(transform, label).toBe(rest);
    if (transform !== null) expect(transform.match(/rotate\s*\(/g)?.length ?? 0, label).toBeLessThanOrEqual(1);
    if (node.classes.has('pet-paw')) expect(transform, label).toMatch(artPaw);
    else if (transform !== null || node.matches(driven)) expect(transform, label).toMatch(singleRotate);
  }
}

describe('77 号物种步态与真实 SVG', () => {
  for (const species of speciesList) {
    it(species + ' 走和跑使用真实腿长，支撑行程无截断，四向无 IK 强钳或双重旋转', () => {
      const legs = readPetRigTable(species, 'right', { petDefOf: k => content.petDef(k) }).paws.map(p => ({
        index: p.index, x: p.ox, y: p.oy, sx: p.sx, sy: p.sy, bone: p.bone, ankleOff: p.ankleOff,
      }));
      for (const kind of gaits) {
        const run = kind === 'run';
        const profile = PET_FAMILIES_V2_PROFILES[species][+run];
        validateProfile(profile, species === 'duck' ? 2 : 4);
        const reach = petLegReach(species, run, legs, profile);
        expect(reach.distance).toBe(profile.distance);
        expect(reach.profile).toBe(profile);
        for (const facing of ['right', 'left', 'down', 'up'] as const) {
          const { rig, view, nodes } = mount(species, facing);
          const paws = view.querySelectorAll('[data-paw]').map(paw => ({
            leg: paw.querySelector('.pet-leg-fill')!, radius: petLegSafeRadius(Number(paw.getAttribute('data-bone'))),
          }));
          expect(paws).toHaveLength(profile.feet.length);
          const state = stateOf(species, kind);
          state.screenYRatio = run ? 1 : .78;
          for (let i = 0; i < 64; i++) {
            state.time = state.phase = i / 64;
            rig(state, facing, 1);
            expect(state.profile).toBe(profile);
            checkTransforms(nodes);
            for (const { leg, radius } of paws) {
              const [sx, sy, , , ax, ay] = leg.getAttribute('d')!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
              expect(Math.hypot(ax - sx, ay - sy), [species, kind, facing, i].join('/')).toBeLessThanOrEqual(radius + .002);
            }
          }
        }
      }
    });
  }

  it('猫四拍柔步和飞跃、狗对角小跑在相位及振幅上可辨', () => {
    const cat = cycle('cat', 'walk'), dog = cycle('dog', 'walk');
    const catWalk = PET_FAMILIES_V2_PROFILES.cat[0], dogWalk = PET_FAMILIES_V2_PROFILES.dog[0];
    expect(new Set(catWalk.feet.map(f => f.at)).size).toBe(4);
    const at = (i: number) => dogWalk.feet.find(f => f.index === i)!.at;
    expect(Math.abs(at(0) - at(3))).toBeLessThanOrEqual(.05);
    expect(Math.abs(at(1) - at(2))).toBeLessThanOrEqual(.05);
    const catBob = Math.max(...cat.map(p => p.lift)), dogBob = Math.max(...dog.map(p => p.lift));
    expect(catBob).toBeLessThanOrEqual(.6);
    expect(dogBob).toBeGreaterThanOrEqual(1.5);
    expect(dogBob).toBeGreaterThan(3 * catBob);
    expect(Math.max(...cat.map(p => p.headPitchFactor * Math.abs(p.pitch)))).toBeLessThan(.5 * Math.max(...cat.map(p => Math.abs(p.pitch))));
    for (const phase of [.4, .9]) expect(sample('cat', 'run', phase).feet.every(f => f.height > 0)).toBe(true);
  });

  it('兔子慢跳与快跳三段连续，长耳随起跳后掠再前摆', () => {
    for (const kind of gaits) {
      const frames = cycle('rabbit', kind);
      expect(Math.min(...frames.map(p => p.lift))).toBeLessThan(-1);
      expect(Math.max(...frames.map(p => p.lift))).toBeGreaterThanOrEqual(kind === 'walk' ? 6.5 : 11);
      expect(Math.min(...frames.map(p => p.ears))).toBeLessThanOrEqual(-18);
      expect(Math.max(...frames.map(p => p.ears))).toBeGreaterThan(9);
      for (const edge of [.24, .56, 1]) {
        const left = sample('rabbit', kind, edge - .001), right = sample('rabbit', kind, (edge + .001) % 1);
        expect(Math.abs(right.lift - left.lift)).toBeLessThan(.6);
      }
    }
  });

  it('鸭子陆地横滚点头，水中收翼浮游，水线随帧时间指数下沉、上岸及卸载复位', () => {
    for (const kind of gaits) {
      const land = cycle('duck', kind), water = cycle('duck', kind, true);
      expect(Math.max(...land.map(p => p.rollDeg))).toBeGreaterThanOrEqual(8.5);
      expect(Math.max(...land.map(p => p.sway))).toBeGreaterThanOrEqual(3.2);
      expect(Math.max(...land.map(p => p.headBobX))).toBeGreaterThanOrEqual(2);
      expect(Math.max(...water.map(p => Math.abs(p.rollDeg)))).toBeLessThanOrEqual(3.5);
      expect(water.every(p => p.waterSubmergeY >= 4 && !p.wingFlapL && !p.wingFlapR)).toBe(true);
    }
    const { rig, view, nodes } = mount('duck', 'right');
    const torso = view.querySelector('.pet-torso')!;
    const state = stateOf('duck', 'walk');
    const sinkAt = (time: number, swimming: boolean) => {
      state.time = time;
      state.swimming = swimming;
      rig(state, 'right', 1);
      checkTransforms(nodes);
      return Number(torso.getAttribute('transform')!.match(/^translate\(\S+ (\S+)\)/)![1]) - 72;
    };
    expect(sinkAt(0, false)).toBe(0);
    expect(sinkAt(.09, true)).toBeCloseTo(4.5 * (1 - Math.exp(-1)), 1);
    expect(sinkAt(.22, true)).toBeGreaterThanOrEqual(4);
    expect(sinkAt(.31, false)).toBeCloseTo(4.5 * (1 - Math.exp(-.22 / .09)) * Math.exp(-1), 1);
    rig(null, 'right', 0);
    expect(torso.getAttribute('transform')).toBeNull();
    expect(sinkAt(.4, false)).toBe(0);
  });

  it('控制器与 rig 默认使用同一物种档，走跑同帧切换并尊重外部行程，仅鸭子入水换节拍并产水花', () => {
    const controller = new ActorMotionController();
    const { rig } = mount('dog', 'right');
    const input = { key: 'dog', kind: 'dog', moving: true, visible: true, surface: 'paving', x: 0, y: 0 } as const;
    controller.advance(input, 0);
    rig(controller.state, 'right', 1);
    const [walk, run] = PET_FAMILIES_V2_PROFILES.dog;
    expect(controller.state.profile).toBe(walk);
    controller.advance({ ...input, x: 7, swimming: true }, 100);
    expect(controller.state.phase).toBeCloseTo(.25);
    expect(controller.state.swimming).toBe(false);
    rig(controller.state, 'right', 1);
    expect(controller.state.profile).toBe(walk);
    controller.advance({ ...input, gait: 'run', x: 18 }, 200);
    expect(controller.state.phase).toBeCloseTo(.5);
    rig(controller.state, 'right', 1);
    expect(controller.state.profile).toBe(run);
    controller.advance({ ...input, x: 19 }, 300);
    rig(controller.state, 'right', 1);
    expect(controller.state.profile).toBe(walk);
    const override = { ...walk, distance: 15 };
    controller.state.profile = override;
    controller.advance({ ...input, x: 22 }, 400);
    rig(controller.state, 'right', 1);
    expect(controller.state.profile).toBe(override);

    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag) });
    try {
      const layer = new FootprintLayer(null);
      const duck = { ...input, key: 'duck', kind: 'duck', swimming: true, surface: 'water' } as const;
      layer.track(duck, 0);
      layer.track({ ...duck, x: 12 }, 100);
      expect(layer.gaitOf('duck')!.phase).toBeCloseTo(.5);
      expect(petMotionProfile('duck', layer.gaitOf('duck')!)).toBe(DUCK_SWIM_PROFILE);
      expect(layer.splashCount).toBe(1);
      expect(layer.activeCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('35 项专属动作仍由既有动作求解，输出与 SVG 变换均有效', () => {
    expect(PET_ALL_ACTIONS).toHaveLength(35);
    for (const { species, anim } of PET_ALL_ACTIONS) {
      const { rig, nodes } = mount(species, 'down');
      for (const phase of [0, .125, .25, .5, .75]) {
        const state = { ...stateOf(species, anim === 'run' ? 'run' : 'walk', phase), actionAnim: anim,
          swimming: anim === 'swim' || anim === 'splash' };
        const pose = animalPose(species, state, 1);
        expect(JSON.stringify(pose)).not.toContain('null');
        const gait = animalPose(species, { ...state, actionAnim: undefined }, 1);
        expect(gait.familyId).toBe(petFamilyIdOf(species));
        if (anim === 'run' || anim === 'swim') expect(pose).toEqual(gait);
        else {
          expect(pose.familyId, anim).toBeUndefined();
          expect(pose.feet.map(f => f.index)).toEqual(gait.feet.map(f => f.index));
          if (anim === 'splash') {
            expect(pose.sway).toBeCloseTo(3.6 * Math.sin(4 * Math.PI * phase));
            expect(pose.lift).toBeCloseTo(1.35 * Math.sin(2 * Math.PI * phase));
          }
        }
        rig(state, 'down', 1);
        checkTransforms(nodes);
      }
    }
  });
});
