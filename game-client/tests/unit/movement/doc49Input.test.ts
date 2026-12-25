/**
 * 49 号 §3–4：五张地图地面入口共用的那一层——双击分派、体力小条的写 DOM 判定、移动英语的节流、
 * 人物动作菜单的 Skip 开关。DOM 本身由浏览器实测（Playwright 假时钟逐帧看），这里只量纯规则。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { build2DNavGrid } from '../../../src/core/home/roomNav';
import { PlayerWalker, type WalkDispatchStatus, type WalkRequest } from '../../../src/core/scene/movement/actorMovement';
import { GroundTapRecognizer, MoveSession, moveSession, DOUBLE_TAP_MS } from '../../../src/core/scene/movement/movementIntent';
import { GAIT_COMPAT, isFixedHandsAction, type MoveAction } from '../../../src/core/scene/movement/gaitCompat';
import { groundTap, logicalTapPoint, pointerKind } from '../../../src/ui/scene/interaction/groundTap';
import {
  BREATH_GAP_MS,
  FADE_AFTER_MS,
  GAIT_GAP_MS,
  GAIT_LINES,
  OUT_OF_BREATH,
  WALK_A_LITTLE,
  pickGaitLine,
  resetMovementFeedbackState,
  setMovementSpeaker,
  speakGait,
  stepBarGate,
  tickMovementFeedback,
  type BarGate,
} from '../../../src/ui/scene/movement/movementFeedback';
import { PLAYER_MENU_ACTIONS, buildPlayerMenu, type HomeMenuHost } from '../../../src/activities/home/homeMenus';

function hero() {
  let now = 0;
  const session = new MoveSession(() => now);
  const nav = build2DNavGrid({ originX: 0, originY: 0, cols: 40, rows: 20, cellSize: 20, defaultWalkable: true, blockedRects: [] });
  const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav, session });
  const dispatch = (req: WalkRequest = {}): WalkDispatchStatus => walker.moveTo({ x: 160, y: 200 }, req);
  return {
    walker,
    dispatch,
    tick: (): void => {
      now += 10;
      walker.tick(10);
    },
  };
}

describe('49 号 §3：地面入口共用的一步', () => {
  it('pointerKind：没有 pointerType 的 click 按鼠标算；logicalTapPoint：竖屏旋转时 x = clientY、y = viewportW − clientX', () => {
    expect(pointerKind({ pointerType: 'touch' })).toBe('touch');
    expect(pointerKind({ pointerType: 'pen' })).toBe('pen');
    expect(pointerKind({} as MouseEvent)).toBe('mouse');
    expect(pointerKind({ pointerType: '' })).toBe('mouse');
    expect(logicalTapPoint({ clientX: 1180 - 40, clientY: 300 })).toEqual({ x: 1140, y: 300 });
    expect(logicalTapPoint({ clientX: 1180 - 40, clientY: 300 }, { rotationDeg: 0, viewportW: 1180 })).toEqual({ x: 1140, y: 300 });
    expect(logicalTapPoint({ clientX: 1180 - 40, clientY: 300 }, { rotationDeg: 90, viewportW: 1180 })).toEqual({ x: 300, y: 40 });
  });

  it('第一击立刻分派、不等第二击；第二击在窗口内只升级为跑，不再分派；两次都读这一程的步态', () => {
    const h = hero();
    const taps = new GroundTapRecognizer();
    const spoken: [string, boolean][] = [];
    const dispatch = (req: WalkRequest): WalkDispatchStatus => {
      const status = h.dispatch(req);
      spoken.push([`dispatch:${status}`, false]);
      return status;
    };
    expect(groundTap(h.walker, taps, { x: 300, y: 300, at: 0, map: 'town', pointer: 'touch' }, dispatch, (g, r) => void spoken.push([g, r]))).toBe('single');
    expect(h.walker.gait).toBe('walk');
    expect(groundTap(h.walker, taps, { x: 306, y: 312, at: 120, map: 'town', pointer: 'touch' }, dispatch, (g, r) => void spoken.push([g, r]))).toBe('double');
    expect(h.walker.gait).toBe('run');
    // dispatch 一次（第一击），之后只有两次「步态回调」：walk、run
    expect(spoken.map(([s]) => s).filter((s) => s.startsWith('dispatch:'))).toEqual(['dispatch:walking']);
    expect(spoken.filter(([s]) => !s.startsWith('dispatch:'))).toEqual([['walk', false], ['run', false]]);
  });

  it('点到去不了的地方：不读步态；候选清掉以后再点一下是单击', () => {
    const h = hero();
    const taps = new GroundTapRecognizer();
    const spoken: string[] = [];
    const wall = (_req: WalkRequest): WalkDispatchStatus => 'unreachable';
    groundTap(h.walker, taps, { x: 10, y: 10, at: 0, map: 'bank', pointer: 'mouse' }, wall, (g) => void spoken.push(g));
    expect(spoken, 'no walk started, nothing to say').toEqual([]);
    taps.clear();
    expect(groundTap(h.walker, taps, { x: 12, y: 10, at: 100, map: 'bank', pointer: 'mouse' }, wall)).toBe('single');
  });
});

describe('49 号 §4：体力小条什么时候才动 DOM', () => {
  const view = (value: number, tone: 'ok' | 'run' | 'low' | 'empty' = 'ok', shown = true) => ({ value, tone, shown });
  const none = { show: false, hide: false, write: false };

  it('满值时什么都不做；第一次要显示才 show + write；之后整数显示值和状态都没变就什么都不写', () => {
    const gate: BarGate = { lastKey: '', fullAt: null, visible: false };
    expect(stepBarGate(gate, view(100, 'ok', false), 0)).toEqual(none);
    expect(stepBarGate(gate, view(100, 'ok', false), 500)).toEqual(none);
    expect(stepBarGate(gate, view(100, 'run'), 1000)).toEqual({ show: true, hide: false, write: true });
    expect(stepBarGate(gate, view(100, 'run'), 1016)).toEqual(none);
    expect(stepBarGate(gate, view(99, 'run'), 1032)).toEqual({ show: false, hide: false, write: true });
    // 92.4 → 91.6 显示值都是 92：不写；91.5 才变成 91
    const g2: BarGate = { lastKey: 'run|92', fullAt: null, visible: true };
    expect(stepBarGate(g2, view(92, 'run'), 0)).toEqual(none);
    expect(stepBarGate(g2, view(92, 'low'), 16), 'same number, warmer colour').toEqual({ show: false, hide: false, write: true });
    expect(g2).toMatchObject({ lastKey: 'low|92', visible: true });
  });

  it('满值后先等 1 秒再淡出一次，之后不再动；再掉下来时重新 show', () => {
    const gate: BarGate = { lastKey: 'ok|99', fullAt: null, visible: true };
    expect(stepBarGate(gate, view(100, 'ok', false), 10_000), 'just went full: start counting').toEqual(none);
    expect(gate.fullAt).toBe(10_000);
    expect(stepBarGate(gate, view(100, 'ok', false), 10_000 + FADE_AFTER_MS - 1)).toEqual(none);
    expect(stepBarGate(gate, view(100, 'ok', false), 10_000 + FADE_AFTER_MS)).toEqual({ show: false, hide: true, write: false });
    expect(stepBarGate(gate, view(100, 'ok', false), 20_000)).toEqual(none);
    expect(stepBarGate(gate, view(97, 'ok'), 20_016)).toEqual({ show: true, hide: false, write: true });
  });

  it('计时的 1 秒里又掉了体力：取消淡出，直接接着显示', () => {
    const gate: BarGate = { lastKey: 'ok|100', fullAt: null, visible: true };
    stepBarGate(gate, view(100, 'ok', false), 1000);
    expect(stepBarGate(gate, view(99, 'run'), 1500)).toEqual({ show: false, hide: false, write: true });
    expect(gate.fullAt).toBeNull();
    expect(stepBarGate(gate, view(100, 'ok', false), 1600)).toEqual(none);
    expect(stepBarGate(gate, view(100, 'ok', false), 1600 + FADE_AFTER_MS - 1), 'counts again from the moment it went full').toEqual(none);
    expect(stepBarGate(gate, view(100, 'ok', false), 1600 + FADE_AFTER_MS)).toEqual({ show: false, hide: true, write: false });
  });
});

describe('49 号 §4：移动英语只在变化时读、不反复播', () => {
  let said: string[];
  beforeEach(() => {
    said = [];
    moveSession.reset();
    resetMovementFeedbackState();
    setMovementSpeaker((text) => void said.push(text));
  });
  afterEach(() => setMovementSpeaker(null));

  it('点地面的步态 Walk / Run 句子与 Skip 共用 6 秒的窗口；体力不够时双击改说「走一会儿」', () => {
    speakGait('walk', false, 1000);
    speakGait('run', false, 3000);
    speakGait('skip', false, 1000 + GAIT_GAP_MS - 1);
    expect(said).toHaveLength(1);
    expect(GAIT_LINES.walk).toContain(said[0]);
    speakGait('run', false, 1000 + GAIT_GAP_MS);
    // 刚读过 Run，2 秒后双击被拒绝：同一个窗口里，不再连着读
    speakGait('run', true, 1000 + GAIT_GAP_MS + 2000);
    expect(said).toHaveLength(2);
    expect(GAIT_LINES.run).toContain(said[1]);
    speakGait('run', true, 1000 + GAIT_GAP_MS + GAIT_GAP_MS);
    speakGait('skip', false, 1000 + 3 * GAIT_GAP_MS);
    expect(said).toHaveLength(4);
    expect(said[2]).toBe(WALK_A_LITTLE);
    expect(said[3]).toBe('Skip');
  });

  it('walk 和 run 从多句里随机选取且连续两次不重复', () => {
    for (const gait of ['walk', 'run'] as const) {
      resetMovementFeedbackState();
      const seq = Array.from({ length: 12 }, (_, i) => pickGaitLine(gait, () => (i % 3) / 3));
      for (const line of seq) expect(GAIT_LINES[gait]).toContain(line);
      for (let i = 1; i < seq.length; i++) {
        expect(seq[i], `${gait} step ${i} 不应连续重复`).not.toBe(seq[i - 1]);
      }
      expect(new Set(seq).size).toBeGreaterThan(1);
    }
  });

  it('双击窗口内从 walk 升级为 run（或体力不足拒绝）可绕过 6 秒冷却读一次，后续及超时仍节流', () => {
    // 1) walk → run（间隔 <= DOUBLE_TAP_MS）允许立即播 run；第三击仍受 6 秒节流
    const t0 = 30_000;
    speakGait('walk', false, t0);
    speakGait('run', false, t0 + 180);
    speakGait('run', false, t0 + 300);
    expect(said).toHaveLength(2);
    expect(GAIT_LINES.walk).toContain(said[0]);
    expect(GAIT_LINES.run).toContain(said[1]);

    // 2) 超过 DOUBLE_TAP_MS 后不再绕过冷却
    const t1 = 40_000;
    speakGait('walk', false, t1);
    speakGait('run', false, t1 + DOUBLE_TAP_MS + 1);
    expect(said).toHaveLength(3);
    expect(GAIT_LINES.walk).toContain(said[2]);

    // 3) walk → refused（双击想跑体力不足）在窗口内允许改说 WALK_A_LITTLE
    const t2 = 50_000;
    speakGait('walk', false, t2);
    speakGait('walk', true, t2 + 200);
    speakGait('run', false, t2 + 320);
    expect(said).toHaveLength(5);
    expect(GAIT_LINES.walk).toContain(said[3]);
    expect(said[4]).toBe(WALK_A_LITTLE);
  });

  it('体力见底的那一刻读一次 Out of breath，见底期间不重复；和步态英语各算各的', () => {
    // 时间接在前一个用例之后（节流窗口是按单调时钟记的）
    tickMovementFeedback(100_000);
    expect(said).toEqual([]);
    moveSession.beginRun(100_000);
    moveSession.drain(10, 100_000);
    tickMovementFeedback(100_016);
    expect(said).toEqual([OUT_OF_BREATH]);
    for (let i = 0; i < 20; i++) tickMovementFeedback(100_032 + i * 16);
    expect(said).toEqual([OUT_OF_BREATH]);
    speakGait('walk', true, 102_000);
    expect(said).toEqual([OUT_OF_BREATH, WALK_A_LITTLE]);
    // 恢复回满（见底标志落下）后又跑光了：15 秒内不重读
    moveSession.reset();
    tickMovementFeedback(104_000);
    moveSession.beginRun(108_000);
    moveSession.drain(10, 108_000);
    tickMovementFeedback(108_016);
    expect(108_016 - 100_016).toBeLessThan(BREATH_GAP_MS);
    expect(said).toHaveLength(2);
    // 再回满、再跑光，这次离上一次读已经超过 15 秒：才再读一遍
    moveSession.reset();
    tickMovementFeedback(120_000);
    moveSession.beginRun(140_000);
    moveSession.drain(10, 140_000);
    tickMovementFeedback(140_016);
    expect(140_016 - 100_016).toBeGreaterThanOrEqual(BREATH_GAP_MS);
    expect(said).toEqual([OUT_OF_BREATH, WALK_A_LITTLE, OUT_OF_BREATH]);
  });

  it('没有接声音（外壳没挂场景）：什么都不发生，也不报错', () => {
    setMovementSpeaker(null);
    speakGait('run', false, 0);
    moveSession.beginRun(0);
    moveSession.drain(10, 0);
    expect(() => tickMovementFeedback(16)).not.toThrow();
    expect(said).toEqual([]);
  });
});

describe('49 号 §3.1：人物动作菜单里的 Skip', () => {
  const host = (over: Partial<HomeMenuHost> = {}): HomeMenuHost =>
    ({
      game: { s: { profile: { nickname: '小莓' }, settings: { languageMode: 'en-zh' } } },
      voiceQueue: null,
      activeSeat: null,
      isSleepingOnBed: false,
      charAction: 'stand',
      petWishActive: false,
      speakGroupAndBubble: () => undefined,
      speakNounAndBubble: () => undefined,
      closeMenu: () => undefined,
      runPlayerAction: () => undefined,
      runPetQuickAction: () => undefined,
      openFullPetDock: () => undefined,
      ...over,
    }) as unknown as HomeMenuHost;

  it('公共人物动作配置没变：七个原地动作 / 叫宠物，顺序照旧', () => {
    expect(PLAYER_MENU_ACTIONS.map((a) => a.id)).toEqual(['dance', 'jump', 'call_pet', 'sing', 'wave', 'sit_floor', 'lie_floor']);
  });

  it('场景没给开关回调时不出现 Skip（老调用方不受影响）', () => {
    expect(buildPlayerMenu(host(), 200, 300).actions.map((a) => a.id)).toEqual(['dance', 'jump', 'call_pet', 'sing', 'wave', 'sit_floor', 'lie_floor']);
  });

  it('给了就在 Jump 后面出现 Skip：开着时是选中态，点一下调开关；原地动作照旧走 runPlayerAction', () => {
    let toggled = 0;
    const ran: string[] = [];
    const off = buildPlayerMenu(host({ moveStyle: 'normal', toggleSkipStyle: () => void (toggled += 1), runPlayerAction: (id) => void ran.push(id) }), 200, 300);
    expect(off.actions.map((a) => a.id)).toEqual(['dance', 'jump', 'skip', 'call_pet', 'sing', 'wave', 'sit_floor', 'lie_floor']);
    const skipOff = off.actions.find((a) => a.id === 'skip')!;
    expect(skipOff).toMatchObject({ en: 'Skip', zh: '蹦跳', active: false });
    const on = buildPlayerMenu(host({ moveStyle: 'skip', toggleSkipStyle: () => void (toggled += 1) }), 200, 300);
    expect(on.actions.find((a) => a.id === 'skip')).toMatchObject({ active: true });
    skipOff.onClick();
    expect(toggled).toBe(1);
    off.actions.find((a) => a.id === 'dance')!.onClick();
    expect(ran).toEqual(['dance']);
  });

  it('坐着 / 躺着时 Stand Up 仍在最前面，Skip 跟在后面', () => {
    const menu = buildPlayerMenu(host({ activeSeat: { kind: 'chair' } as never, moveStyle: 'skip', toggleSkipStyle: () => undefined }), 200, 300);
    expect(menu.actions.slice(0, 3).map((a) => a.id)).toEqual(['stand_up', 'dance', 'jump']);
    expect(menu.actions[3]).toMatchObject({ id: 'skip', active: true });
  });
});

describe('57 号 C13：拿车 / 还车不动全局移动风格', () => {
  it('57 Lane B: MoveSession.style 跨场景保留——推车只是这一程不蹦跳，还车就恢复；全局那一份 moveSession 不受影响', () => {
    const session = new MoveSession(() => 1000);
    session.style = 'skip';
    const nav = build2DNavGrid({ originX: 0, originY: 0, cols: 40, rows: 20, cellSize: 20, defaultWalkable: true });
    const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav, session });
    walker.setMoveAction('cart');
    walker.moveTo({ x: 250, y: 200 });
    expect(walker.skipping).toBe(false);
    expect(session.style).toBe('skip');
    walker.setMoveAction('free');
    expect(walker.skipping, '偏好还在：还车就恢复').toBe(true);
    expect(session.style).toBe('skip');
    expect(moveSession.style === 'normal' || moveSession.style === 'skip').toBe(true);
    // 只有固定双手的两种动作禁蹦跳；方向盘 / 托盘 / 持伞没有握点证据，照旧三种步态
    const fixed: readonly MoveAction[] = ['cart', 'trolley'];
    const freeHands: readonly MoveAction[] = ['free', 'wheel', 'tray', 'umbrella'];
    expect(fixed.every(isFixedHandsAction)).toBe(true);
    expect(freeHands.some(isFixedHandsAction)).toBe(false);
    expect(GAIT_COMPAT.cart.allowed).toEqual(['walk', 'run']);
    // 双击识别和兼容表无关：间隔照 49 号的 460
    const rec = new GroundTapRecognizer();
    expect(rec.tap({ x: 100, y: 100, at: 1000, map: 'home', pointer: 'touch' })).toBe('single');
    expect(rec.tap({ x: 104, y: 102, at: 1459, map: 'home', pointer: 'touch' })).toBe('double');
  });
});
