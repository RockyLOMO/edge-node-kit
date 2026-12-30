import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef } from '../core/types.js';

/**
 * 74 号计划 T09：11 个真实动作（主动挥手、双手持物点头、走跑、坐下、上架、试衣、撑伞、拐弯、刹停、开门、上下车）
 * 在真实游戏场景（scene 模式）里按完整周期连续采样，每案 ≥60 帧，并真实录制 1× 与 0.25× 两段视频。
 *
 * 依赖只列本场景自己的 spec / 场景 / adapter 三个文件（静态字符串字面量，供 evidence 指纹解析器静态展开），
 * 避免把公共生产文件绑进本案矩阵而扰动其它场景的选择计数。
 */
export const PLAN74_ACTIONS_SPEC = 'game-client/tests/e2e/town/town.dynamic-visual-actions.spec.ts';
export const PLAN74_ACTIONS_ADAPTER = 'adapter-plan74-actions-live';
export const PLAN74_ACTIONS_SCENARIO_ID = 'doc74.actions';
export const PLAN74_ACTIONS_DEPENDENCIES = [
  'game-client/tests/e2e/town/town.dynamic-visual-actions.spec.ts',
  'game-client/tests/dynamic-visual/scenarios/doc74Actions.ts',
  'game-client/tests/dynamic-visual/adapters/plan74Actions.ts',
] as const;

export type Plan74ActionId =
  | 'wave'
  | 'nod_holding'
  | 'walk_run'
  | 'sit_chair'
  | 'stock_place'
  | 'fitting_cycle'
  | 'umbrella_open'
  | 'turn_corner'
  | 'brake_stop'
  | 'auto_door'
  | 'bus_board';

export interface Plan74CaseMeta {
  readonly actionId: Plan74ActionId;
  readonly sceneId: 'home' | 'town' | 'supermarket' | 'boutique';
  readonly subjectId: string;
  readonly stepDtMs: number;
  readonly minFrames: number;
  readonly clipSimMs: number;
  readonly expectedEvents: readonly string[];
}

export const PLAN74_CASE_METAS: readonly Plan74CaseMeta[] = [
  {
    actionId: 'wave',
    sceneId: 'home',
    subjectId: 'player',
    stepDtMs: 1000 / 30,
    minFrames: 90,
    clipSimMs: 3000,
    expectedEvents: ['wave_menu_opened', 'wave_pose_shown'],
  },
  {
    actionId: 'nod_holding',
    sceneId: 'town',
    subjectId: 'player',
    stepDtMs: 1000 / 30,
    minFrames: 75,
    clipSimMs: 2400,
    expectedEvents: ['nod_peak_shift', 'nod_recovered_to_rest'],
  },
  {
    actionId: 'walk_run',
    sceneId: 'town',
    subjectId: 'player',
    stepDtMs: 80,
    minFrames: 150,
    clipSimMs: 7000,
    expectedEvents: ['walk_phase_walking', 'walk_to_run_jogging', 'walk_run_stopped'],
  },
  {
    actionId: 'sit_chair',
    sceneId: 'home',
    subjectId: 'player',
    stepDtMs: 50,
    minFrames: 120,
    clipSimMs: 6000,
    expectedEvents: ['sit_walking_to_sofa', 'sit_seated_on_sofa'],
  },
  {
    actionId: 'stock_place',
    sceneId: 'supermarket',
    subjectId: 'player',
    stepDtMs: 80,
    minFrames: 150,
    clipSimMs: 9000,
    expectedEvents: ['stock_target_menu_or_direct', 'stock_count_increased', 'stock_box_stowed'],
  },
  {
    actionId: 'fitting_cycle',
    sceneId: 'boutique',
    subjectId: 'chloe',
    stepDtMs: 300,
    minFrames: 200,
    clipSimMs: 10000,
    expectedEvents: ['fit_change_curtain', 'fit_mirror_pose', 'fit_show_pose', 'fit_restored_original'],
  },
  {
    actionId: 'umbrella_open',
    sceneId: 'home',
    subjectId: 'player',
    stepDtMs: 50,
    minFrames: 150,
    clipSimMs: 7000,
    expectedEvents: ['umbrella_open_canopy', 'umbrella_closed_canopy'],
  },
  {
    actionId: 'turn_corner',
    sceneId: 'town',
    subjectId: 'player',
    stepDtMs: 50,
    minFrames: 150,
    clipSimMs: 7000,
    expectedEvents: ['turn_horizontal_leg', 'turn_vertical_leg', 'turn_corner_stopped'],
  },
  {
    actionId: 'brake_stop',
    sceneId: 'town',
    subjectId: 'player',
    stepDtMs: 60,
    minFrames: 130,
    clipSimMs: 7000,
    expectedEvents: ['brake_sprint_running', 'brake_ramp_down_motion', 'brake_full_rest'],
  },
  {
    actionId: 'auto_door',
    sceneId: 'supermarket',
    subjectId: 'player',
    stepDtMs: 80,
    minFrames: 150,
    clipSimMs: 7000,
    expectedEvents: ['door_opening', 'door_opened', 'door_closed'],
  },
  {
    actionId: 'bus_board',
    sceneId: 'town',
    subjectId: 'player',
    stepDtMs: 300,
    minFrames: 240,
    clipSimMs: 10000,
    expectedEvents: ['cabin_seated', 'bus_at_market_open', 'alighted_ride_state_none', 'player_back_on_street'],
  },
];

export const PLAN74_ACTION_IDS: readonly Plan74ActionId[] = PLAN74_CASE_METAS.map((m) => m.actionId);

const cases: CaseDef[] = PLAN74_CASE_METAS.map((meta) => ({
  id: `doc74.action.${meta.actionId}`,
  subject: { kind: 'human', id: meta.subjectId, geometryKey: 'plan74-town-action-human' },
  adapterId: PLAN74_ACTIONS_ADAPTER,
  actionId: meta.actionId,
  view: { id: `plan74-${meta.actionId}-view`, zoom: 1, sceneId: meta.sceneId },
  timeline: {
    kind: 'transition',
    sampleMode: 'continuous',
    frameRate: 30,
    minFrames: meta.minFrames,
    seamCheck: false,
    speeds: [1, 0.25],
  },
  seed: 74,
  dependencies: PLAN74_ACTIONS_DEPENDENCIES,
  assertionIds: ['D11_StateTransitionCheck', VISUAL_REVIEW_ASSERTION_ID],
  parameters: {
    expectedEvents: [...meta.expectedEvents],
    stepDtMs: meta.stepDtMs,
    clipSimMs: meta.clipSimMs,
    sceneId: meta.sceneId,
  },
}));

export const PLAN74_ACTIONS_SCENARIO: ScenarioDef = {
  id: PLAN74_ACTIONS_SCENARIO_ID,
  domain: 'town',
  dependencies: PLAN74_ACTIONS_DEPENDENCIES,
  cases,
};
