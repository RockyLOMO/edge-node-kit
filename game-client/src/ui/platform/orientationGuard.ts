/**
 * 纯横屏绘本守卫（Layer 5 · Portrait-to-Landscape Orientation Guard）。
 *
 * 面向 iPad Air 11" 横屏（1180×820）与宽屏桌面：
 * - 在主游玩场景检测到竖屏（height > width）时，展示童话绘本风旋转平板引导浮层，
 *   同时暂停房间动画与语音；横屏后自动消失恢复现场。
 * - 登录页、角色选择/创建页与家长中心允许竖屏查看，方便家长操作。
 */
import type { SettingsRecord } from '../../core/types';
import { svgUid } from '../../renderers/uid';
import { bilingual } from '../education/bilingual';
import { h, mount, svgNode } from '../dom';

/** 允许竖屏操作或自带自动逻辑横屏的页面（不含无 sceneId 的登录/角色选择/创建页） */
const PORTRAIT_ALLOWED_SCENES = new Set<string>(['parent', 'home', 'supermarket', 'bank', 'town']);

/** 自定义事件名：供活跃场景/房间模拟监听横竖屏暂停与恢复 */
export const ORIENTATION_PAUSE_EVENT = 'dreamtown:orientation-pause';

/**
 * 纯判定函数（无 DOM 依赖，便于单测）：
 * 仅在游玩主场景且视口处于竖屏（height > width）时弹出横屏引导。
 */
export function shouldShowOrientationGuard(
  width: number,
  height: number,
  sceneId: string | null,
): boolean {
  if (!sceneId || PORTRAIT_ALLOWED_SCENES.has(sceneId)) return false;
  if (width <= 0 || height <= 0) return false;
  return height > width;
}

function rotateIpadSVG(): string {
  const tag = svgUid();
  return `<svg viewBox="0 0 220 150" width="220" height="150" class="orient-ipad-svg" role="img" aria-label="Please rotate your iPad 请将平板横过来">
    <defs>
      <linearGradient id="ogBg_${tag}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#FFE4F0"/>
        <stop offset="100%" stop-color="#E9D5FF"/>
      </linearGradient>
      <linearGradient id="ogScreen_${tag}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FFF5FA"/>
        <stop offset="100%" stop-color="#FEF3C7"/>
      </linearGradient>
    </defs>
    <!-- 目标横屏虚线轮廓 -->
    <rect x="44" y="34" width="132" height="86" rx="14" fill="none" stroke="#F472B6" stroke-width="2.5" stroke-dasharray="7 5" opacity="0.55"/>
    <!-- 旋转箭头 -->
    <path d="M 164 26 A 46 46 0 0 1 190 66" fill="none" stroke="#EC4899" stroke-width="3.5" stroke-linecap="round"/>
    <path d="M 183 58 L 191 69 L 198 57" fill="none" stroke="#EC4899" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
    <!-- 动画平板主体 -->
    <g class="orient-ipad-device">
      <rect x="74" y="16" width="72" height="108" rx="13" fill="#FFFDF9" stroke="#C084FC" stroke-width="3.5"/>
      <rect x="81" y="26" width="58" height="86" rx="7" fill="url(#ogScreen_${tag})" stroke="#FBCFE8" stroke-width="1.5"/>
      <!-- 屏幕里的小皇冠与星星 -->
      <path d="M97 74 L100 60 L106 66 L110 56 L114 66 L120 60 L123 74 Z" fill="#FBBF24" stroke="#D97706" stroke-width="1.4" stroke-linejoin="round"/>
      <circle cx="110" cy="84" r="3" fill="#F472B6"/>
      <circle cx="96" cy="44" r="2.6" fill="#FBBF24"/>
      <circle cx="124" cy="48" r="2.2" fill="#A855F7"/>
      <rect x="103" y="116" width="14" height="3" rx="1.5" fill="#E9D5FF"/>
    </g>
    <!-- 周围装饰星星 -->
    <path d="M28 42 L31 49 L38 52 L31 55 L28 62 L25 55 L18 52 L25 49 Z" fill="#FBBF24" opacity="0.9"/>
    <path d="M192 104 L194 109 L199 111 L194 113 L192 118 L190 113 L185 111 L190 109 Z" fill="#F472B6" opacity="0.85"/>
  </svg>`;
}

export interface OrientationGuardOptions {
  getLanguageMode?: () => SettingsRecord['languageMode'];
  onPauseChange?: (paused: boolean) => void;
}

export interface OrientationGuardHandle {
  setScene(sceneId: string | null): void;
  refresh(): void;
  isBlocked(): boolean;
  dispose(): void;
}

export function createOrientationGuard(opts: OrientationGuardOptions = {}): OrientationGuardHandle {
  let sceneId: string | null = null;
  let blocked = false;
  let lastLang: SettingsRecord['languageMode'] | null = null;

  const root = h('div', {
    id: 'orientation-guard',
    class: 'orientation-guard',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Please rotate your device 请将设备横屏游玩',
    hidden: true,
    dataset: { active: 'false' },
  });

  const renderBody = () => {
    const mode = opts.getLanguageMode?.() ?? 'en-zh';
    if (lastLang === mode && root.childElementCount > 0) return;
    lastLang = mode;
    mount(
      root,
      h(
        'div',
        { class: 'orientation-card' },
        svgNode(rotateIpadSVG(), { class: 'orient-art' }),
        h('h2', { class: 'orientation-title' }, bilingual('Please Rotate Your iPad', '请把平板横过来玩', mode)),
        h(
          'p',
          { class: 'orientation-desc' },
          bilingual(
            'Turn your screen sideways to open the full Starlight Dream Stage!',
            '横过来就能看到完整的星光梦幻大舞台啦～',
            mode,
          ),
        ),
      ),
    );
  };

  document.body.appendChild(root);

  const sync = () => {
    const next = shouldShowOrientationGuard(window.innerWidth, window.innerHeight, sceneId);
    document.documentElement.dataset.orientation = window.innerHeight > window.innerWidth ? 'portrait' : 'landscape';
    if (next) renderBody();
    if (next === blocked) return;
    blocked = next;
    root.hidden = !blocked;
    root.dataset.active = blocked ? 'true' : 'false';
    opts.onPauseChange?.(blocked);
    window.dispatchEvent(new CustomEvent(ORIENTATION_PAUSE_EVENT, { detail: { paused: blocked } }));
  };

  const onResize = () => sync();
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', onResize, { passive: true });

  return {
    setScene(nextScene) {
      sceneId = nextScene;
      sync();
    },
    refresh() {
      if (blocked) renderBody();
      sync();
    },
    isBlocked: () => blocked,
    dispose() {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      if (blocked) {
        blocked = false;
        opts.onPauseChange?.(false);
        window.dispatchEvent(new CustomEvent(ORIENTATION_PAUSE_EVENT, { detail: { paused: false } }));
      }
      root.remove();
    },
  };
}
