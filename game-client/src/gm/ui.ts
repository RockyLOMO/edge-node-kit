import { h, svgNode, type Child } from '../ui/dom';
import { buildingThumbSVG } from '../renderers/town/buildings';
import { computeLighting } from '../core/scene/clock/worldClock';
import { formatMinuteOfDay as hm, isHoursOpenAt, localDateTime, parseMinuteOfDay, SHOP_IDS, type ShopId } from '../../../shared/clock/worldSchedule';
import { CLOCK_TIME_PATTERN, resolveClock } from '../../../shared/gm/gmClock';
import type { GmOverview } from '../../../shared/gm/adminProtocol';
import { PROGRAMMES, showWindow } from '../core/scene/boutique/programme';
import { FASHION_POSTS } from '../core/service/fashionPosts';
import { FASHION_MATERIAL_IDS, FASHION_MATERIAL_NAMES } from '../../../shared/actor/fashionDesign';
import { FASHION_ROLE_IDS } from '../../../shared/service/service-contracts';
import { GAME_SETTINGS_CONSTRAINTS, type FashionThemeId, type GameSettings } from '../../../shared/gm/gameSettings';

export const shops: Record<ShopId, string> = { bank: '星光银行', supermarket: '星光超市', bus_company: '公交公司', hair_salon: '星光美容院', boutique: '星光时尚馆' };
export const modes = { inherit: '跟随上层', run: '从此刻运行', fixed: '固定时刻' };
export const labels = { real: '服务器时间', global: '全服时间', self: '本人有效时间' };
export const pad = (n: number) => String(n).padStart(2, '0');
export function seconds(ms: number) {
  const t = localDateTime(ms);
  return hm(t.minuteOfDay) + ':' + pad(t.second);
}
export const dateTime = (ms: number) => localDateTime(ms).dateKey + ' ' + seconds(ms);
export const world = (o: GmOverview, real: number, self = false) => resolveClock(real, o.global, self ? o.self : null);
export const hours = (v: GameSettings, id: ShopId) => hm(v.hours[id].openMinute) + ' – ' + hm(v.hours[id].closeMinute);
export const diagnosticOptions = [
  { key: 'press', label: '显示物品点击范围', legend: '蓝色实线', hint: '可点按物品的区域' },
  { key: 'collision', label: '显示物品碰撞轮廓', legend: '洋红色虚线', hint: '角色行走时需要避开的区域' },
  { key: 'fps', label: '显示游戏帧数', legend: 'FPS', hint: '在游戏画面边缘持续显示每秒帧数' },
  { key: 'lowFpsReport', label: '自动上报低帧日志', legend: '仅限前台游戏',
    hint: `连续低于阈值 ${GAME_SETTINGS_CONSTRAINTS.lowFpsDurationMs / 1000} 秒上报一次，冷却 ${GAME_SETTINGS_CONSTRAINTS.lowFpsCooldownMs / 1000} 秒` },
] as const;
export const toggleText = (enabled: boolean) => enabled ? '开启' : '关闭';
export const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const challengeLabels: Partial<Record<FashionThemeId,string>> = {
  forest:'森林', starry:'星空', birthday:'生日', rainy:'雨天', ocean:'海洋', dessert:'甜品',
  ice:'冰雪', rainbow:'彩虹', pets:'萌宠', tea_garden:'花园茶会',
};
export const themeName = (id: FashionThemeId) => PROGRAMMES[id]?.zh ?? challengeLabels[id] ?? id;
export function fashionShow(v: GameSettings) {
  const start = v.fashion.weekendShowMinute;
  const { end, fits } = showWindow(v.hours.boutique, start);
  return fits ? hm(start) + ' – ' + hm(end) : hm(start) + ' 停演（整场须在营业时间内）';
}
export function changes(a: GameSettings, b: GameSettings) {
  const result = SHOP_IDS.filter(id => hours(a, id) !== hours(b, id)).map(id => shops[id] + ' ' + hours(a, id) + ' → ' + hours(b, id));
  if (a.driver.cutoff !== b.driver.cutoff) result.push('司机截止 ' + hm(a.driver.cutoff) + ' → ' + hm(b.driver.cutoff));
  for (const { key, label } of diagnosticOptions) {
    if (a.diagnostics[key] !== b.diagnostics[key]) {
      result.push(label + ' ' + toggleText(a.diagnostics[key]) + ' → ' + toggleText(b.diagnostics[key]));
    }
  }
  if (a.diagnostics.lowFpsThreshold !== b.diagnostics.lowFpsThreshold) {
    result.push(`低帧阈值 ${a.diagnostics.lowFpsThreshold} → ${b.diagnostics.lowFpsThreshold} FPS`);
  }
  for (const id of FASHION_ROLE_IDS) {
    const x = a.fashion.wages[id], y = b.fashion.wages[id];
    if (x !== y) result.push(`${FASHION_POSTS[id].zh}工资 ${x} → ${y} 币`);
  }
  for (const id of FASHION_MATERIAL_IDS) {
    const x = a.fashion.materialPrices[id], y = b.fashion.materialPrices[id];
    if (x !== y) result.push(`${FASHION_MATERIAL_NAMES[id][1]}单价 ${x} → ${y} 币`);
  }
  weekdays.forEach((day, i) => {
    const x = a.fashion.weeklyThemes[i], y = b.fashion.weeklyThemes[i];
    if (x !== y) result.push(`${day}主题 ${themeName(x)} → ${themeName(y)}`);
  });
  const before = fashionShow(a), after = fashionShow(b);
  if (before !== after) result.push('周末演出 ' + before + ' → ' + after);
  return result;
}
export function effects(a: GameSettings, b: GameSettings, from: number, to: number) {
  const delta = SHOP_IDS.flatMap(id => {
    const open = isHoursOpenAt(b.hours[id], to);
    return open !== isHoursOpenAt(a.hours[id], from) ? [shops[id] + (open ? '将开门' : '将关门')] : [];
  });
  const canDrive = (v: GameSettings, minute: number) => isHoursOpenAt(v.hours.bus_company, minute) && minute < v.driver.cutoff;
  if (canDrive(a, from) !== canDrive(b, to)) delta.push(canDrive(b, to) ? '司机可接新班次' : '司机停止接新班次');
  if (FASHION_ROLE_IDS.some(id => a.fashion.wages[id] !== b.fashion.wages[id])) delta.push('已签工单保留原工资');
  if (FASHION_MATERIAL_IDS.some(id => a.fashion.materialPrices[id] !== b.fashion.materialPrices[id])) delta.push('未付款购物篮需重新确认报价');
  return delta.join('、') || '店铺和班次状态不变';
}

const icons = {
  star: 'M12 2l3 6.4 7 .9-5.1 5 1.3 7-6.2-3.4-6.2 3.4 1.3-7-5.1-5 7-.9Z',
  home: 'M3 4h7v6H3zM14 4h7v10h-7zM3 14h7v6H3zM14 18h7v2h-7z',
  settings: 'M3 6h9m4 0h5M3 12h3m4 0h11M3 18h11m4 0h3M12 4h4v4h-4zM6 10h4v4H6zM14 16h4v4h-4z',
  audit: 'M6 3h12a2 2 0 012 2v16H4V5a2 2 0 012-2M8 8h8m-8 4h8m-8 4h4',
  clock: 'M12 3a9 9 0 100 18 9 9 0 000-18M12 7v5l4 2',
  check: 'M4 13l5 5L20 6',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  back: 'M4 4v6h6M4 10a8 8 0 118 10',
  logout: 'M11 3H4v18h7m-1-9h11m-5-5 5 5-5 5',
  copy: 'M8 8h12v13H8zM4 16V3h12',
};
export function icon(key: keyof typeof icons) {
  return svgNode(`<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="${key === 'star' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`);
}
export function button(label: string, action: () => void, cls = '', glyph?: keyof typeof icons) {
  return h('button', { type: 'button', class: cls, onclick: action }, glyph && icon(glyph), label) as HTMLButtonElement;
}
export function input(label: string, value = '', props = {}) {
  return h('input', { 'aria-label': label, value, autocomplete: 'off', ...props }) as HTMLInputElement;
}
export const field = (name: string, ...parts: Child[]) => h('div', { class: 'field' }, h('strong', {}, name), ...parts);
export const box = (cls: string, ...parts: Child[]) => h('div', { class: cls }, ...parts);
export const note = (...parts: Child[]) => h('p', { class: 'note' }, ...parts);
export const asMinute = (v: string) => CLOCK_TIME_PATTERN.test(v) ? parseMinuteOfDay(v) : null;

export function timeField(label: string, value: string, change: (v: string) => void, step = 1) {
  const el = input(label, value, { placeholder: 'HH:mm', maxlength: 5, spellcheck: false });
  function update() {
    el.setAttribute('aria-invalid', String(asMinute(el.value) === null));
    change(el.value);
  }
  el.oninput = update;
  const adjust = (delta: number) => {
    const n = asMinute(el.value);
    el.value = hm((n ?? 0) + delta);
    update();
  };
  const control = (text: string, delta: number) => {
    const b = button(text, () => adjust(delta));
    b.setAttribute('aria-label', label + (delta < 0 ? '减少' : '增加') + Math.abs(delta) + '分钟');
    return b;
  };
  return box('time-input', step === 60 && control('−1h', -60), control('−', -1), el, control('+', 1), step === 60 && control('+1h', 60));
}

const phases = { dawn: '清晨', day: '白昼', dusk: '黄昏', night: '夜晚', late_night: '深夜' };
/** 同一组小镇建筑叠加公共昼夜读数。所有 SVG 输入只来自静态素材或数值。 */
export function scene(minute: number) {
  const light = computeLighting(minute);
  const sky = { dawn: '#ffc7ac', day: '#84d4f2', dusk: '#f29980', night: '#374f92', late_night: '#152959' }[light.phase];
  const night = light.phase.includes('night');
  const houses = ['home', 'bakery', 'supermarket', 'hair_salon'].map((name, i) =>
    `<g transform="translate(${55 + i * 88} ${i % 2 ? 36 : 43})">${buildingThumbSVG(name, 102)}</g>`).join('');
  const lamps = [53, 236, 419].map(x => `<g transform="translate(${x} 86)"><path d="M0 4v45m-4 0h8" stroke="#324a66" stroke-width="3"/><circle r="6" fill="#fff4c1" stroke="#324a66" stroke-width="2"/><circle r="15" fill="#ffe395" opacity="${light.streetLamp * 0.6}"/></g>`).join('');
  const svg = svgNode(`<svg viewBox="0 0 480 154" role="img" aria-label="${phases[light.phase]}小镇" xmlns="http://www.w3.org/2000/svg">
    <rect width="480" height="154" fill="${sky}"/>
    <circle cx="410" cy="39" r="20" fill="${night ? '#fff8ca' : '#ffdf79'}"/>
    ${night ? '<circle cx="402" cy="32" r="17" fill="' + sky + '"/><path d="M145 24h6m-3-3v6M249 15h6m-3-3v6M355 35h6m-3-3v6" stroke="white"/>' : '<path d="M42 38q0-9 10-8 8-19 24 0 11-2 12 8ZM288 28q2-7 8-6 6-15 17 0 9 0 8 6Z" fill="#fff" opacity=".8"/>'}
    <path d="M0 85Q55 39 139 73T287 72T480 68V154H0Z" fill="#7cc9ac"/>
    <path d="M0 107Q112 68 236 98T480 96V154H0Z" fill="#a5db90"/>
    <path d="M0 124H480V148H0Z" fill="#f8dfb5"/><path d="M0 138H480" stroke="#fff" stroke-width="2" stroke-dasharray="15 10"/>
    ${houses}<rect width="480" height="154" fill="#182950" opacity="${light.darkness * 0.65}"/>${lamps}
  </svg>`);
  // 用作静态预览时，去掉建筑缩略图的交互语义和道路下方的名称牌。
  for (const building of svg.querySelectorAll('.bld')) {
    building.removeAttribute('tabindex');
    building.removeAttribute('role');
    building.querySelectorAll('.bld-label, rect[fill-opacity]').forEach(node => node.remove());
  }
  return svg;
}
export function panorama(minute: number, label: string) {
  return box('panorama', scene(minute), box('caption', label, h('b', {}, hm(minute)), phases[computeLighting(minute).phase]));
}
