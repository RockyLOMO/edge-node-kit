/**
 * 屏外主角边缘指示器（OffscreenPlayerIndicator，Doc 37 §9.2 + 用户批准 P0 补充项 #3）。
 *
 * 取消普通走路自动追镜后，只要主角不在当前视口内（尤其是正走向另一区域或玩家手动切区浏览时），
 * 在对应方向视口边缘显示带小箭头的迷你主角头像；点击等价于 Find Me 平滑聚焦主角，绝不强拉镜头。
 */
import type { SafeInsets } from '../../../core/scene/interaction/panelLayout';
import { h, mount } from '../../dom';
import type { SceneScope } from '../../scope';

export interface OffscreenIndicatorInput {
  readonly playerLogicalX: number;
  readonly playerLogicalY: number;
  readonly stageW: number;
  readonly stageH: number;
  readonly isMoving: boolean;
  readonly safeInsets?: SafeInsets;
  readonly hudBottom?: number;
  /** 调用方要求隐藏（例如 48 号：主角在公交车上，人不在地面上，不指人） */
  readonly hidden?: boolean;
}

export interface OffscreenIndicatorPose {
  readonly visible: boolean;
  readonly x: number;
  readonly y: number;
  readonly edge: 'left' | 'right' | 'top' | 'bottom';
  readonly arrow: string;
  readonly angleDeg: number;
}

/** 纯几何计算：判断主角是否离屏并求视口安全边缘上的精确贴边位置与指向箭头 */
export function computeOffscreenIndicatorPose(input: OffscreenIndicatorInput): OffscreenIndicatorPose {
  const { playerLogicalX: px, playerLogicalY: py, stageW, stageH } = input;
  const safe = input.safeInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const padX = 28;
  const padTop = Math.max(safe.top + 12, (input.hudBottom ?? 46) + 12);
  const padBottom = safe.bottom + 28;
  const padLeft = safe.left + padX;
  const padRight = safe.right + padX;

  // 调用方要求隐藏，或主角在视口可视区内 → 隐藏指示器
  if (input.hidden || (px >= 12 && px <= stageW - 12 && py >= 12 && py <= stageH - 12)) {
    return { visible: false, x: px, y: py, edge: 'left', arrow: '‹', angleDeg: 180 };
  }

  const cx = stageW * 0.5;
  const cy = (padTop + (stageH - padBottom)) * 0.5;
  const dx = px - cx;
  const dy = py - cy;
  const halfW = Math.max(40, (stageW - padLeft - padRight) * 0.5 - 24);
  const halfH = Math.max(36, (stageH - padTop - padBottom) * 0.5 - 24);

  const tx = Math.abs(dx) > 0.001 ? halfW / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 0.001 ? halfH / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty, 1);

  const x = Math.max(padLeft + 24, Math.min(stageW - padRight - 24, cx + dx * t));
  const y = Math.max(padTop + 24, Math.min(stageH - padBottom - 24, cy + dy * t));

  const angleRad = Math.atan2(dy, dx);
  const angleDeg = (angleRad * 180) / Math.PI;
  const edge: OffscreenIndicatorPose['edge'] =
    tx <= ty ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'top' : 'bottom';

  let arrow = '›';
  if (angleDeg >= -22.5 && angleDeg < 22.5) arrow = '›';
  else if (angleDeg >= 22.5 && angleDeg < 67.5) arrow = '↘';
  else if (angleDeg >= 67.5 && angleDeg < 112.5) arrow = '↓';
  else if (angleDeg >= 112.5 && angleDeg < 157.5) arrow = '↙';
  else if (angleDeg >= 157.5 || angleDeg < -157.5) arrow = '‹';
  else if (angleDeg >= -157.5 && angleDeg < -112.5) arrow = '↖';
  else if (angleDeg >= -112.5 && angleDeg < -67.5) arrow = '↑';
  else arrow = '↗';

  return {
    visible: true,
    x: Math.round(x),
    y: Math.round(y),
    edge,
    arrow,
    angleDeg: Math.round(angleDeg),
  };
}

export interface OffscreenPlayerIndicatorOptions {
  readonly scope: SceneScope;
  readonly onFindPlayer: () => void;
  readonly focusLabel?: string;
  readonly renderAvatar?: () => Node | string;
}

export class OffscreenPlayerIndicator {
  readonly el: HTMLElement;
  private lastTransform = '';
  private lastArrow = '';
  private lastEdge?: OffscreenIndicatorPose['edge'];
  private lastMoving = false;
  private avatarEl: HTMLElement;
  private arrowEl: HTMLElement;

  constructor(opts: OffscreenPlayerIndicatorOptions) {
    this.avatarEl = h('span', { class: 'opi-avatar', 'aria-hidden': 'true' }, opts.renderAvatar ? opts.renderAvatar() : '🧒');
    this.arrowEl = h('span', { class: 'opi-arrow', 'aria-hidden': 'true' }, '‹');
    const shared = { 'data-offscreen-player': 'true', hidden: true };
    this.el = opts.focusLabel
      ? h('button', { ...shared, type: 'button', class: 'offscreen-player-indicator', 'aria-label': opts.focusLabel }, this.arrowEl, this.avatarEl)
      : h('div', { ...shared, class: 'offscreen-player-indicator is-passive', 'data-passive-only': 'true', 'aria-hidden': 'true' }, this.arrowEl, this.avatarEl);
    if (opts.focusLabel) opts.scope.listen(this.el, 'click', opts.onFindPlayer);

    opts.scope.own(() => {
      this.el.hidden = true;
    });
  }

  refreshAvatar(node: Node | string): void {
    mount(this.avatarEl, node);
  }

  update(input: OffscreenIndicatorInput): OffscreenIndicatorPose {
    const pose = computeOffscreenIndicatorPose(input);
    if (!pose.visible) {
      if (!this.el.hidden) {
        this.el.hidden = true;
        this.lastTransform = '';
      }
      return pose;
    }

    if (this.el.hidden) this.el.hidden = false;
    if (pose.arrow !== this.lastArrow) {
      this.lastArrow = pose.arrow;
      this.arrowEl.textContent = pose.arrow;
    }
    if (input.isMoving !== this.lastMoving) {
      this.lastMoving = input.isMoving;
      this.el.classList.toggle('is-moving', input.isMoving);
    }
    if (pose.edge !== this.lastEdge) {
      this.lastEdge = pose.edge;
      this.el.dataset.edge = pose.edge;
    }
    const tf = `translate3d(${pose.x}px, ${pose.y}px, 0) translate(-50%, -50%)`;
    if (tf !== this.lastTransform) {
      this.lastTransform = tf;
      this.el.style.transform = tf;
    }
    return pose;
  }
}
