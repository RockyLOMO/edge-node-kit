import { cloudMark } from '../../../renderers/actor/clothingArt';
import { renderEntranceBenchSVG } from '../../../renderers/fixtures/marketFixtures';
import { groundShadow, petalBlossom, sparkle4 } from '../../../renderers/home/homeStyle';
import { scopeIds, svgUid } from '../../../renderers/uid';
import { h, svgGroup, svgNode } from '../../dom';
import { candyBtn } from '../../feedback';
import type { SceneScope } from '../../scope';
import type { SandboxAction, SandboxMap, SandboxOptions, SandboxTuning } from './motionLabSandbox';

type Rect = SandboxMap['zones'][keyof SandboxMap['zones']];
type Change = (patch: Partial<SandboxOptions>) => void;

/** 由双模式宿主挂一次；切换到采集页后仍保留页签样式。 */
export const LAB_TAB_STYLES = `
:is(.gait-lab .lab-row,.lab-tabs) :is(select,button){height:46px;min-height:46px;min-width:44px;font:750 15px/1.3 var(--font-cute);white-space:nowrap;border-radius:14px;padding:0 11px;cursor:pointer;overflow:visible}
:is(.gait-lab .lab-row,.lab-tabs) :is(select,button){color:#543453;background:#fffdfb;border:1.5px solid #eac5d8;box-shadow:0 2px #e6b8c9}
:is(.gait-lab .lab-row,.lab-tabs) button[aria-pressed="true"]{color:#761345;border:1.5px solid #ed78aa;background:linear-gradient(#ffdeeb,#ffbcd9);box-shadow:0 2px #e775a5}
`;

const sandboxStyle = `
.gait-lab{position:relative;width:1180px;margin:auto;background:#fff7f9;color:#52334d;font:15px/1.3 var(--font-cute);user-select:none}
.gait-lab .lab-tools{height:116px;padding:6px 12px 10px;display:grid;gap:8px;background:linear-gradient(#fffdf9,#fff0f5);border-bottom:2px solid #eab7c8}
.gait-lab .lab-row{display:flex;align-items:center;gap:8px;height:46px}
.gait-lab .lab-row:first-child{padding-left:196px}
.gait-lab .lab-row .candy-btn::before,.gait-lab .lab-row .candy-btn::after{display:none}
.gait-lab .lab-row:first-child>*{flex:1 0 auto}
.gait-lab .lab-row [data-sandbox-action]{background:#f6f2ff;border-color:#d3c0ec;box-shadow:0 2px #cbb5e4;color:#5d4086}
.gait-lab .lab-row [aria-expanded="true"]{background:#e6daff;border-color:#a287cc;box-shadow:0 2px #a287cc}
.gait-lab .lab-arm-panel{position:absolute;z-index:2;right:12px;top:126px;width:354px;padding:10px 15px 12px;border:2px solid #d5bcea;border-radius:22px;background:linear-gradient(#fffbff,#fff9f0);box-shadow:0 4px #bb9ace,0 8px 16px #63357833}
.gait-lab .lab-arm-panel.is-left{right:auto;left:12px}
.gait-lab .lab-arm-panel header{display:flex;gap:8px;align-items:center;margin-bottom:5px}
.gait-lab .lab-arm-panel strong{font-size:18px;color:#573570;margin-right:auto}
.gait-lab .lab-arm-panel button{min-height:44px;min-width:44px;padding:0 11px;font:700 14px/1.3 var(--font-cute);border:1.5px solid #d5bcea;border-radius:14px;background:#faf5ff;color:#5d4086;box-shadow:0 2px #d5bcea}
.gait-lab .lab-arm-panel button::before,.gait-lab .lab-arm-panel button::after{display:none}
.gait-lab .lab-arm-panel label{display:grid;grid-template-columns:66px 1fr 56px;gap:10px;align-items:center;font-weight:750;--accent:#e56093;--pill:#ffe3ed}
.gait-lab .lab-arm-panel label:nth-of-type(2){--accent:#876ada;--pill:#eee5ff}
.gait-lab .lab-arm-panel label:nth-of-type(3){--accent:#408dc9;--pill:#e1f2ff;border-top:1px solid #ece0ee}
.gait-lab .lab-arm-panel label:nth-of-type(4){--accent:#22998e;--pill:#daf5ee}
.gait-lab .lab-arm-panel input{min-width:0;width:100%;height:44px;margin:0;accent-color:var(--accent);touch-action:none;cursor:pointer;appearance:none;background:transparent}
.gait-lab .lab-arm-panel input::-webkit-slider-runnable-track{height:9px;border-radius:5px;background:linear-gradient(to right,var(--accent) var(--fill),#e5dce9 var(--fill))}
.gait-lab .lab-arm-panel input::-webkit-slider-thumb{appearance:none;height:25px;width:25px;border:4px solid white;border-radius:50%;background:var(--accent);box-shadow:0 0 0 1.5px var(--accent),0 3px 4px #7045844d;margin-top:-8px}
.gait-lab .lab-arm-panel output{background:var(--pill);font-variant-numeric:tabular-nums;text-align:center;border-radius:10px;line-height:30px}
.gait-lab .lab-arm-panel small{display:block;text-align:center;font-size:13px;font-weight:600;color:#735574;margin-top:4px}
.gait-lab .lab-row output{display:flex;align-items:center;justify-content:center;flex:auto;min-height:44px;background:#e1f7f5;border:1px solid #a4d7d7;border-radius:16px;color:#144f55;font-weight:700;font-size:14px;font-variant-numeric:tabular-nums;padding:2px 7px}
.gait-lab [data-sandbox-stage]{touch-action:none;cursor:crosshair}
.gait-lab :is(.room-character,.room-pet){animation:none}
.gait-lab .lab-keys{text-align:center;color:#715376;line-height:24px;font-size:13px;font-weight:600;word-spacing:3px;background:#fffaf6}
`;

function tuningSlider(scope: SceneScope, change: Change, key: keyof SandboxTuning, text: string) {
  const speed = key === 'runXPct' || key === 'runYPct';
  const [min, max] = speed ? [80, 130] : [0, 120];
  const input = h('input', { type: 'range', min, max, step: 1,
    'aria-label': speed ? text : text + '幅度', dataset: { sandboxControl: key } }) as HTMLInputElement;
  const output = h('output', { dataset: { sandboxValue: key } });
  scope.listen(input, 'input', () => change({ [key]: input.valueAsNumber }));
  // 手指松开即交还方向键；键盘聚焦时保留原生单步、Home、End 的精调能力。
  scope.listen(input, 'pointerup', () => input.blur());
  scope.listen(input, 'pointercancel', () => input.blur());
  return {
    row: h('label', null, text, input, output),
    sync(opts: SandboxOptions) {
      const pct = opts[key], display = pct + '%';
      if (input.valueAsNumber !== pct) input.valueAsNumber = pct;
      if (output.textContent === display) return;
      output.textContent = display;
      input.setAttribute('aria-valuetext', display);
      input.style.setProperty('--fill', (pct - min) / (max - min) * 100 + '%');
    },
  };
}

function tuningControls(scope: SceneScope, change: Change, action: (id: SandboxAction) => void) {
  const id = 'arm-panel-' + svgUid();
  const trigger = candyBtn('步态调节', 'cream', undefined, { dataset: { sandboxAction: 'armPanel' },
    'aria-expanded': 'false', 'aria-controls': id, title: '调节人物 A 的摆臂幅度与跑速' });
  const close = candyBtn('关闭', 'cream', undefined, { dataset: { sandboxAction: 'armClose' } });
  const reset = candyBtn('恢复默认', 'cream', undefined, { dataset: { sandboxAction: 'armReset' } });
  const sliders = [
    tuningSlider(scope, change, 'walkArmPct', '走路摆臂'),
    tuningSlider(scope, change, 'runArmPct', '跑步摆臂'),
    tuningSlider(scope, change, 'runXPct', '水平跑速'),
    tuningSlider(scope, change, 'runYPct', '垂直跑速'),
  ];
  const panel = h('section', { id, hidden: true, class: 'lab-arm-panel', 'aria-label': '步态调节' },
    h('header', null, h('strong', null, '步态调节'), reset, close), sliders.map(s => s.row),
    h('small', null, '只调人物 A · 步频不变 · 人物 B 不受影响'));
  function setOpen(open: boolean) {
    panel.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (!open) trigger.focus({ preventScroll: true });
  }
  scope.listen(trigger, 'click', () => setOpen(!!panel.hidden));
  scope.listen(close, 'click', () => setOpen(false));
  scope.listen(reset, 'click', () => action('armReset'));
  let left = false;
  return {
    trigger, panel,
    closeTuning() { if (!panel.hidden) setOpen(false); },
    syncTuning(opts: SandboxOptions) { sliders.forEach(s => s.sync(opts)); },
    avoidPlayer({ x, y }: { x: number; y: number }) {
      // 浮层与角色同侧且进入上沿才换边，拖动中固定面板以免滑块脱手。
      if (y > 440 || (left ? x > 440 : x < 740) || panel.matches(':active')) return;
      left = !left;
      panel.classList.toggle('is-left', left);
    },
  };
}

function toolbar(scope: SceneScope, change: Change, action: (id: SandboxAction) => void) {
  const updates: ((opts: SandboxOptions) => void)[] = [];
  function select<K extends 'control' | 'formation' | 'outfit' | 'speed'>(key: K, label: string, values: [SandboxOptions[K], string][]) {
    const element = h('select', { 'aria-label': label, dataset: { sandboxControl: key } },
      values.map(([value, text]) => h('option', { value: String(value), text }))) as HTMLSelectElement;
    scope.listen(element, 'change', () => change({ [key]: values[element.selectedIndex][0] }));
    updates.push(opts => { element.value = String(opts[key]); });
    return element;
  }
  function toggle<K extends 'humanSolver' | 'petSolver' | 'autoRun' | 'skip' | 'overlay'>(
    key: K, on: SandboxOptions[K], off: SandboxOptions[K], onLabel: string, offLabel: string,
  ) {
    const button = candyBtn('', 'cream', undefined, { dataset: { sandboxControl: key } });
    scope.listen(button, 'click', () => change({ [key]: button.getAttribute('aria-pressed') === 'true' ? off : on }));
    updates.push(opts => {
      const active = opts[key] === on;
      button.classList.toggle('btn-pink', active);
      button.classList.toggle('btn-cream', !active);
      button.setAttribute('aria-pressed', String(active));
      button.title = `切换到${active ? offLabel : onLabel}`;
      button.textContent = active ? onLabel : offLabel;
    });
    return button;
  }
  function shortcut(id: SandboxAction, text: string) {
    const button = candyBtn(text, 'cream', undefined, { dataset: { sandboxAction: id } });
    scope.listen(button, 'click', () => action(id));
    return button;
  }
  const tuning = tuningControls(scope, change, action);
  updates.push(tuning.syncTuning);
  const metrics = h('output', { 'data-sandbox-metrics': '', 'aria-label': '当前步态指标', 'aria-live': 'off' }) as HTMLOutputElement;
  const tools = h('div', { class: 'lab-tools' },
    h('div', { class: 'lab-row' },
      select('control', '操控对象', [['player', '操控 · 人物 1'], ['cat', '操控 · 猫 2'], ['dog', '操控 · 狗 3'], ['rabbit', '操控 · 兔 4'], ['duck', '操控 · 鸭 5']]),
      select('formation', '宠物编队', [['all', '四宠跟随'], ['one', '仅选中一宠'], ['none', '无宠物']]),
      select('outfit', '外观预设', [['boy', '男孩 · 运动短裤'], ['dress', '长发 · 裙装'], ['shortDress', '短发 · 裙装'], ['jeans', '牛仔长裤'], ['shorts', '短裤和长袜'], ['barefoot', '赤脚']]),
      toggle('humanSolver', 'projected-3d', 'legacy-2d', '人物 A · 3D 投影 SVG', '人物 B · 75 号 SVG'),
      toggle('petSolver', 'families-v2', 'legacy', '宠物 A · 新物种族', '宠物 B · 旧步态'),
      select('speed', '播放速度', [[1, '速度 1×'], [.5, '速度 0.5×'], [.25, '速度 0.25×']])),
    h('div', { class: 'lab-row' },
      toggle('autoRun', true, false, '远距自动跑', '远距走路'),
      toggle('skip', true, false, '蹦跳开', '蹦跳关'),
      toggle('overlay', true, false, '标尺开', '标尺关'),
      tuning.trigger,
      shortcut('roundtrip', '往返试走'), shortcut('detour', '绕障跑'), shortcut('water', '鸭子下水 / 上岸'), shortcut('reset', '复位'),
      metrics));
  return { tools, metrics, tuning, sync: (opts: SandboxOptions) => updates.forEach(update => update(opts)) };
}

const box = (r: Rect) => `x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}"`;

// 所有图案只在挂载时生成一次，动态标尺只切换一层透明度。
function patterns() {
  return `<defs>
    <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#96daf5"/><stop offset="1" stop-color="#fff3d2"/></linearGradient>
    <linearGradient id="lawn" x2=".25" y2="1"><stop stop-color="#bce895"/><stop offset=".5" stop-color="#d4efa1"/><stop offset="1" stop-color="#afd987"/></linearGradient>
    <linearGradient id="pool" x2="0" y2="1"><stop stop-color="#3eb7c7"/><stop offset=".5" stop-color="#66dedc"/><stop offset="1" stop-color="#a1f0de"/></linearGradient>
    <pattern id="grass" width="135" height="83" patternUnits="userSpaceOnUse">
      <path d="M14 19l-5 -4m5 4 2 -8m0 8 5 -3M95 60l-4 -4m5 4 3 -6M72 12l3 -4" fill="none" stroke="#75b978" stroke-linecap="round" stroke-width="2" opacity=".48"/>
      <path d="M44 58h9m57 -34h9" stroke="#fffbd1" stroke-linecap="round" stroke-width="3" opacity=".65"/>
    </pattern>
    <pattern id="wood" width="156" height="44" y="120" patternUnits="userSpaceOnUse">
      <rect width="156" height="44" fill="#f6c591"/>
      <path d="M0 11H156" stroke="#ffdaa7" stroke-width="22"/>
      <path d="M0 3H156M0 25H156" stroke="#ffe9c7" stroke-width="2"/>
      <path d="M0 0H156M0 22H156M20 0V22M98 22V44" stroke="#c88a5e" stroke-width="1.5" opacity=".78"/>
      <path d="M32 13q28 -5 55 -1t40 -2M45 34q12 -5 19 -1t22 1M113 36h28" fill="none" stroke="#da9a63" opacity=".6" stroke-width="1.5"/>
      <ellipse cx="54" cy="35" rx="6" ry="2.2" fill="#de9d69" opacity=".65"/>
    </pattern>
    <pattern id="stone" width="40" height="40" patternUnits="userSpaceOnUse" y="10">
      <rect width="40" height="40" fill="#c5b7aa"/>
      <rect x=".75" y=".75" width="38.5" height="38.5" rx="4" fill="#fffaf1"/>
      <rect x=".75" y="2" width="38.5" height="37" rx="4" fill="#ede2d4"/>
      <path d="M5 32h7M34 6h-6" fill="none" stroke="#d0c1b4" stroke-linecap="round" stroke-width="1.5" opacity=".42"/>
    </pattern>
    <pattern id="ruler" width="40" height="40" patternUnits="userSpaceOnUse" y="10">
      <path d="M0 40V0H40" stroke="#54629c" stroke-width="2.5" fill="none"/><circle r="3" fill="#54629c"/>
    </pattern>
    <pattern id="fence" width="28" height="51" patternUnits="userSpaceOnUse" y="69">
      <path d="M0 24H28M0 42H28" stroke="#c88f63" stroke-width="9"/>
      <path d="M0 22H28M0 40H28" stroke="#ffeac6" stroke-width="7"/>
      <path d="M5 49V14Q5 10 14 4Q23 10 23 14V49Z" stroke="#bf8b6b" stroke-width="1.5" fill="#fff7df"/>
      <path d="M8 46V15L14 9" stroke="white" stroke-width="2" fill="none"/>
      <circle cx="14" cy="22" r="1.8" fill="#d2a786"/>
    </pattern>
  </defs>`;
}

function skyline(width: number) {
  const hills = Array.from({ length: 15 }, (_, i) => `<ellipse cx="${i * 84}" cy="110" rx="92" ry="${42 + (i % 4) * 8}" fill="${i % 2 ? '#a7dec3' : '#8bd2b5'}"/>`);
  const hedge = Array.from({ length: 27 }, (_, i) => {
    const x = i * 46, y = 94 - 8 * Math.sin(i * 2.44);
    return `<ellipse cx="${x}" cy="${y}" rx="38" ry="29" fill="#5fa983"/>
      <ellipse cx="${x - 3}" cy="${y - 7}" rx="35" ry="24" fill="${i % 2 ? '#8fcf7d' : '#82cb85'}"/>
      ${petalBlossom(x, y - 19, 5, i % 3 ? '#fff9dc' : '#ffbace')}`;
  });
  return `<rect width="${width}" height="120" fill="url(#sky)"/>
    <circle cx="1005" cy="35" r="27" fill="#fff5b3" stroke="#fffcdf" stroke-width="5"/>
    ${cloudMark(170, 28, 88, '#fffefa')}${cloudMark(357, 52, 55, '#ffffff')}
    ${cloudMark(785, 32, 96, '#fffefa')}${cloudMark(1056, 49, 79, '#ffffff')}
    ${hills.join('')}${hedge.join('')}
    <rect y="69" width="${width}" height="51" fill="url(#fence)"/>
    <rect y="117" width="${width}" height="7" rx="3" fill="#68945d" opacity=".2"/>
    <g transform="translate(${width / 2} 42)" stroke-linejoin="round">
      <path d="M-104 -9l-48 3 13 15 -10 15 56 -4M104 -9l48 3 -13 15 10 15 -56 -4" fill="#e884a2" stroke="#b54e76" stroke-width="2"/>
      <rect x="-112" y="-21" width="224" height="46" rx="17" fill="#c97974"/>
      <rect x="-112" y="-25" width="224" height="46" rx="17" fill="#fff9dc" stroke="#ca7665" stroke-width="2.5"/>
      ${sparkle4(-89, -2, 10, '#f7ab39')}${sparkle4(89, -2, 10, '#f7ab39')}
      <text text-anchor="middle" y="5" font-size="19" font-weight="900" fill="#81485c">步态花园 · 40u / 格</text>
    </g>`;
}

function lotus(x: number, y: number, scale: number) {
  return `<g transform="translate(${x} ${y}) scale(${scale})" stroke-linejoin="round">
    <ellipse cy="4" rx="21" ry="7" fill="#158998" opacity=".42"/>
    <path d="M0 0l15 6A20 8 0 1 1 19 2Z" fill="#7dd976" stroke="#379977" stroke-width="1.5"/>
    <path d="M-4 0L-12 -3M-6 1L-14 3" stroke="#b5ee85" stroke-linecap="round"/>
    <path d="M0 0Q-10 -9 0 -20Q10 -9 0 0Z" fill="#fff1f7" stroke="#e979a4"/>
    <path d="M0 0Q-13 2 -14 -13Q-5 -12 0 -3Q5 -12 14 -13Q13 2 0 0Z" fill="#ff9fc4" stroke="#cb668e"/>
    <ellipse cy="-3" rx="4" ry="2.8" fill="#ffe496"/>
  </g>`;
}

function pondArt({ pond, water }: SandboxMap['zones']) {
  return `<rect ${box(pond)} rx="62" fill="#b08b69" transform="translate(0 4)" opacity=".48"/>
    <rect ${box(pond)} rx="62" fill="#dec7a6" stroke="#bd9f7b" stroke-width="2"/>
    <rect ${box(pond)} rx="62" fill="none" stroke="#fff0c8" stroke-width="9" stroke-dasharray="19 4"/>
    <rect ${box(water)} rx="${water.radius}" fill="url(#pool)" stroke="#519daa" stroke-width="3"/>
    <g transform="translate(${water.x} ${water.y})">
      <path d="M16 27Q27 8 55 8H199M181 101H57Q28 101 21 87" fill="none" stroke="#effffe" stroke-width="4" stroke-linecap="round" opacity=".56"/>
      <path d="M95 28q7 5 14 0t14 0m46 8h18M36 67h17m17 18h26m46 -17q7 5 14 0t14 0" fill="none" stroke="white" stroke-linecap="round" stroke-width="2" opacity=".72"/>
      ${lotus(49, 37, 1)}${lotus(72, 22, .62)}${lotus(196, 83, .92)}${lotus(221, 62, .58)}
      ${sparkle4(153, 25, 6, 'white', .9)}${sparkle4(67, 69, 5, 'white')}${sparkle4(127, 89, 6, 'white', .8)}
    </g>`;
}

function gardenEdges(width: number, height: number) {
  // 低矮灌木只围在可行走范围外。边缘花簇与两边的树冠沿用同一画风。
  const plants = [[8, 180], [3, 265], [2, 548], [10, 615], [width - 4, 166], [width - 8, 480], [width - 3, 593]];
  for (let i = 0; i < 21; i++) plants.push([i * 60, height - 2 + (i % 3) * 6]);
  const flowers = [[85, 150], [428, 233], [63, 290], [460, 305], [102, 506], [384, 575], [499, 478], [735, 620], [1083, 469]];
  const bloom = (x: number, y: number) => `<g transform="translate(${x} ${y})">
    <path d="M0 3q-11 0 -14 -9Q-3 -8 0 3M1 2q2 -11 14 -12Q11 0 1 2" fill="#59ae72"/>
    ${petalBlossom(-5, -6, 6, '#fffdf7')}${petalBlossom(7, -3, 5, '#ff9eb6')}</g>`;
  return plants.map(([x, y]) => `<g transform="translate(${x} ${y})">
    <ellipse rx="41" ry="27" fill="#68a96a"/><ellipse cx="-7" cy="-10" rx="30" ry="21" fill="#98d878"/>
    <ellipse cx="18" cy="-8" rx="19" ry="15" fill="#77c47e"/>${bloom(7, -4)}</g>`).join('') +
    flowers.map(([x, y]) => bloom(x, y)).join('');
}

function groundArt(map: SandboxMap) {
  const { width, height, zones } = map;
  const { pavingH: h, pavingV: v, wood } = zones;
  const left = v.x, right = v.x + v.width, upper = h.y, lower = h.y + h.height;
  const path = `M${left} ${v.y}H${right}V${upper}H${h.x + h.width}V${lower}H${right}V${v.y + v.height}H${left}V${lower}H${h.x}V${upper}H${left}Z`;
  return scopeIds(`${patterns()}
    <rect width="${width}" height="${height}" fill="url(#lawn)"/>
    <rect width="${width}" height="${height}" fill="url(#grass)"/>
    ${skyline(width)}
    <rect ${box(wood)} fill="url(#wood)" stroke="#ba875f" stroke-width="4"/>
    <path d="${path}" fill="none" stroke="#87a278" stroke-width="9" stroke-linejoin="round" opacity=".4"/>
    <path d="${path}" fill="url(#stone)" stroke="#cabca6" stroke-width="3" stroke-linejoin="round"/>
    <path d="${path}" data-sandbox-grid="" fill="url(#ruler)" opacity="0"/>
    ${pondArt(zones)}${gardenEdges(width, height)}`, svgUid());
}

function planterArt() {
  const flowers = ['#ff8dbd', '#fff8f2', '#e0b6ff', '#ffbd6b'];
  const buds = [[-22, -41], [1, -46], [22, -40], [-30, -26], [-9, -27], [12, -29], [29, -23], [0, -14]];
  return `${groundShadow(3, -4, 46, 13, '#94705d4d')}
    <path d="M-43 -27V-17C-43 7 43 7 43 -17V-27" fill="#d68a64" stroke="#ab604d" stroke-width="2"/>
    <ellipse cy="-27" rx="43" ry="20" fill="#ffe1ab" stroke="#b57654" stroke-width="2"/>
    <ellipse cy="-28" rx="37" ry="15" fill="#54995a"/>
    ${buds.map(([x, y], i) => `<ellipse cx="${x}" cy="${y + 2}" rx="12" ry="11" fill="#81c661"/>
      ${petalBlossom(x, y - 3, 8.6, flowers[i % flowers.length], '#cb7084')}`).join('')}`;
}

function pillarArt() {
  return `${groundShadow(3, -1, 23, 7, '#ad745049')}
    <g fill="#fffaf0" stroke="#a97979" stroke-linejoin="round" stroke-width="1.8">
      <rect x="-18" y="-16" width="36" height="15" rx="4" fill="#dfb29e"/>
      <rect x="-12" y="-73" width="24" height="60" rx="3"/>
      <path d="M-6 -63V-22M2 -63V-22" stroke="#e8cbb5" stroke-width="4" stroke-linecap="round"/>
      <path d="M-17 -75H17V-68Q0 -63 -17 -68Z" fill="#f5acbc"/>
      <rect x="-18" y="-83" width="36" height="10" rx="4"/>
      <circle cy="-93" r="12" fill="#ffe78b" stroke="#cd9145"/>
      ${sparkle4(-2, -95, 7, 'white')}
    </g>`;
}

function obstacleNode(obstacle: SandboxMap['obstacles'][number]) {
  const { id, x, y, width, height } = obstacle;
  const art = id === 'sandbox_bench' ? `<g transform="scale(${width / 80} 1.65)">${renderEntranceBenchSVG()}</g>`
    : id === 'sandbox_flowerbed' ? planterArt() : pillarArt();
  return svgGroup(art, { 'data-sandbox-obstacle': id, transform: `translate(${x + width / 2} ${y + height})` });
}

export function createSandboxView(host: HTMLElement, scope: SceneScope, map: SandboxMap, change: Change, action: (id: SandboxAction) => void) {
  const { tools, metrics, tuning, sync } = toolbar(scope, change, action);
  const stage = svgNode(`<svg viewBox="0 0 ${map.width} ${map.height}" width="${map.width}" height="${map.height}" data-sandbox-stage="" aria-label="步态花园">${groundArt(map)}</svg>`);
  const ruler = stage.querySelector('[data-sandbox-grid]')!;
  const groundFx = svgGroup('', { 'pointer-events': 'none' });
  const world = svgGroup('');
  const overlay = svgGroup('', { 'pointer-events': 'none' });
  const obstacles = new Map<string, SVGGElement>(map.obstacles.map(o => [o.id, obstacleNode(o)] as const));
  world.append(...obstacles.values());
  stage.append(groundFx, world, overlay);
  const keys = h('div', { class: 'lab-keys' }, '点地面走 · 双击跑　　WASD / 方向键移动 · Shift 跑步 · 空格蹦跳　　1–5 切换操控对象 · Tab 对比步态');
  const panel = h('section', { class: 'gait-lab' }, h('style', { text: sandboxStyle }), tools, stage, keys, tuning.panel);
  host.append(panel);
  scope.own(() => panel.remove());
  return {
    stage, groundFx, world, overlay, obstacles, metrics,
    syncTuning: tuning.syncTuning, avoidPlayer: tuning.avoidPlayer, closeTuning: tuning.closeTuning,
    sync(opts: SandboxOptions) {
      sync(opts);
      ruler.setAttribute('opacity', opts.overlay ? '.65' : '0');
    },
  };
}
