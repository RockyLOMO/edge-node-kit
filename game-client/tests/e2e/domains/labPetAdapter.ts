/**
 * 57 号宠物扩展矩阵的浏览器 adapter（60 号 §4 / §6）：在动作实验室测试宿主上经真实采集桥（window.motionLab）
 * 逐帧读真实渲染出来的宠物几何，交给同一套 D01 / D05 / D06 / D07 / D08 / D14 / D15 断言与同一套证据 / 报告。
 *
 * 它只做三件事，不复制生产 solver / rig / 渲染器：
 * 1. 从采集桥同一次页面调用带回来的宠物读出（`petObservation`：真实 DOM 的爪 / 腿 / 部件锚点、抬起量、关节角、
 *    真实运动控制器的名义步距）组装协议锚点——id 和口径与 Node 通道 adapters/pet.ts 完全一致；
 * 2. 按名义行程重建世界坐标（和 Node 通道同一个公式：根 = 步距 × 相位，爪 = (svg − 画布脚点) / zoom + 根），
 *    运行生产接触追踪器（probes/contact.ts 的 createContactTracker）产出支撑爪、plant/lift 事件与 groundedFeet；
 * 3. 把测量交给基类落截图 / 局部放大并写证据合同；截图和几何同一次渲染提交由 LabPageAdapter 的 renderSeq 核对保证。
 *
 * 和 Node 通道的区别只有宿主：Node 是假 DOM（无像素，D12 一律 BLOCKED），这里是真实浏览器（真实截图、可视觉审阅）。
 * 固定相位接缝帧（phase = 1）：实验室 seek 把控制器相位写成 (p + 1) % 1 = 0（runner 的 samePhase 把它当同一个语义相位），
 * 但名义行程必须按目标相位 1 算，否则接缝帧的世界坐标会从 distance 掉回 0、支撑窗漂移误报。
 */
import type { FacingDir } from '../../../src/core/types';
import { petActionOfAll } from '../../../src/core/scene/actor/petSpecies';
import type { LabGaitSpec, LabPetObservation } from '../../../src/ui/scene/movement/motionLab';
import type { FrameBody } from '../../dynamic-visual/adapters/contracts.js';
import { PET_ADAPTER_ACTIONS, supportFootId } from '../../dynamic-visual/adapters/pet.js';
import {
  GROUND_SURFACE,
  createContactTracker,
  type ContactFrameOutput,
  type ContactSurface,
  type ContactTracker,
} from '../../dynamic-visual/probes/contact.js';
import { resolveSampleMode } from '../../dynamic-visual/core/runner.js';
import type { AdapterCapabilities, Anchor, ProbeResult } from '../../dynamic-visual/core/types.js';
import { LabPageAdapter, type LabPageAdapterOptions } from './dynamicVisual.js';

export const LAB_PET_ADAPTER_ID = 'lab.pet';
export const LAB_PET_ADAPTER_VERSION = '60.5.0';

/** 画布尺寸 / 脚点 / 朝向（和 Node 通道 adapters/pet.ts 同一组常量） */
const ART_FOOT = { x: 50, y: 95 } as const;
const HEADING: Readonly<Record<FacingDir, readonly [number, number]>> = {
  right: [1, 0],
  left: [-1, 0],
  down: [0, 1],
  up: [0, -1],
};
/**
 * 接触阈值（画布单位）：与 Node 通道 LIFT_QUANTUM_HALF 同值（rig 写爪到 0.001，贴地抬起量 0，摆动第一帧 ≥ 0.5）；
 * 取 0.026 与 0.027 两个量化格之间的中点 0.0265，真实 DOM getCTM 的 ~1e-6 噪声不会让 0.026 这一格翻转
 */
const LIFT_QUANTUM_HALF = 0.0265;
const WATER_SURFACE: ContactSurface = { kind: 'water', normalX: 0, normalY: -1 };

/** Lab 宠物 adapter 的能力声明：探针 id 与 ASSERTION_PROBES 对齐（anchors / contact / bones / pose / state） */
export const LAB_PET_CAPABILITIES: AdapterCapabilities = Object.freeze<AdapterCapabilities>({
  supportedKinds: ['animal'],
  supportedActions: [...PET_ADAPTER_ACTIONS],
  supportedFacings: ['down', 'up', 'left', 'right'],
  supportedTimelines: ['cycle'],
  probes: ['anchors', 'contact', 'bones', 'pose', 'state'],
  modes: ['lab'],
});

const PAW_ANCHOR = /^paw_(\d+)$/;

export class LabPetPageAdapter extends LabPageAdapter {
  private requestedPhase: number | null = null;
  private tracker: ContactTracker = createContactTracker();
  private swimming = false;
  private action = 'walk';
  private actionAnim: string | undefined = undefined;
  private gait: 'walk' | 'run' = 'walk';

  constructor(opts: Omit<LabPageAdapterOptions, 'id' | 'version'> & { readonly id?: string; readonly version?: string }) {
    super({
      ...opts,
      id: opts.id ?? LAB_PET_ADAPTER_ID,
      version: opts.version ?? LAB_PET_ADAPTER_VERSION,
      capabilities: opts.capabilities ?? LAB_PET_CAPABILITIES,
    });
  }

  /**
   * 宠物 case 的 parameters.gait 是步态名（'walk' / 'run'），不是 LabGaitSpec；基类 setupCase 会把它当对象传给 setGait
   * 而失败。这里只做宠物 lane 真正需要的配置（物种 / 朝向 / 面板倍率 / 单朝向静止），其余交给同一个 setWho / setView。
   */
  protected override async setupCase(): Promise<void> {
    const testCase = this.testCase!;
    const p = this.params;
    this.who = String(testCase.subject.id);
    this.facing = testCase.view.facing ?? 'down';
    const mode = resolveSampleMode(testCase.timeline, this);
    if ('error' in mode) throw new Error(mode.error);
    this.sampleMode = mode.mode;
    this.requestedPhase = null;
    const b = this.bridge;
    await b.setWho(this.who);
    if (p.appearance) await b.setAppearance(p.appearance);
    if (p.outfit) await b.setOutfit(p.outfit);
    if (p.gait && typeof p.gait === 'object') await b.setGait(p.gait as LabGaitSpec);
    if (p.equipment) await b.setEquipment(p.equipment);
    if (p.preset) await b.setPreset(p.preset);
    await b.setView({ facing: this.facing, zoom: this.zoom, focus: '全身', overlay: p.overlay ?? '关闭' });
    await b.setPlaying(false);
    const state = await b.state();
    if (!state.facings.includes(this.facing)) throw new Error(`the lab built no "${this.facing}" facing for "${this.who}" (got ${state.facings.join(', ')})`);
    this.note(`lab host: who ${state.who}, mode ${state.mode}, facing ${this.facing}, panel zoom ${this.zoom}, sample mode ${this.sampleMode}`);
  }

  protected override async startAction(actionId: string): Promise<void> {
    const behavior = petActionOfAll(actionId);
    this.action = actionId;
    this.actionAnim = behavior?.anim;
    this.swimming = actionId === 'swim' || behavior?.anim === 'swim' || behavior?.anim === 'splash';
    this.gait = actionId === 'run' || behavior?.anim === 'run' ? 'run' : 'walk';
    this.tracker = createContactTracker();
    this.requestedPhase = null;
    if (behavior) {
      await this.bridge.setBehavior(behavior.id);
      await this.bridge.setView({ facing: this.facing, zoom: this.zoom, focus: '全身', overlay: this.params.overlay ?? '关闭' });
      await this.bridge.setPlaying(false);
    } else {
      await super.startAction(actionId);
    }
  }

  protected override async seekPhase(phase: number): Promise<void> {
    this.requestedPhase = phase;
    await super.seekPhase(phase);
  }

  protected override async observeFrame(): Promise<FrameBody> {
    // 基类负责同一页面调用里的读帧、截图 / 局部放大、renderSeq 复核与证据合同；下面只把宠物几何换成协议锚点 / 接触 / 世界坐标
    const body = await super.observeFrame();
    const read = this.read;
    if (!read) throw new Error(`${this.id}: observe() before a frame was read`);
    const obs: LabPetObservation | null = read.pet;
    if (!obs) throw new Error(`${this.id}: 这一帧没有宠物观察（采集桥没有 petObservation，或当前主体不是宠物）：${this.who}`);
    if (obs.species !== this.who) throw new Error(`${this.id}: 采集桥读出的物种是 ${obs.species}，case 要的是 ${this.who}`);
    const testCase = this.testCase!;
    const view = testCase.view;
    const continuous = this.sampleMode === 'continuous';
    const phase = continuous ? read.frame.phase : (this.requestedPhase ?? read.frame.phase);
    // 连续采样的周期是累计的（base.captureLiveFrame 在相位回绕时 this.cycle += 1）：runner 要求回绕帧的 cycle 递增；
    // 固定相位的接缝帧 phase = 1 单独记 cycle = 1（与 Node 通道相同）。
    const cycle = continuous ? this.cycle : phase >= 1 ? 1 : 0;

    const anchors: Anchor[] = obs.anchors.map((a) => ({
      id: a.id,
      p: { x: a.x, y: a.y, space: 'svg' as const },
      ownerId: this.who,
      visible: true,
    }));
    const add = (id: string, p: Anchor['p'], meta?: Record<string, unknown>): void => {
      anchors.push({ id, p, ownerId: this.who, visible: true, ...(meta ? { meta } : {}) });
    };

    const side = this.facing === 'left' || this.facing === 'right';
    const stationary = Boolean(this.actionAnim && this.actionAnim !== 'run');
    const swimming = this.swimming || testCase.parameters.swimming === true;
    const contactObservable = side && !swimming && !stationary;
    // 连续采样跨周期时世界根按累计行程推进：cycle + phase（回绕后相位从 ~1 回到 0，cycle 同步 +1，根不跳回起点）；
    // 固定相位（含接缝 phase = 1）用 phase 本身。
    const cyclePhase = (continuous ? this.cycle : 0) + phase;
    const travel = stationary ? 0 : obs.profileDistance * cyclePhase;
    const [hx, hy] = HEADING[this.facing];
    const rootWorld = { x: travel * hx, y: travel * hy, space: 'world' as const };
    const worldOf = (svg: { x: number; y: number }): { x: number; y: number; space: 'world' } => ({
      x: (svg.x - ART_FOOT.x) / view.zoom + rootWorld.x,
      y: (svg.y - ART_FOOT.y) / view.zoom + rootWorld.y,
      space: 'world',
    });

    const frame = this.nextFrame;
    const tMs = this.nowMs;
    const probes: ProbeResult[] = [...((body.state.probes as ProbeResult[] | undefined) ?? [])];
    let contact: ContactFrameOutput;
    if (contactObservable) {
      const feet = obs.anchors.flatMap((a) => {
        const m = PAW_ANCHOR.exec(a.id);
        if (!m) return [];
        const index = Number(m[1]);
        const lift = obs.lifts[String(index)];
        if (typeof lift !== 'number' || !Number.isFinite(lift)) throw new Error(`${this.id}: paw ${index} 没有抬起量（桥的 lifts 缺键 ${String(index)}）`);
        const inContact = lift <= LIFT_QUANTUM_HALF;
        const w = worldOf(a);
        add(supportFootId(index), w, { paw: index, inContact, lift });
        return [{ id: supportFootId(index), x: w.x, y: w.y, inContact }];
      });
      if (feet.length === 0) throw new Error(`${this.id}: 采集桥的宠物观察里没有 paw_<i> 锚点，接触探针没有脚可观察`);
      contact = this.tracker.observe({ frame, tMs, surface: GROUND_SURFACE, feet });
    } else {
      contact = this.tracker.observe({ frame, tMs, feet: [], surface: swimming ? WATER_SURFACE : GROUND_SURFACE });
      for (const a of obs.anchors) {
        const m = PAW_ANCHOR.exec(a.id);
        if (m) add(supportFootId(Number(m[1])), worldOf(a), { paw: Number(m[1]), contactReadable: false });
      }
    }
    if (contact.result.verdict !== 'PASS') throw new Error(contact.result.reason ?? 'contact observation invalid');
    probes.push(contact.result);
    const groundedFeet = contactObservable ? [...contact.supportFootIds] : undefined;

    const gait = typeof testCase.parameters.gait === 'string' ? (testCase.parameters.gait as string) : this.gait;
    return {
      ...body,
      phase,
      cycle,
      anchors,
      root: rootWorld,
      events: [...(body.events ?? []), ...contact.events],
      state: {
        ...body.state,
        species: this.who,
        action: this.action,
        gait,
        facing: this.facing,
        moving: !stationary,
        swimming,
        ...(this.actionAnim ? { actionAnim: this.actionAnim } : {}),
        cycleMs: obs.cycleMs,
        inCycleMs: Number((phase * obs.cycleMs).toFixed(6)),
        nominalTravel: travel,
        secondaryTimeSec: obs.secondaryTimeSec,
        secondaryEnergy: obs.secondaryEnergy,
        worldModel: continuous
          ? 'lab-nominal-travel (continuous): root = distance × (cycle + phase) along the heading so the world root keeps advancing across cycle wraps; the lab itself does not move'
          : 'lab-nominal-travel: root = distance × phase along the heading (ActorMotionController.advance: phase += groundLen / distance); the lab itself does not move',
        contactObservable,
        ...(contactObservable
          ? {}
          : {
              contactNaReason: swimming
                ? 'swimming: water surface, no ground support'
                : 'front / back views draw depth as screen y (animalRig.ts QUADRUPED_FRONT_BACK_DEPTH_SCALE) with lift × 0.3: a planted paw still moves on screen, so contact is not readable from the rendered paw',
            }),
        ...(groundedFeet ? { groundedFeet, grounded: groundedFeet.length > 0 } : {}),
        angles: obs.angles,
        probes,
      },
    };
  }

  protected override async resetCase(): Promise<void> {
    await super.resetCase();
    this.tracker.reset();
    this.requestedPhase = null;
  }
}
