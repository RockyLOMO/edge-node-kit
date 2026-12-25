/**
 * 51 号公共入口故事书小镇背景（SVG + 纯 CSS 轻动效，零 rAF、零地图运行时、零天气请求）。
 * 支持 P1 按统一纯时钟（worldClock / computeLighting）自动呈现 dawn / day / dusk / night 氛围。
 */
import { localMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import { computeLighting, worldClock, type LightingPhase } from '../../core/scene/clock/worldClock';
import { scopeIds, svgUid } from '../../renderers/uid';
import { h, svgNode } from '../dom';

export type EntryBgVariant = 'auth' | 'profiles' | 'create';

export interface EntryBackgroundOptions {
  variant: EntryBgVariant;
  nowMs?: () => number;
}

export interface EntryBackgroundHandle {
  readonly root: HTMLElement;
  refreshPhase(nowMs?: number): LightingPhase;
  setPaused(paused: boolean): void;
  dispose(): void;
}

export function entryPhaseFromClock(epochMs = worldClock.now()): LightingPhase {
  const minute = localMinuteOfDay(epochMs);
  return computeLighting(minute).phase;
}

function buildStorybookSvg(uid: string): string {
  const raw = `<svg viewBox="0 0 1180 820" width="1180" height="820" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" class="entry-bg-svg" aria-hidden="true">
    <defs>
      <linearGradient id="ebSky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--entry-sky-top, #B9E4FA)"/>
        <stop offset="100%" stop-color="var(--entry-sky-bot, #FFF9EC)"/>
      </linearGradient>
      <linearGradient id="ebHillFar" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--entry-hill-far, #BCE6B5)"/>
        <stop offset="100%" stop-color="var(--entry-hill-near, #A9D9A0)"/>
      </linearGradient>
      <linearGradient id="ebHillNear" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--entry-hill-near, #A9D9A0)"/>
        <stop offset="100%" stop-color="var(--entry-meadow, #96CE8D)"/>
      </linearGradient>
    </defs>
    <rect width="1180" height="820" fill="url(#ebSky)"/>
    <!-- 太阳 / 月亮 -->
    <g class="entry-celestial">
      <circle cx="630" cy="112" r="54" fill="var(--entry-sun, #FEF08A)" opacity="0.92"/>
      <circle cx="630" cy="112" r="72" fill="var(--entry-sun, #FEF08A)" opacity="0.22"/>
    </g>
    <!-- 星星（黄昏/夜晚显现） -->
    <g class="entry-stars" fill="#FFFBEB">
      <circle cx="130" cy="74" r="3"/><circle cx="260" cy="48" r="2.5"/><circle cx="420" cy="90" r="3"/>
      <circle cx="520" cy="52" r="2"/><circle cx="770" cy="64" r="3"/><circle cx="930" cy="44" r="2.5"/>
      <circle cx="1060" cy="96" r="3"/><circle cx="180" cy="150" r="2"/><circle cx="840" cy="138" r="2.5"/>
    </g>
    <!-- 远景云朵（最多 2 个轻量 CSS 位移层） -->
    <g class="entry-cloud-layer entry-cloud-a" fill="var(--entry-cloud, #FFFFFF)" opacity="0.88">
      <ellipse cx="140" cy="132" rx="68" ry="28"/><ellipse cx="102" cy="126" rx="40" ry="22"/><ellipse cx="180" cy="128" rx="44" ry="20"/>
      <ellipse cx="880" cy="108" rx="74" ry="28"/><ellipse cx="838" cy="102" rx="42" ry="22"/><ellipse cx="922" cy="104" rx="46" ry="20"/>
    </g>
    <g class="entry-cloud-layer entry-cloud-b" fill="var(--entry-cloud, #FFFFFF)" opacity="0.72">
      <ellipse cx="470" cy="86" rx="58" ry="22"/><ellipse cx="436" cy="82" rx="34" ry="18"/><ellipse cx="508" cy="84" rx="36" ry="17"/>
    </g>
    <!-- 远山丘 -->
    <path d="M0 490 Q240 405 510 475 Q790 410 1180 468 L1180 820 L0 820 Z" fill="url(#ebHillFar)"/>
    <!-- 中景丘陵与弯曲小路 -->
    <path d="M0 560 Q310 500 660 555 Q950 512 1180 556 L1180 820 L0 820 Z" fill="url(#ebHillNear)"/>
    <path d="M0 688 Q320 578 720 648 Q980 688 1180 656 L1180 738 Q950 758 690 704 Q320 638 0 760 Z" fill="var(--entry-path, #F4E6C8)" opacity="0.9"/>
    <!-- 中景小屋 1（粉顶） -->
    <g transform="translate(86, 405)">
      <rect x="14" y="54" width="120" height="92" rx="8" fill="#FFF4D9" stroke="#D8C2A2" stroke-width="2.5"/>
      <polygon points="4,56 74,6 144,56" fill="#E99ABF" stroke="#C5749B" stroke-width="2.5" stroke-linejoin="round"/>
      <rect x="60" y="96" width="28" height="50" rx="14" fill="#9E7366"/>
      <rect x="26" y="72" width="22" height="22" rx="5" class="entry-window" fill="#FFFBEB" stroke="#D8C2A2" stroke-width="2"/>
      <rect x="100" y="72" width="22" height="22" rx="5" class="entry-window" fill="#FFFBEB" stroke="#D8C2A2" stroke-width="2"/>
    </g>
    <!-- 中景小屋 2（紫顶） -->
    <g transform="translate(274, 376)">
      <rect x="14" y="58" width="136" height="102" rx="8" fill="#FFF9EC" stroke="#D6C6B8" stroke-width="2.5"/>
      <polygon points="2,60 82,6 162,60" fill="#B596D4" stroke="#8E6DB3" stroke-width="2.5" stroke-linejoin="round"/>
      <rect x="68" y="106" width="30" height="54" rx="15" fill="#9E7366"/>
      <rect x="28" y="76" width="24" height="24" rx="5" class="entry-window" fill="#FFFBEB" stroke="#D6C6B8" stroke-width="2"/>
      <rect x="112" y="76" width="24" height="24" rx="5" class="entry-window" fill="#FFFBEB" stroke="#D6C6B8" stroke-width="2"/>
    </g>
    <!-- 中景小屋 3（天蓝顶） -->
    <g transform="translate(492, 416)">
      <rect x="14" y="52" width="120" height="90" rx="8" fill="#F0F8FF" stroke="#B7CFE4" stroke-width="2.5"/>
      <polygon points="4,54 74,8 144,54" fill="#77B3DC" stroke="#538EB8" stroke-width="2.5" stroke-linejoin="round"/>
      <rect x="59" y="92" width="28" height="50" rx="14" fill="#9E7366"/>
      <rect x="26" y="70" width="22" height="22" rx="5" class="entry-window" fill="#FFFBEB" stroke="#B7CFE4" stroke-width="2"/>
      <rect x="98" y="70" width="22" height="22" rx="5" class="entry-window" fill="#FFFBEB" stroke="#B7CFE4" stroke-width="2"/>
    </g>
    <!-- 树木与路灯 -->
    <g>
      <rect x="36" y="522" width="12" height="44" rx="5" fill="#926A52"/><circle cx="42" cy="500" r="34" fill="#82BA7A"/><circle cx="34" cy="492" r="20" fill="#99CF90" opacity="0.65"/>
      <rect x="230" y="458" width="12" height="44" rx="5" fill="#926A52"/><circle cx="236" cy="436" r="30" fill="#77B16F"/>
      <rect x="454" y="498" width="12" height="48" rx="5" fill="#926A52"/><circle cx="460" cy="474" r="32" fill="#82BA7A"/>
      <rect x="652" y="514" width="12" height="46" rx="5" fill="#926A52"/><circle cx="658" cy="492" r="30" fill="#7AB572"/>
      <rect x="1084" y="492" width="14" height="54" rx="6" fill="#926A52"/><circle cx="1091" cy="466" r="36" fill="#82BA7A"/>
      <!-- 小镇路灯（夜晚柔和发光） -->
      <g class="entry-lamp" transform="translate(216, 540)">
        <rect x="6" y="16" width="5" height="58" rx="2" fill="#78558C"/>
        <circle cx="8.5" cy="14" r="10" class="entry-lamp-bulb" fill="#FEF3C7"/>
        <circle cx="8.5" cy="14" r="24" class="entry-lamp-glow" fill="#FDE047" opacity="0"/>
      </g>
      <g class="entry-lamp" transform="translate(698, 558)">
        <rect x="6" y="16" width="5" height="54" rx="2" fill="#78558C"/>
        <circle cx="8.5" cy="14" r="10" class="entry-lamp-bulb" fill="#FEF3C7"/>
        <circle cx="8.5" cy="14" r="24" class="entry-lamp-glow" fill="#FDE047" opacity="0"/>
      </g>
    </g>
    <!-- 前景花丛 -->
    <g opacity="0.9">
      <circle cx="110" cy="768" r="8" fill="#E99ABF"/><circle cx="110" cy="768" r="3.5" fill="#FEF08A"/>
      <circle cx="290" cy="744" r="7" fill="#C4B5FD"/><circle cx="290" cy="744" r="3" fill="#FEF08A"/>
      <circle cx="520" cy="776" r="8" fill="#F9A8D4"/><circle cx="520" cy="776" r="3.5" fill="#FEF08A"/>
      <circle cx="960" cy="758" r="8" fill="#FDE047"/><circle cx="960" cy="758" r="3" fill="#FFFFFF"/>
    </g>
    <!-- 至多 3 个轻飘小蝴蝶/花瓣（纯 CSS transform/opacity） -->
    <g class="entry-float entry-float-1" fill="#F9A8D4" opacity="0.75">
      <ellipse cx="320" cy="280" rx="6" ry="4"/><ellipse cx="328" cy="280" rx="6" ry="4"/>
    </g>
    <g class="entry-float entry-float-2" fill="#FDE047" opacity="0.75">
      <ellipse cx="640" cy="240" rx="5" ry="3.5"/><ellipse cx="647" cy="240" rx="5" ry="3.5"/>
    </g>
  </svg>`;
  return scopeIds(raw, uid);
}

export function createEntryBackground(opts: EntryBackgroundOptions): EntryBackgroundHandle {
  const uid = svgUid();
  const root = h('div', {
    class: `entry-bg entry-bg-${opts.variant}`,
    'aria-hidden': 'true',
  });
  root.appendChild(svgNode(buildStorybookSvg(uid)));

  const refreshPhase = (nowMs?: number): LightingPhase => {
    const phase = entryPhaseFromClock(nowMs ?? opts.nowMs?.() ?? worldClock.now());
    root.dataset.phase = phase;
    return phase;
  };
  refreshPhase();

  const onVisibility = (): void => {
    root.classList.toggle('is-paused', document.hidden);
  };
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();

  const timer = window.setInterval(() => refreshPhase(), 60_000);

  return {
    root,
    refreshPhase,
    setPaused(paused: boolean) {
      root.classList.toggle('is-user-paused', paused);
    },
    dispose() {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      root.remove();
    },
  };
}
