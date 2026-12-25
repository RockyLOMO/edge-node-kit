/**
 * 53 号 §12.1 U05：宠物专属目标可达、首次入屋触发、缺目标/恶劣天气/取消回退及零虚假奖励。
 */
import { describe, expect, it } from 'vitest';
import { buildHomeStarterLayout } from '../../../src/core/home/homeStarterLayout';
import { HOME_FIRST_ARRIVAL } from '../../../src/core/scene/mapRegistry';
import { HOME_MIN_COL, HOME_TOTAL_COLS, GARDEN } from '../../../src/core/home/room';
import { buildNavGrid, findPathDetailed } from '../../../src/core/home/roomNav';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces } from '../../../src/core/scene/actor/surfaceAttachment';
const PET_SPECIES = ['cat', 'dog', 'rabbit', 'duck'] as const;
import {
  createPetAiState,
  stepPetAi,
  commandPetReact,
  type PetAiEvent,
  type PetAiState,
} from '../../../src/core/actor/petAi';
import { loadContent } from '../../helpers';

const content = loadContent();

describe('53 号 U05（petStarterTargets）：四物种新屋专属目标可达与安全回退', () => {
  it('cat/dog/rabbit/duck 在首次入屋后均可到达专属家具目标且无虚假拟人发言或奖励事件', () => {
    for (const species of PET_SPECIES) {
      const { placed } = buildHomeStarterLayout(content, species, 100);
      const nav = buildNavGrid(content.furniture, placed, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
      const surfaces = new SurfaceBoard(new OccupancyManager());
      surfaces.rebuild(buildHomeSurfaces({ nav, defs: content.furniture, placed }));

      const expectedOwner =
        species === 'cat'
          ? 'cat_tree'
          : species === 'dog'
            ? 'dog_cushion'
            : species === 'rabbit'
              ? 'toy_tunnel'
              : 'duck_tub';

      let pet: PetAiState = {
        ...createPetAiState(HOME_FIRST_ARRIVAL.petPoint, false, HOME_FIRST_ARRIVAL.point, nav),
        species,
        firstHomeVisit: true,
        timerMs: 0,
      };
      const events: PetAiEvent['type'][] = [];
      for (let i = 0; i < 60; i++) {
        const res = stepPetAi(
          pet,
          {
            nav,
            defs: content.furniture,
            placed,
            playerPos: HOME_FIRST_ARRIVAL.point,
            sleeping: false,
            surfaces,
            surfaceCtx: { waterOn: ['builtin:bath_tub', 'starter_duck_tub'] },
            species,
            nowMs: 1000 + i * 100,
          },
          100,
          () => 0.4,
        );
        pet = res.state;
        for (const ev of res.events) events.push(ev.type);
        if (pet.mode === 'visit_furn' || pet.mode === 'autonomy') break;
      }

      expect(pet.firstHomeVisit, `${species} should consume firstHomeVisit`).toBe(false);
      if (species === 'dog') {
        expect(pet.targetFurnDefId).toBe(expectedOwner);
      } else if (species === 'cat') {
        expect(pet.action?.id).toBe('cat_climb');
        expect(pet.path.length > 0 || pet.action !== null).toBe(true);
      } else if (species === 'rabbit') {
        expect(pet.action?.id).toBe('rabbit_hide');
      } else {
        expect(['duck_enter_swim', 'duck_bath_splash'].includes(pet.action?.id ?? '')).toBe(true);
        const duckPoolSurfaces = surfaces.usableBy('duck', { waterOn: ['starter_duck_tub'] });
        expect(duckPoolSurfaces.some((s) => s.kind === 'water')).toBe(true);
      }

      // 确保每种物种从 HOME_FIRST_ARRIVAL.petPoint 都能寻路到专属目标
      const starterIds =
        species === 'cat'
          ? ['starter_cat_tree']
          : species === 'dog'
            ? ['starter_dog_cushion']
            : species === 'rabbit'
              ? ['starter_tunnel', 'starter_paw_bowl']
              : ['starter_duck_tub', 'starter_duck_nest'];
      for (const instId of starterIds) {
        const item = placed.find((p) => p.instanceId === instId);
        expect(item, `${species}:${instId}`).toBeDefined();
        const def = content.furniture.get(item!.furnitureId)!;
        const targetPt = { x: (item!.x + def.w * 0.5) * 40, y: (item!.y + def.h) * 40 };
        const pathRes = findPathDetailed(nav, HOME_FIRST_ARRIVAL.petPoint, targetPt);
        expect(pathRes.status, `${species}:${instId}`).not.toBe('unreachable');
      }

      // 动物事件不含金币/英语台词虚假动作（仅有 visit_arrive/surface_phase/action_done 等物理事件）
      expect(events.some((t) => (t as string) === 'reward' || (t as string) === 'speak')).toBe(false);
    }
  });

  it('目标移走、夜间恶劣天气阻挡或玩家打断时安全回退并释放表面占用', () => {
    const { placed } = buildHomeStarterLayout(content, 'rabbit', 100);
    const nav = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const surfaces = new SurfaceBoard(new OccupancyManager());
    surfaces.rebuild(buildHomeSurfaces({ nav, defs: content.furniture, placed: [], garden: false }));

    // 1) 无目标时 firstHomeVisit 安全消费回退到普通自由态
    let pet: PetAiState = {
      ...createPetAiState(HOME_FIRST_ARRIVAL.petPoint, false, HOME_FIRST_ARRIVAL.point, nav),
      species: 'rabbit',
      firstHomeVisit: true,
      timerMs: 0,
    };
    pet = stepPetAi(
      pet,
      {
        nav,
        defs: content.furniture,
        placed: [],
        playerPos: HOME_FIRST_ARRIVAL.point,
        sleeping: false,
        surfaces,
        surfaceCtx: {},
        species: 'rabbit',
        environment: {
          outdoorOk: false,
          goodForMs: 0,
          mustComeIn: true,
          night: true,
          homePoint: HOME_FIRST_ARRIVAL.point,
          outdoors: { minX: GARDEN.minX, maxX: GARDEN.maxX },
        },
        nowMs: 5000,
      },
      100,
      () => 0.5,
    ).state;
    expect(pet.firstHomeVisit).toBe(false);
    expect(pet.action).toBeNull();
    expect(surfaces.heldBy('pet')).toHaveLength(0);

    // 2) 玩家点击互动打断正在进行的首次行动，占用彻底释放
    const navFull = buildNavGrid(content.furniture, placed, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    surfaces.rebuild(buildHomeSurfaces({ nav: navFull, defs: content.furniture, placed }));
    let busyCat: PetAiState = {
      ...createPetAiState(HOME_FIRST_ARRIVAL.petPoint, false, HOME_FIRST_ARRIVAL.point, navFull),
      species: 'cat',
      firstHomeVisit: true,
      timerMs: 0,
    };
    busyCat = stepPetAi(
      busyCat,
      {
        nav: navFull,
        defs: content.furniture,
        placed,
        playerPos: HOME_FIRST_ARRIVAL.point,
        sleeping: false,
        surfaces,
        surfaceCtx: {},
        species: 'cat',
        nowMs: 6000,
      },
      100,
      () => 0.4,
    ).state;
    let cancelled = commandPetReact(
      busyCat,
      'pet',
      { nav: navFull, defs: content.furniture, placed, playerPos: HOME_FIRST_ARRIVAL.point, nowMs: 6200 },
      () => 0.5,
    );
    for (let i = 0; i < 40 && surfaces.heldBy('pet').length > 0; i++) {
      cancelled = stepPetAi(
        cancelled,
        { nav: navFull, defs: content.furniture, placed, playerPos: HOME_FIRST_ARRIVAL.point, sleeping: false, surfaces, surfaceCtx: {}, species: 'cat', nowMs: 6300 + i * 100 },
        100,
        () => 0.5,
      ).state;
    }
    expect(cancelled.action).toBeNull();
    expect(surfaces.heldBy('pet')).toHaveLength(0);
  });
});
