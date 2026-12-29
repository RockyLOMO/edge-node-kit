/**
 * 76 号 §2.1：全游戏统一 GPU 粒子层（PixiFxLayer）。
 *
 * - 预烘焙 12 种绘本微纹理（糖果彩纸、四角星光、爱心、肥皂泡、水滴、雪花、雨丝、落叶、蒸汽云、花瓣、光晕、涟漪环），
 *   白底可 tint 材质 + 2× resolution ImageSource（resource 保留 canvas，WebGL 上下文恢复时由 Pixi 自动重传）；
 * - 有界对象池（默认上限 600 粒子，槽位循环复用，零逐粒子 new Sprite / 零 DOM 节点 / 零 Canvas 2D 每帧重绘）；
 * - 不开 Pixi ticker、不开独立 rAF：统一由宿主 `SceneRuntime` 可见时钟（或共享 FX 可见时钟）调用 `update(dtMs)`；
 * - `emitConfetti` 内置 `eventId` 去重（LRU 256）、`firstTime`/`replayed` 与 `motionOn()`/`document.hidden` 守卫、单播防堆叠；
 * - 承载场景与世界内撒花/气泡等 GPU 粒子；替代 `feedback.ts` 往 `#fx-layer` 塞 emoji `<div>` 的旧 `burst`/`celebrate`（厨房首次成菜撒花反馈按用户 2026-12-30 决定由 `celebration.ts` 使用 `canvas-confetti`）。
 */
import { Container, ImageSource, Sprite, Texture } from 'pixi.js';
import { motionOn } from '../../feedback';

export type FxParticleKind =
  | 'confetti' | 'star' | 'heart' | 'bubble' | 'drop' | 'snow'
  | 'rain' | 'leaf' | 'steam' | 'petal' | 'glow' | 'ring';

export const FX_PARTICLE_KINDS: readonly FxParticleKind[] = [
  'confetti', 'star', 'heart', 'bubble', 'drop', 'snow',
  'rain', 'leaf', 'steam', 'petal', 'glow', 'ring',
];

const BAKE_PX = 64;
const BAKE_SCALE = 2;

interface FxTextureBank {
  readonly textures: Map<FxParticleKind, Texture>;
  refs: number;
}

let sharedFxBank: FxTextureBank | null = null;

function paintParticleTexture(ctx: CanvasRenderingContext2D, kind: FxParticleKind): void {
  const s = BAKE_PX * BAKE_SCALE;
  ctx.clearRect(0, 0, s, s);
  ctx.save();
  ctx.scale(BAKE_SCALE, BAKE_SCALE);
  ctx.translate(BAKE_PX / 2, BAKE_PX / 2);
  switch (kind) {
    case 'confetti': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.roundRect(-13, -8, 26, 16, 4);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.fillRect(-10, -5, 20, 4);
      break;
    }
    case 'star': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      for (let i = 0; i < 8; i += 1) {
        const r = i % 2 === 0 ? 27 : 8.5;
        const a = (i * Math.PI) / 4 - Math.PI / 2;
        if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'heart': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(0, 22);
      ctx.bezierCurveTo(-28, 4, -28, -20, -11, -20);
      ctx.bezierCurveTo(-3, -20, 0, -13, 0, -11);
      ctx.bezierCurveTo(0, -13, 3, -20, 11, -20);
      ctx.bezierCurveTo(28, -20, 28, 4, 0, 22);
      ctx.fill();
      break;
    }
    case 'bubble': {
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.lineWidth = 3.4;
      ctx.beginPath();
      ctx.arc(0, 0, 24, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, 0, 18, Math.PI * 1.12, Math.PI * 1.42);
      ctx.stroke();
      break;
    }
    case 'drop': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(0, -25);
      ctx.bezierCurveTo(16, -2, 21, 10, 14, 20);
      ctx.bezierCurveTo(6, 28, -6, 28, -14, 20);
      ctx.bezierCurveTo(-21, 10, -16, -2, 0, -25);
      ctx.fill();
      break;
    }
    case 'snow': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(0, 0, 18, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.8)';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      for (let i = 0; i < 3; i += 1) {
        const a = (i * Math.PI) / 3;
        ctx.beginPath();
        ctx.moveTo(-Math.cos(a) * 25, -Math.sin(a) * 25);
        ctx.lineTo(Math.cos(a) * 25, Math.sin(a) * 25);
        ctx.stroke();
      }
      break;
    }
    case 'rain': {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(5, -26);
      ctx.lineTo(-5, 26);
      ctx.stroke();
      break;
    }
    case 'leaf': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(0, -24);
      ctx.bezierCurveTo(24, -14, 24, 14, 0, 24);
      ctx.bezierCurveTo(-24, 14, -24, -14, 0, -24);
      ctx.fill();
      break;
    }
    case 'steam':
    case 'glow': {
      const grad = ctx.createRadialGradient(0, 0, 1, 0, 0, 29);
      grad.addColorStop(0, kind === 'glow' ? 'rgba(255,255,255,1)' : 'rgba(255,255,255,0.75)');
      grad.addColorStop(0.55, 'rgba(255,255,255,0.32)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, 29, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'petal': {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.ellipse(0, 0, 11, 22, 0.35, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'ring': {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.ellipse(0, 0, 26, 16, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/** 获取共享微纹理集（引用计数，释放归零后才销毁 GPU 纹理） */
export function acquireFxTextures(): ReadonlyMap<FxParticleKind, Texture> {
  if (!sharedFxBank) {
    const textures = new Map<FxParticleKind, Texture>();
    for (const kind of FX_PARTICLE_KINDS) {
      const canvas = document.createElement('canvas');
      canvas.width = BAKE_PX * BAKE_SCALE;
      canvas.height = BAKE_PX * BAKE_SCALE;
      const ctx = canvas.getContext('2d');
      if (ctx) paintParticleTexture(ctx, kind);
      const source = new ImageSource({ resource: canvas, resolution: BAKE_SCALE });
      source.scaleMode = 'linear';
      textures.set(kind, new Texture({ source, label: `fx-micro-${kind}` }));
    }
    sharedFxBank = { textures, refs: 0 };
  }
  sharedFxBank.refs += 1;
  return sharedFxBank.textures;
}

export function releaseFxTextures(): void {
  if (!sharedFxBank) return;
  sharedFxBank.refs = Math.max(0, sharedFxBank.refs - 1);
  if (sharedFxBank.refs === 0) {
    for (const tex of sharedFxBank.textures.values()) {
      tex.source.destroy();
      tex.destroy(false);
    }
    sharedFxBank = null;
  }
}

interface FxSlot {
  readonly sprite: Sprite;
  active: boolean;
  kind: FxParticleKind;
  ageMs: number;
  lifeMs: number;
  vx: number;
  vy: number;
  gravity: number;
  drag: number;
  rotV: number;
  wobbleAmp: number;
  wobbleFreq: number;
  phase: number;
  startScale: number;
  endScale: number;
  startAlpha: number;
  baseX: number;
  tag: string;
}

export interface FxWeatherState {
  readonly rain?: number;
  readonly snow?: number;
  readonly leaves?: number;
  readonly fireflies?: number;
}

export interface ConfettiEmitOptions {
  readonly eventId?: string;
  readonly firstTime?: boolean;
  readonly replayed?: boolean;
  readonly colors?: readonly number[];
  readonly countPerSide?: number;
  readonly tag?: string;
  readonly scale?: number;
}

const DEFAULT_CONFETTI_COLORS = [0xf8968f, 0x91d9bc, 0xffe49a, 0xa8d8ff, 0xd8b4fe, 0xffb3d9];
const DEFAULT_BURST_COLORS = [0xffd166, 0xf472b6, 0xa78bfa, 0x6ee7b7, 0x7dd3fc];

/** 粒子层默认视口（用于天气环境粒子生成范围） */
export interface FxViewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

let slotSeq = 0;

export class PixiFxLayer {
  readonly container: Container;
  private readonly textures: ReadonlyMap<FxParticleKind, Texture>;
  private readonly slots: FxSlot[] = [];
  private readonly activeSlots: FxSlot[] = [];
  private readonly freeSlots: FxSlot[] = [];
  private readonly seenEvents = new Set<string>();
  private readonly maxParticles: number;
  private lastConfettiAtMs = -Infinity;
  private clockMs = 0;
  private ambient: FxWeatherState = {};
  private ambientAccum = { rain: 0, snow: 0, leaves: 0, fireflies: 0 };
  private ambientRand = 1;
  private disposed = false;

  constructor(opts: { readonly maxParticles?: number; readonly label?: string } = {}) {
    this.maxParticles = Math.max(32, opts.maxParticles ?? 600);
    this.container = new Container({ label: opts.label ?? 'pixi-fx-layer', eventMode: 'none', sortableChildren: false });
    this.textures = acquireFxTextures();
  }

  get activeCount(): number {
    return this.activeSlots.length;
  }

  private makeSlot(): FxSlot | null {
    const idle = this.freeSlots.pop();
    if (idle) return idle;
    if (this.slots.length >= this.maxParticles) return null;
    const sprite = new Sprite({ texture: this.textures.get('star')!, eventMode: 'none', roundPixels: false });
    sprite.anchor.set(0.5, 0.5);
    sprite.visible = false;
    this.container.addChild(sprite);
    const slot: FxSlot = {
      sprite, active: false, kind: 'star', ageMs: 0, lifeMs: 1000,
      vx: 0, vy: 0, gravity: 0, drag: 0, rotV: 0, wobbleAmp: 0, wobbleFreq: 0, phase: 0,
      startScale: 1, endScale: 1, startAlpha: 1, baseX: 0, tag: '',
    };
    this.slots.push(slot);
    return slot;
  }

  private spawn(kind: FxParticleKind, x: number, y: number, init: Partial<FxSlot> & { color?: number; scale?: number; lifeMs?: number }): FxSlot | null {
    const slot = this.makeSlot();
    if (!slot) return null;
    slot.active = true;
    slot.kind = kind;
    slot.ageMs = 0;
    slot.lifeMs = init.lifeMs ?? 1000;
    slot.vx = init.vx ?? 0;
    slot.vy = init.vy ?? 0;
    slot.gravity = init.gravity ?? 0;
    slot.drag = init.drag ?? 0;
    slot.rotV = init.rotV ?? 0;
    slot.wobbleAmp = init.wobbleAmp ?? 0;
    slot.wobbleFreq = init.wobbleFreq ?? 3;
    slot.phase = init.phase ?? Math.random() * Math.PI * 2;
    const baseScale = (init.scale ?? 1) * 0.5;
    slot.startScale = init.startScale ?? baseScale;
    slot.endScale = init.endScale ?? slot.startScale;
    slot.startAlpha = init.startAlpha ?? 1;
    slot.baseX = x;
    slot.tag = init.tag ?? '';
    const sp = slot.sprite;
    sp.texture = this.textures.get(kind)!;
    sp.position.set(x, y);
    sp.rotation = init.phase ?? Math.random() * Math.PI * 2;
    sp.scale.set(slot.startScale, slot.startScale);
    sp.alpha = slot.startAlpha;
    sp.tint = init.color ?? 0xffffff;
    sp.blendMode = kind === 'glow' ? 'screen' : 'normal';
    sp.visible = true;
    this.activeSlots.push(slot);
    return slot;
  }

  /** 世界内/屏幕粒子池庆祝撒花（场景事件用）：eventId 去重 + 单播防堆叠 + 首获/回放/降动效守卫；厨房首次成菜反馈见 `celebration.ts` */
  emitConfetti(anchor: { x: number; y: number }, opts: ConfettiEmitOptions = {}): string | null {
    if (!motionOn() || (typeof document !== 'undefined' && document.hidden)) return null;
    if (opts.firstTime === false || opts.replayed === true) return null;
    if (opts.eventId !== undefined) {
      if (!opts.eventId || this.seenEvents.has(opts.eventId)) return null;
    }
    const now = this.clockMs;
    if (now - this.lastConfettiAtMs < 1100) return null;
    if (opts.eventId !== undefined) {
      this.seenEvents.add(opts.eventId);
      if (this.seenEvents.size > 256) this.seenEvents.delete(this.seenEvents.values().next().value!);
    }
    this.lastConfettiAtMs = now;
    const colors = opts.colors ?? DEFAULT_CONFETTI_COLORS;
    const perSide = Math.max(4, Math.min(32, opts.countPerSide ?? 14));
    const scale = opts.scale ?? 1;
    const tag = opts.tag ?? 'confetti';
    for (const side of [0, 1] as const) {
      const originX = anchor.x + (side === 0 ? -26 : 26) * scale;
      for (let i = 0; i < perSide; i += 1) {
        const angleDeg = side === 0 ? 63 : 117;
        const spread = ((i + 0.5) / perSide - 0.5) * 48;
        const speed = (260 + Math.random() * 120) * scale;
        const theta = (angleDeg + spread) * (Math.PI / 180);
        const vx = Math.cos(theta) * speed;
        const vy = -Math.sin(theta) * speed;
        this.spawn('confetti', originX, anchor.y, {
          vx, vy, gravity: 460, drag: 1.4, lifeMs: 1250 + Math.random() * 250,
          rotV: (Math.random() - 0.5) * 12, startScale: 0.5 * scale, endScale: 0.42 * scale,
          color: colors[i % colors.length], phase: Math.random() * Math.PI, tag,
        });
      }
    }
    return opts.eventId ?? `burst-${++slotSeq}`;
  }

  /** 星光 / 爱心 / 彩纸环绕绽放（替代 feedback.ts 旧 burst / celebrate） */
  emitBurst(
    anchor: { x: number; y: number },
    opts: { count?: number; kinds?: readonly FxParticleKind[]; colors?: readonly number[]; speed?: number; radius?: number } = {},
  ): number {
    if (!motionOn()) return 0;
    const count = Math.max(1, Math.min(48, opts.count ?? 14));
    const kinds = opts.kinds ?? ['star', 'heart', 'star', 'petal'];
    const colors = opts.colors ?? DEFAULT_BURST_COLORS;
    let emitted = 0;
    for (let i = 0; i < count; i += 1) {
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const speed = (opts.speed ?? 150) * (0.75 + Math.random() * 0.5);
      if (this.spawn(kinds[i % kinds.length]!, anchor.x, anchor.y, {
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 40,
        gravity: 260, drag: 1.8, lifeMs: 1050 + Math.random() * 180,
        startScale: 0.42, endScale: 0.26, rotV: (Math.random() - 0.5) * 4,
        color: colors[i % colors.length], tag: 'burst',
      })) emitted += 1;
    }
    return emitted;
  }

  emitBubble(x: number, y: number, opts: { scale?: number; lifeMs?: number; vy?: number } = {}): void {
    if (!motionOn()) return;
    this.spawn('bubble', x, y, {
      vx: (Math.random() - 0.5) * 14, vy: opts.vy ?? -34 - Math.random() * 22, gravity: -10,
      lifeMs: opts.lifeMs ?? 2200, wobbleAmp: 6, wobbleFreq: 2.4, startScale: (opts.scale ?? 0.6) * 0.5, endScale: (opts.scale ?? 0.6) * 0.62,
      startAlpha: 0.9, tag: 'bubble',
    });
  }

  /** 小屋洗澡彩虹泡泡：GPU 对象池粒子，tag='bath-bubble' 支持纯数学点击戳破 */
  emitBathBubbles(cx: number, cy: number, count = 7): number {
    if (!motionOn()) return 0;
    const tints = [0xf472b6, 0x38bdf8, 0xa855f7, 0x34d399, 0xfbbf24];
    let emitted = 0;
    for (let i = 0; i < count; i += 1) {
      const r = 10 + (i % 3) * 2.5;
      const scale = r / 24;
      const x = cx + (Math.random() - 0.5) * 86;
      const y = cy - 10 + (Math.random() - 0.5) * 32;
      if (this.spawn('bubble', x, y, {
        vx: (Math.random() - 0.5) * 18, vy: -(34 + Math.random() * 22), gravity: -8,
        lifeMs: 3600 + Math.random() * 1100, wobbleAmp: 6, wobbleFreq: 2.4,
        startScale: scale * 0.85, endScale: scale * 1.05, startAlpha: 0.95,
        color: tints[i % tints.length], tag: 'bath-bubble',
      })) emitted += 1;
    }
    return emitted;
  }

  bathBubblePositions(): Array<{ x: number; y: number }> {
    const out: Array<{ x: number; y: number }> = [];
    for (const s of this.activeSlots) if (s.tag === 'bath-bubble') out.push({ x: s.sprite.x, y: s.sprite.y });
    return out;
  }

  bathBubbleCount(): number {
    let n = 0;
    for (const s of this.activeSlots) if (s.tag === 'bath-bubble') n += 1;
    return n;
  }

  /** 纯数学戳破距 (x,y) 最近的洗澡泡泡（替代 SVG 节点 pointerdown 命中），命中返回泡泡位置供溅水花 */
  popBathBubbleNear(x: number, y: number, maxDist = 24): { x: number; y: number } | null {
    let bestIdx = -1;
    let bestD = maxDist;
    for (let i = 0; i < this.activeSlots.length; i += 1) {
      const s = this.activeSlots[i]!;
      if (s.tag !== 'bath-bubble') continue;
      const d = Math.hypot(s.sprite.x - x, s.sprite.y - y);
      if (d <= bestD) { bestD = d; bestIdx = i; }
    }
    if (bestIdx < 0) return null;
    const s = this.activeSlots[bestIdx]!;
    const out = { x: s.sprite.x, y: s.sprite.y };
    this.deactivate(bestIdx);
    return out;
  }

  /** 点击戳破泡泡 / 水花四溅 */
  emitSplash(x: number, y: number, opts: { count?: number; color?: number } = {}): void {
    if (!motionOn()) return;
    const n = opts.count ?? 9;
    for (let i = 0; i < n; i += 1) {
      const a = (Math.PI * 2 * i) / n;
      this.spawn('drop', x, y, {
        vx: Math.cos(a) * 95, vy: Math.sin(a) * 85 - 40, gravity: 420, lifeMs: 560,
        startScale: 0.3, endScale: 0.12, color: opts.color ?? 0x9be7ff, tag: 'splash',
      });
    }
    this.spawn('ring', x, y, { lifeMs: 360, startScale: 0.25, endScale: 0.9, startAlpha: 0.85, color: 0xbaf0ff, tag: 'splash' });
  }

  emitRipple(x: number, y: number, opts: { scale?: number; color?: number } = {}): void {
    if (!motionOn()) return;
    this.spawn('ring', x, y, { lifeMs: 1300, startScale: 0.25 * (opts.scale ?? 1), endScale: 1.15 * (opts.scale ?? 1), startAlpha: 0.55, color: opts.color ?? 0xd8f6ff, tag: 'ripple' });
  }

  emitDust(x: number, y: number): void {
    if (!motionOn()) return;
    for (let i = 0; i < 3; i += 1) {
      this.spawn('steam', x + (Math.random() - 0.5) * 10, y - 2, {
        vx: (Math.random() - 0.5) * 36, vy: -14 - Math.random() * 14, lifeMs: 520,
        startScale: 0.22, endScale: 0.55, startAlpha: 0.42, color: 0xf6e7d3, tag: 'dust',
      });
    }
  }

  emitSteam(x: number, y: number, opts: { color?: number; scale?: number; alpha?: number } = {}): void {
    if (!motionOn()) return;
    this.spawn('steam', x, y, {
      vx: (Math.random() - 0.5) * 16, vy: -28 - Math.random() * 18, lifeMs: 1400,
      startScale: 0.25 * (opts.scale ?? 1), endScale: 0.95 * (opts.scale ?? 1), startAlpha: opts.alpha ?? 0.48,
      color: opts.color ?? 0xffffff, tag: 'steam',
    });
  }

  emitSparkle(x: number, y: number, color = 0xfff3a8): void {
    if (!motionOn()) return;
    this.spawn('star', x, y, {
      vx: (Math.random() - 0.5) * 30, vy: -22 - Math.random() * 30, gravity: -8, lifeMs: 900,
      startScale: 0.42, endScale: 0.05, color, rotV: 2, tag: 'sparkle',
    });
  }

  /** 柔和径向辉光脉冲（screen 混合，用于扫码绿光、暖光呼吸、魔力高光） */
  emitGlowPulse(x: number, y: number, opts: { color?: number; scale?: number; lifeMs?: number; alpha?: number } = {}): void {
    if (!motionOn()) return;
    this.spawn('glow', x, y, {
      vx: 0, vy: -4, lifeMs: opts.lifeMs ?? 520,
      startScale: 0.55 * (opts.scale ?? 1), endScale: 1.25 * (opts.scale ?? 1),
      startAlpha: opts.alpha ?? 0.85, color: opts.color ?? 0xffe6a3, tag: 'glow-pulse',
    });
  }

  /** 观众欢呼：爱心与星星飘浮粒子（T 台走秀 / 观众席） */
  emitCheerHearts(x: number, y: number, count = 4): void {
    if (!motionOn()) return;
    const colors = [0xff7aa8, 0xffb3c9, 0xffd66b, 0xf59ec4];
    for (let i = 0; i < Math.max(1, Math.min(16, count)); i += 1) {
      this.spawn(i % 2 === 0 ? 'heart' : 'star', x + (Math.random() - 0.5) * 32, y + (Math.random() - 0.5) * 10, {
        vx: (Math.random() - 0.5) * 36, vy: -(58 + Math.random() * 46), gravity: -24, drag: 1.1, lifeMs: 1050 + Math.random() * 250,
        startScale: 0.3, endScale: 0.2, rotV: (Math.random() - 0.5) * 2, startAlpha: 0.95,
        color: colors[i % colors.length], tag: 'cheer',
      });
    }
  }

  /** 时尚馆试衣变身：星光 + 花瓣环形绽放 */
  emitTransformBurst(x: number, y: number): void {
    this.emitBurst({ x, y }, { count: 22, kinds: ['star', 'petal', 'heart'], colors: [0xffe28a, 0xff9ecb, 0xc4b5fd, 0x8ef0d2], speed: 210 });
  }

  /** 供置顶屏幕呈现器直接绘制同一粒子池（零对象分配遍历内部槽位） */
  forEachActiveParticle(cb: (kind: FxParticleKind, x: number, y: number, scaleX: number, scaleY: number, rotation: number, alpha: number, tint: number) => void): void {
    for (let i = 0; i < this.activeSlots.length; i += 1) {
      const s = this.activeSlots[i]!;
      const sp = s.sprite;
      cb(s.kind, sp.x, sp.y, sp.scale.x, sp.scale.y, sp.rotation, sp.alpha, sp.tint);
    }
  }

  /** 取预烘焙纹理的源 canvas 与逻辑尺寸（76 号屏幕 FX 2D 画布直接 drawImage 复用，绝不重画位图） */
  textureInfo(kind: FxParticleKind): { canvas: HTMLCanvasElement | null; logicalWidth: number; logicalHeight: number } {
    const t = this.textures.get(kind);
    const res = t?.source?.resource as HTMLCanvasElement | undefined;
    return { canvas: res && typeof res.getContext === 'function' ? res : null, logicalWidth: t?.width ?? BAKE_PX, logicalHeight: t?.height ?? BAKE_PX };
  }

  setAmbient(ambient: FxWeatherState): void {
    this.ambient = { ...ambient };
  }

  clearTag(tag: string): void {
    for (let i = this.activeSlots.length - 1; i >= 0; i -= 1) {
      const slot = this.activeSlots[i]!;
      if (slot.tag === tag) this.deactivate(i);
    }
  }

  clear(): void {
    for (let i = this.activeSlots.length - 1; i >= 0; i -= 1) this.deactivate(i);
  }

  private deactivate(index: number): void {
    const slot = this.activeSlots[index]!;
    slot.active = false;
    slot.sprite.visible = false;
    slot.tag = '';
    const last = this.activeSlots.pop()!;
    if (index < this.activeSlots.length) this.activeSlots[index] = last;
    this.freeSlots.push(slot);
  }

  /** 唯一推进入口：由 SceneRuntime 可见时钟调用 */
  update(dtMs: number, viewRect?: FxViewRect): void {
    if (this.disposed) return;
    const dt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(100, dtMs) : 0;
    this.clockMs += dt;
    if (!motionOn()) {
      this.clear();
      return;
    }
    if (viewRect) this.emitAmbient(dt, viewRect);

    for (let i = this.activeSlots.length - 1; i >= 0; i -= 1) {
      const s = this.activeSlots[i]!;
      s.ageMs += dt;
      if (s.ageMs >= s.lifeMs) {
        this.deactivate(i);
        continue;
      }
      const t = s.ageMs / s.lifeMs;
      const dtSec = dt / 1000;
      const damp = Math.max(0, 1 - s.drag * dtSec);
      s.vx *= damp;
      s.vy = s.vy * damp + s.gravity * dtSec;
      let x = s.sprite.x + s.vx * dtSec;
      const y = s.sprite.y + s.vy * dtSec;
      if (s.wobbleAmp) {
        s.phase += (s.wobbleFreq * Math.PI * 2 * dtSec);
        x = s.baseX + Math.sin(s.phase) * s.wobbleAmp + s.vx * (s.ageMs / 1000);
      }
      s.sprite.x = x;
      s.sprite.y = y;
      s.sprite.rotation += s.rotV * dtSec;
      const sc = s.startScale + (s.endScale - s.startScale) * t;
      s.sprite.scale.set(sc, sc);
      s.sprite.alpha = s.startAlpha * (1 - t * t);
    }
  }

  private emitAmbient(dtMs: number, rect: FxViewRect): void {
    this.ambientRand = (this.ambientRand * 16807) % 2147483647;
    const rand = (): number => {
      this.ambientRand = (this.ambientRand * 16807) % 2147483647;
      return (this.ambientRand - 1) / 2147483646;
    };
    const sec = dtMs / 1000;
    const rates = {
      rain: (this.ambient.rain ?? 0) * 110,
      snow: (this.ambient.snow ?? 0) * 32,
      leaves: (this.ambient.leaves ?? 0) * 5,
      fireflies: (this.ambient.fireflies ?? 0) * 6,
    };
    for (const key of ['rain', 'snow', 'leaves', 'fireflies'] as const) {
      this.ambientAccum[key] += rates[key] * sec;
      while (this.ambientAccum[key] >= 1) {
        this.ambientAccum[key] -= 1;
        const x = rect.x + rand() * rect.width;
        const y = key === 'fireflies' ? rect.y + rect.height * (0.4 + rand() * 0.6) : rect.y - 20;
        if (key === 'rain') {
          this.spawn('rain', x, y, { vx: -70, vy: 620, lifeMs: 1200, startScale: 0.45, endScale: 0.45, startAlpha: 0.55, color: 0xbde4ff, tag: 'ambient' });
        } else if (key === 'snow') {
          this.spawn('snow', x, y, { vx: -14, vy: 68 + rand() * 40, lifeMs: 7000, wobbleAmp: 22, wobbleFreq: 0.5, startScale: 0.22, endScale: 0.2, startAlpha: 0.88, color: 0xffffff, tag: 'ambient' });
        } else if (key === 'leaves') {
          this.spawn('leaf', x, y, { vx: -28 + rand() * 20, vy: 55 + rand() * 30, lifeMs: 7500, wobbleAmp: 28, wobbleFreq: 0.4, rotV: 1.8, startScale: 0.34, endScale: 0.3, color: [0xf6b26b, 0xf28c8c, 0xa9d18e][Math.floor(rand() * 3)]!, tag: 'ambient' });
        } else {
          this.spawn('glow', x, y, { vx: (rand() - 0.5) * 24, vy: -8 - rand() * 14, lifeMs: 2800, startScale: 0.24, endScale: 0.1, startAlpha: 0.85, color: 0xfff59d, tag: 'ambient' });
        }
      }
    }
  }

  stats(): { readonly active: number; readonly pooled: number; readonly maxParticles: number; readonly seenEvents: number; readonly microTextures: number } {
    return {
      active: this.activeSlots.length,
      pooled: this.slots.length,
      maxParticles: this.maxParticles,
      seenEvents: this.seenEvents.size,
      microTextures: this.textures.size,
    };
  }

  /** 测试 / 自检用：清空 eventId 去重表（新场景或 20 轮自检隔离） */
  resetEventIds(): void {
    this.seenEvents.clear();
    this.lastConfettiAtMs = -Infinity;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.container.removeFromParent();
    this.container.destroy({ children: true, texture: false, textureSource: false });
    this.slots.length = 0;
    this.freeSlots.length = 0;
    releaseFxTextures();
  }
}
