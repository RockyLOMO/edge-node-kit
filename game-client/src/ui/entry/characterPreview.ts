import { buildHomeStarterLayout } from '../../core/home/homeStarterLayout';
/**
 * 51 号只读角色创建预览组件（CharacterPreview）。
 *
 * - 只接收只读快照 { look, themeId, petKind, petColor, nickname, step, motion }；
 * - 直接复用 renderCharacter4DirInner / renderPetSVG / renderRoomSVG，不启动 SceneRuntime、寻路或写入存档；
 * - 角色渲染异常时保留上一帧并显示可读提示，不阻断建号流程；
 * - 四向朝向一次画好，切换只改 data-facing / 镜像，和真实场景走同一套 base.css 朝向规则；
 * - 站立 / 走 / 跑是真实步态：ActorMotionController 输出步态快照，由 CharacterPreviewPixi（Pixi 2.5D ActorPixiRig）
 *   统一上屏；静态四向 SVG 保留为外观 DOM 合同（data-garment / linearGradient）与无 WebGL 静态兜底，不再用旧 DOM 步态补丁或 CSS 关键帧。
 */
import type { Content } from '../../core/content';
import { themeOf } from '../../core/save/default';
import type { FacingDir, Look, PetKind } from '../../core/types';
import { renderCharacter4DirInner, renderCharacterRigPartSources } from '../../renderers/actor/character';
import type { CharacterRigPartSources } from '../../renderers/actor/character';
import { renderPetSVG } from '../../renderers/actor/pets';
import { renderRoomSVG } from '../../renderers/home/roomScene';
import { ActorMotionController } from '../../core/scene/movement/actorMotion';
import { REDUCED_MOTION_GAIT_SCALE } from '../../core/scene/movement/gait';
import { humanFootprintKindOf, type FootprintKind } from '../../core/scene/movement/footsteps';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../core/scene/navigation/spatialAnchors';
import { motionOn } from '../feedback';
import { CharacterPreviewPixi } from './characterPreviewPixi';
import { h, svgNode } from '../dom';
import { candyBtn } from '../feedback';

export interface CharacterPreviewState {
  readonly look: Look;
  readonly themeId: string;
  readonly petKind: PetKind;
  readonly petColor: string;
  readonly nickname: string;
  readonly step: number;
  /** 55 号创建页预览动作：站立 / 走 / 跑（只影响预览表现，不写存档） */
  readonly motion?: PreviewMotion;
}

export type PreviewMotion = 'stand' | 'walk' | 'run';

export interface CharacterPreviewHandle {
  readonly root: HTMLElement;
  update(state: CharacterPreviewState): void;
  dispose(): void;
}

const FACINGS: readonly FacingDir[] = ['down', 'right', 'up', 'left'];
const FACING_LABELS: Record<FacingDir, { zh: string; en: string }> = {
  down: { zh: '正面', en: 'Front view.' },
  right: { zh: '右侧', en: 'Right view.' },
  up: { zh: '背面', en: 'Back view.' },
  left: { zh: '左侧', en: 'Left view.' },
};

const SVG_NS = 'http://www.w3.org/2000/svg';
/**
 * 预览用的小屋世界比例（roomScene 的 data-actor-scale）。
 * 步态位移按世界单位解算成角色画布像素，比例必须和角色真正生活的场景一致，否则迈步幅度会和游戏里不一样。
 */
const PREVIEW_ACTOR_SCALE = 0.33;
/** 预览里人物「原地走」的地面：不产脚印，只驱动相位 */
const PREVIEW_SURFACE = 'home_wood' as const;

const attr = (value: string): string =>
  value.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ?? ch);

export interface CharacterPreviewOptions {
  readonly onRotate?: (facing: FacingDir, voiceEn: string) => void;
}

const ROTATE_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5M20 4v4.5h-4.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.5M4 20v-4.5h4.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function stepBackdropSvg(step: number): string {
  if (step === 1) {
    // 梳妆镜框背景
    return `<svg viewBox="0 0 360 360" class="preview-step-svg" aria-hidden="true">
      <rect width="360" height="360" fill="#FFF1F7"/>
      <ellipse cx="180" cy="176" rx="116" ry="136" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="8"/>
      <ellipse cx="180" cy="176" rx="104" ry="124" fill="#FFF9FE" stroke="#FDE047" stroke-width="2.5" stroke-dasharray="6 5"/>
      <rect y="302" width="360" height="58" fill="#FDE6F0"/>
    </svg>`;
  }
  if (step === 2) {
    // 衣帽间柔和拱窗
    return `<svg viewBox="0 0 360 360" class="preview-step-svg" aria-hidden="true">
      <rect width="360" height="360" fill="#FCEBF4"/>
      <rect x="42" y="40" width="96" height="148" rx="48" fill="#E0F2FE" stroke="#E2B9D5" stroke-width="6"/>
      <line x1="90" y1="40" x2="90" y2="188" stroke="#E2B9D5" stroke-width="4"/>
      <line x1="42" y1="116" x2="138" y2="116" stroke="#E2B9D5" stroke-width="4"/>
      <rect y="286" width="360" height="74" fill="#EDD6BC"/>
    </svg>`;
  }
  if (step === 4) {
    // 宠物草地小院概念背景
    return `<svg viewBox="0 0 360 360" class="preview-step-svg" aria-hidden="true">
      <rect width="360" height="360" fill="#DDF3FC"/>
      <circle cx="290" cy="64" r="30" fill="#FEF08A"/>
      <path d="M0 246 Q90 212 180 242 Q270 214 360 240 L360 360 L0 360 Z" fill="#A9D9A0"/>
      <circle cx="52" cy="306" r="6" fill="#F9A8D4"/><circle cx="308" cy="316" r="6" fill="#C4B5FD"/>
    </svg>`;
  }
  // 默认小镇欢迎广场（步 0 / 5）
  return `<svg viewBox="0 0 360 360" class="preview-step-svg" aria-hidden="true">
    <rect width="360" height="360" fill="#EAF6FF"/>
    <ellipse cx="80" cy="68" rx="42" ry="18" fill="#FFFFFF" opacity="0.9"/>
    <ellipse cx="276" cy="84" rx="46" ry="18" fill="#FFFFFF" opacity="0.85"/>
    <path d="M0 264 Q180 236 360 264 L360 360 L0 360 Z" fill="#BFE4B8"/>
    <ellipse cx="180" cy="316" rx="116" ry="22" fill="#F5E5C9"/>
  </svg>`;
}

export function createCharacterPreview(
  content: Content,
  initial: CharacterPreviewState,
  opts: CharacterPreviewOptions = {},
): CharacterPreviewHandle {
  let state = initial;
  let facingIdx = 0;
  let motion: PreviewMotion = initial.motion ?? 'stand';
  /** 真实步态：和场景里同一个控制器 + 绑定器，预览只是不写存档、不产脚印 */
  const controller = new ActorMotionController();
  let footprintKind: FootprintKind = 'human_shoe';
  let artKey = '';
  let bundleKey = '';
  let bundle: CharacterRigPartSources | null = null;
  let rafId = 0;
  let lastMs = 0;
  let clockMs = 0;
  let travel = 0;
  let disposed = false;
  let pixiUnavailable = false;

  const backdropHost = h('div', { class: 'create-preview-backdrop', 'aria-hidden': 'true' });
  const roomHost = h('div', { class: 'create-preview-room', 'aria-hidden': 'true' });
  const charHost = h('div', { class: 'create-preview-stage', 'data-preview': 'character' });
  charHost.style.position = 'relative';
  const pixiPreview = new CharacterPreviewPixi(() => {
    if (!disposed && poseIsStandLike() && !pixiUnavailable) applyEngineVisibility();
  });
  function poseIsStandLike(): boolean {
    return state.step !== 5;
  }
  const petHost = h('div', { class: 'create-preview-pet', 'aria-hidden': 'true' });
  const nameBadge = h('div', { class: 'create-preview-name', 'data-preview': 'name' }, initial.nickname);
  const errorNote = h('p', { class: 'create-preview-error', hidden: true }, '');

  const motionButtons = (['stand', 'walk', 'run'] as const).map((id) => {
    const labels: Record<PreviewMotion, { button: string; aria: string }> = {
      stand: { button: '站立', aria: '站立预览' },
      walk: { button: '🚶 走', aria: '走路预览' },
      run: { button: '🏃 跑', aria: '跑步预览' },
    };
    return candyBtn(
      labels[id].button,
      id === 'stand' ? 'pink' : 'cream',
      () => {
        motion = id;
        paint();
      },
      { class: 'btn-sm create-motion-btn', 'data-preview-motion': id, 'aria-label': labels[id].aria },
    );
  });

  const rotateBtn = candyBtn(
    h('span', { class: 'row-inline' }, svgNode(ROTATE_ICON), h('span', null, 'Rotate · 正面')),
    'cream',
    () => {
      facingIdx = (facingIdx + 1) % FACINGS.length;
      const facing = FACINGS[facingIdx];
      paint();
      opts.onRotate?.(facing, FACING_LABELS[facing].en);
    },
    { class: 'btn-sm create-rotate-btn', 'aria-label': '切换角色预览朝向' },
  );

  const root = h(
    'section',
    { class: 'create-preview' },
    backdropHost,
    roomHost,
    h('div', { class: 'create-preview-actors' }, charHost, petHost),
    h('div', { class: 'create-preview-footer' }, nameBadge, h('div', { class: 'create-preview-controls', 'data-preview-controls': 'true' }, ...motionButtons, rotateBtn)),
    errorNote,
  );

  const stopMotion = (): void => {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    lastMs = 0;
  };

  /** 每帧按真实速度推进一段虚拟路程，步态相位、落脚、摆臂、服饰随动全部由 core/scene/gait.ts 解算 */
  const syncOverlayBox = (): void => {
    const svg = charHost.querySelector('svg');
    if (svg) pixiPreview.alignToSvg(svg, charHost);
  };

  const pushPixiState = (continuous: boolean): void => {
    const facing = FACINGS[facingIdx];
    if (!bundle || disposed || pixiUnavailable || !poseIsStandLike()) return;
    const bType = state.look?.appearance?.bodyType ?? 'girl';
    pixiPreview.setCanvasVisible(true);
    pixiPreview.sync({
      bundleKey,
      bundle,
      bodyType: bType,
      facing,
      state: controller.state,
      continuous,
      motionScale: motionOn() ? 1 : REDUCED_MOTION_GAIT_SCALE,
    });
    applyEngineVisibility();
  };

  const applyEngineVisibility = (): void => {
    const svg = charHost.querySelector('svg') as SVGSVGElement | null;
    const usePixi = Boolean(poseIsStandLike() && !pixiUnavailable && !pixiPreview.failed);
    charHost.dataset.previewEngine = usePixi && pixiPreview.presented ? 'pixi' : 'svg';
    if (svg) {
      const hideSvg = usePixi && pixiPreview.presented;
      svg.style.opacity = hideSvg ? '0' : '';
    }
    pixiPreview.setCanvasVisible(usePixi);
  };

  const frame = (now: number): void => {
    rafId = 0;
    if (disposed || motion === 'stand' || !poseIsStandLike()) return;
    const dt = lastMs ? Math.min(120, Math.max(0, now - lastMs)) : 0;
    lastMs = now;
    clockMs += dt;
    travel += (dt * (motion === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED)) / 1000;
    controller.advance(
      { key: 'create-preview', kind: footprintKind, moving: true, visible: true, surface: PREVIEW_SURFACE, gait: motion, x: travel, y: 0 },
      clockMs,
    );
    pushPixiState(true);
    rafId = requestAnimationFrame(frame);
  };

  const syncMotion = (): void => {
    if (disposed || !poseIsStandLike()) {
      stopMotion();
      controller.advance(
        { key: 'create-preview', kind: footprintKind, moving: false, visible: true, surface: PREVIEW_SURFACE, gait: 'walk', x: 0, y: 0 },
        clockMs,
      );
      controller.state.blend = 0;
      pixiPreview.setCanvasVisible(false);
      applyEngineVisibility();
      return;
    }
    if (motion === 'stand') {
      stopMotion();
      // 从当前步态相位平滑停到静止站立帧（blend=0 静止站立，不残留半步）
      controller.advance(
        { key: 'create-preview', kind: footprintKind, moving: false, visible: true, surface: PREVIEW_SURFACE, gait: 'walk', x: 0, y: 0 },
        clockMs,
      );
      controller.state.blend = 0;
      pushPixiState(false);
      return;
    }
    if (!rafId) rafId = requestAnimationFrame(frame);
  };

  const paint = (): void => {
    const theme = themeOf(content, state.themeId);
    const facing = FACINGS[facingIdx];
    root.dataset.step = String(state.step);
    root.dataset.facing = facing;
    root.dataset.motion = motion;
    charHost.dataset.motion = motion;
    root.style.background = `linear-gradient(180deg, ${theme.wall} 0%, #FFFFFF 62%, ${theme.floor} 100%)`;
    nameBadge.textContent = state.nickname || '…';
    for (const btn of motionButtons) {
      const active = btn.getAttribute('data-preview-motion') === motion;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.className = btn.className.replace(/s*pink|s*cream/, '');
      btn.classList.add(active ? 'pink' : 'cream');
    }
    const labelSpan = rotateBtn.querySelector('.row-inline > span:last-child');
    if (labelSpan) labelSpan.textContent = `Rotate · ${FACING_LABELS[facing].zh}`;

    if (state.step >= 3) {
      backdropHost.innerHTML = '';
      try {
        // 54 号五区大宅：预览用同一份完整初始布局 + 真实大宅渲染（默认小屋镜头看客厅/卧室/宠物区），
        // 不再按 54 号前的 10 列小屋过滤掉卧室负列和 10 列外的宠物设施
        roomHost.innerHTML = renderRoomSVG(
          content,
          {
            roomId: 'preview:home',
            characterId: 'preview',
            themeId: state.themeId,
            furniture: buildHomeStarterLayout(content, state.petKind, 0).placed,
            ambience: { time: 'day', weather: 'sunny' },
            petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
            layouts: [],
          },
          { mode: 'play', liveSim: true },
        ).replace('<svg ', '<svg tabindex="-1" focusable="false" ');
      } catch {
        roomHost.innerHTML = '';
      }
    } else {
      roomHost.innerHTML = '';
      backdropHost.innerHTML = stepBackdropSvg(state.step);
    }

    const pose = state.step === 5 ? 'wave' : 'stand';
    const nextArtKey = `${pose}#${JSON.stringify(state.look ?? null)}`;
    if (nextArtKey !== artKey) {
      artKey = nextArtKey;
      try {
        const art = renderCharacter4DirInner(state.look, content, {
          pose,
          expression: state.step === 5 ? 'happy' : 'smile',
        });
        charHost.innerHTML =
          `<svg viewBox="0 0 320 400" xmlns="${SVG_NS}" class="character-svg room-character" role="img">` +
          `<g class="char-flip"><g class="char-anim"><g data-actor-scale="${PREVIEW_ACTOR_SCALE}">${art}</g></g></g></svg>`;
        bundle = renderCharacterRigPartSources(state.look, content, {
          expression: state.step === 5 ? 'happy' : 'smile',
        });
        bundleKey = `${JSON.stringify(state.look ?? null)}#${pose}#${state.step === 5}`;
        footprintKind = humanFootprintKindOf(state.look?.outfit, content);
        errorNote.hidden = true;
      } catch {
        bundle = null;
        charHost.innerHTML = '';
        errorNote.hidden = false;
        errorNote.textContent = '角色预览暂不可用，不影响继续创建';
      }
    }
    pixiPreview.alignToSvg(charHost.querySelector('svg') as SVGSVGElement, charHost);
    const svg = charHost.querySelector('svg');
    if (svg) {
      svg.setAttribute('data-facing', facing);
      svg.setAttribute('aria-label', attr(state.nickname || '角色预览'));
      // 朝左：对称外观整体镜像；不对称外观另有 dir-side-left 层（base.css 只显示自己那一层）
      svg.querySelector('.char-flip')?.setAttribute('transform', facing === 'left' ? 'translate(320 0) scale(-1 1)' : 'translate(0 0)');
    }
    applyEngineVisibility();
    syncMotion();

    try {
      const petDef = content.petDef(state.petKind);
      petHost.innerHTML = petDef ? renderPetSVG(state.petKind, petDef, { size: state.step === 4 ? 108 : 88, color: state.petColor, happy: true }) : '';
    } catch {
      petHost.innerHTML = '';
    }
  };

  paint();

  const onResize = (): void => { syncOverlayBox(); };
  window.addEventListener('resize', onResize);

  return {
    root,
    update(nextState: CharacterPreviewState) {
      state = nextState;
      paint();
    },
    dispose() {
      disposed = true;
      stopMotion();
      window.removeEventListener('resize', onResize);
      pixiPreview.dispose();
      root.remove();
    },
  };
}
