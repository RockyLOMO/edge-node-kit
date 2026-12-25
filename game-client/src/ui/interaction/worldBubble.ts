/**
 * 世界坐标头顶双语气泡（World-Space Speech Bubble）。
 *
 * 点击家具、宠物、主角或 NPC 时，直接在舞台内对象头顶弹出 Q 弹双语气泡，
 * 1.8–2.2 秒后轻盈淡出，减少屏幕顶部 Toast 的打断感。
 */
import type { SettingsRecord } from '../../core/types';
import { bilingual } from '../education/bilingual';
import { h, svgNode } from '../dom';
import type { SceneScope } from '../scope';

export interface WorldBubbleOptions {
  /** 气泡尖角在舞台容器中的横向百分比（0..100） */
  xPct: number;
  /** 气泡底部在舞台容器中的纵向百分比（0..100） */
  yPct: number;
  en: string;
  zh: string;
  languageMode: SettingsRecord['languageMode'];
  icon?: string;
  /** 可信 SVG 图标（例如真实商品矢量缩略图），优先于 emoji icon；不含缺字 emoji 风险 */
  iconSvg?: string;
  /** 文字排版对齐：缺省靠左，'center' 用于展板 / 招牌等居中型提示 */
  align?: 'left' | 'center';
  durationMs?: number;
  scope?: SceneScope;
  /** 可选标签：同一 tag 的新气泡会替换旧气泡（例如宠物连续点按不叠字） */
  tag?: string;
  /** 可选重播回调：点击气泡/喇叭可重听该句英文 */
  onReplay?: () => void;
}

const MAX_BUBBLES = 1;

export function showWorldBubble(host: HTMLElement, opts: WorldBubbleOptions): HTMLElement {
  if (opts.tag) {
    host.querySelectorAll<HTMLElement>(`.world-bubble[data-bubble-tag="${CSS.escape(opts.tag)}"]`).forEach((el) => el.remove());
  }
  const existing = [...host.querySelectorAll<HTMLElement>('.world-bubble')];
  while (existing.length >= MAX_BUBBLES) {
    existing.shift()?.remove();
  }

  const clampedX = Math.min(86, Math.max(14, opts.xPct));
  const clampedY = Math.min(84, Math.max(14, opts.yPct));
  // 气泡被屏幕边缘夹住时，把底部小三角朝目标方向偏移，让尖角仍指向被点的物体（限幅由 CSS max-width 配合）
  const hostW = typeof host.clientWidth === 'number' && host.clientWidth > 0 ? host.clientWidth : 0;
  const rawShiftPx = hostW > 0 ? ((opts.xPct - clampedX) / 100) * hostW : 0;
  const tailShiftPx = Math.round(Math.max(-96, Math.min(96, rawShiftPx)) * 10) / 10;
  const iconNode = opts.iconSvg
    ? h('span', { class: 'world-bubble-ico is-svg', 'aria-hidden': 'true' }, svgNode(opts.iconSvg))
    : opts.icon
      ? h('span', { class: 'world-bubble-ico', 'aria-hidden': 'true' }, opts.icon)
      : null;
  const bubble = h(
    opts.onReplay ? 'button' : 'div',
    {
      ...(opts.onReplay ? { type: 'button', 'aria-label': `Replay ${opts.en}` } : {}),
      class: `world-bubble${opts.onReplay ? ' is-clickable' : ''}${opts.align === 'center' ? ' is-centered' : ''}`,
      role: opts.onReplay ? undefined : 'status',
      'aria-live': 'polite',
      dataset: opts.tag ? { bubbleTag: opts.tag } : {},
      style: {
        left: `${clampedX.toFixed(1)}%`,
        top: `${clampedY.toFixed(1)}%`,
      },
      onclick: opts.onReplay
        ? (e: MouseEvent) => {
            e.stopPropagation();
            opts.onReplay?.();
          }
        : undefined,
    },
    iconNode,
    bilingual(opts.en, opts.zh, opts.languageMode),
  );

  bubble.style.setProperty('--bubble-tail-shift', `${tailShiftPx}px`);
  host.appendChild(bubble);

  const duration = opts.durationMs ?? 1900;
  const fadeAt = Math.max(400, duration - 260);
  const schedule = (ms: number, fn: () => void) => {
    if (opts.scope) opts.scope.after(ms, fn);
    else window.setTimeout(fn, ms);
  };

  schedule(fadeAt, () => {
    if (bubble.isConnected) bubble.classList.add('is-leaving');
  });
  schedule(duration, () => {
    if (bubble.isConnected) bubble.remove();
  });

  return bubble;
}
