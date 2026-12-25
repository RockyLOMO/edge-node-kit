import { TOILET, type ToiletUse } from '../../core/interaction/toilet';
import { groundShadow, HOME_STYLE, sparkle4 } from '../home/homeStyle';

export function renderToiletSVG(isFlushing = false): string {
  const toiletFlush = isFlushing
    ? `<g class="toilet-fx" data-toilet-flushing="true">
        <g transform="translate(0 ${TOILET.rimY})">
          <g class="toilet-flush-swirl">
            <circle cx="0" cy="0" r="11" fill="none" stroke="#38BDF8" stroke-width="2.6" stroke-dasharray="7 4"/>
            <path d="M-7 -2 Q0 -9 7 -2 Q2 6 -6 3" fill="none" stroke="#0284C7" stroke-width="2" stroke-linecap="round"/>
          </g>
        </g>
        <circle cx="-12" cy="-48" r="3.5" fill="#BAE6FD"/><circle cx="14" cy="-46" r="4" fill="#E0F2FE"/>
      </g>`
    : '';

  return `<g data-asset-id="${TOILET.assetId}" stroke-linejoin="round">
    ${groundShadow(0, -1, 20, 4)}
    <!-- 水箱与冲水把手 -->
    <rect x="-18" y="-68" width="36" height="28" rx="8" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.trim}" stroke-width="2.1"/>
    <rect x="-20" y="-71" width="40" height="6" rx="3" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.6"/>
    <rect x="16" y="-59" width="9" height="4.5" rx="2.2" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
    <!-- 底座与坐垫圈 -->
    <path d="M-16 -24 L-12 0 H12 L16 -24 Z" fill="${HOME_STYLE.sky.soft}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.9" stroke-linejoin="round"/>
    <ellipse cx="0" cy="${TOILET.rimY}" rx="22" ry="13" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.2"/>
    <ellipse data-toilet-water="" cx="0" cy="${TOILET.rimY}" rx="14" ry="8" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.6"/>
    ${toiletFlush}
  </g>`;
}

export function renderToiletUse(fx: ToiletUse): string {
  if (fx === 'pee') return `<g class="toilet-pee-fx"><circle cx="-18" cy="-84" r="4" fill="#38BDF8"/><circle cx="20" cy="-90" r="4.5" fill="#7DD3FC"/></g>`;
  return `<g class="toilet-pupu-fx">${sparkle4(-22, -84, 5, '#FBBF24')}${sparkle4(22, -92, 4.5, '#F472B6')}</g>`;
}
