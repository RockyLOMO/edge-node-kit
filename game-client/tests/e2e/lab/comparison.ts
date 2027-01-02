/** /lab/?mode=compare · 八个视角锁定同相位，录制仍走原采集宿主。 */
import type { Content } from '../../../src/core/content';
import type { GaitKind } from '../../../src/core/scene/movement/gait';
import { h } from '../../../src/ui/dom';
import { SceneScope } from '../../../src/ui/scope';
import type { LabBridge } from '../domains/dynamicVisual';
import { actions, appearanceFor, bodies, directions, exportPhases, makeComparison, phases, type Selection } from './comparisonArt';
import { motionLooks } from './studyLooks';
import './comparison.css';

const rates = { '1': '1×', '0.25': '0.25×' };
const views = { both: '男女对照', girl: '女孩放大', boy: '男孩放大' };

function selectionFromUrl() {
  const params = new URLSearchParams(location.search);
  const gait = params.get('gait');
  const body = params.get('body');
  const look = motionLooks.find(v => v.id === params.get('look')) ?? motionLooks[0];
  const selection: Selection = {
    look, gait: gait === 'walk' || gait === 'skip' ? gait : 'run',
    body: body === 'girl' || body === 'boy' ? body : 'both',
  };
  return { selection, rate: params.get('rate') === '1' ? '1' as const : '0.25' as const };
}

export function applyComparisonCapture() {
  const { selection, rate } = selectionFromUrl();
  const who = selection.body === 'boy' ? 'boy' : 'girl';
  const look = appearanceFor(selection.look, who);
  const lab = (window as Window & { motionLab?: Pick<LabBridge, 'setWho' | 'setOutfit' | 'setAppearance' | 'setMode' | 'setView'> }).motionLab;
  if (!lab) throw new Error('采集页尚未就绪');
  lab.setWho(who === 'girl' ? 'player' : 'boy');
  lab.setAppearance(look.appearance);
  lab.setOutfit(look.outfit);
  lab.setMode(selection.gait);
  lab.setView({ facing: null, zoom: 3 });
  // 采集桥没有速度 setter，录制按钮与实时预览均读取这一个原生选择器。
  const speed = document.querySelector<HTMLSelectElement>('section[data-lab] select[aria-label="速度"]');
  if (speed) speed.value = rate;
}

function choices<K extends string>(title: string, items: Record<K, string>, active: K, change: (key: K) => void) {
  const group = h('div', { class: 'cmp-options', role: 'group', 'aria-label': title });
  for (const value of Object.keys(items) as K[]) {
    const button = h('button', { type: 'button', 'aria-pressed': String(value === active) }, items[value]);
    button.onclick = () => {
      if (active === value) return;
      active = value;
      for (const child of group.children) child.setAttribute('aria-pressed', String(child === button));
      change(value);
    };
    group.append(button);
  }
  return group;
}

function comparisonBoard(scene: ReturnType<typeof makeComparison>) {
  const header = h('div', { class: 'cmp-headings' }, h('span'), directions.map(([, text]) => h('span', {}, text)));
  return [header, ...scene.rows.map(({ id, actors }) => h('section', {
    class: 'cmp-row', 'data-body': id, 'aria-label': bodies[id],
  }, h('strong', {}, bodies[id]), actors.map(({ svg }) => h('div', {}, svg))))];
}

function transport(scope: SceneScope, scene: () => ReturnType<typeof makeComparison>, rate: () => number) {
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = String(phases - 1);
  slider.step = '1';
  slider.setAttribute('aria-label', '动作相位');
  const counter = h('output');
  const toggle = h('button', { type: 'button', class: 'cmp-primary' }, '暂停');
  let phase = 0;
  let displayed = -1;
  function draw() {
    scene().draw(phase);
    const n = Math.floor(phase * phases);
    if (displayed !== n) {
      displayed = n;
      slider.value = String(n);
      counter.textContent = 'φ ' + String(n).padStart(2, '0') + ' / 31';
    }
  }
  const loop = scope.raf(dt => {
    phase = (phase + dt * rate() / scene().cycleMs) % 1;
    draw();
  });
  function play(on: boolean) {
    if (on) loop.resume();
    else loop.pause();
    toggle.textContent = on ? '暂停' : '播放';
  }
  function seek(n: number) {
    play(false);
    phase = ((n + phases) % phases) / phases;
    draw();
  }
  const step = (n: number) => seek(Math.floor(phase * phases) + n);
  slider.oninput = () => seek(Number(slider.value));
  toggle.onclick = () => play(!loop.running);
  scope.listen(window, 'keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || (event.target as HTMLElement)?.matches('select,input')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') step(event.key === 'ArrowLeft' ? -1 : 1);
    else if (event.key === ' ' && !(event.target as HTMLElement)?.matches('button,a')) play(!loop.running);
    else return;
    event.preventDefault();
  });
  const node = h('div', { class: 'cmp-transport' },
    h('button', { type: 'button', onclick: () => step(-1) }, '上一帧'), toggle,
    h('button', { type: 'button', onclick: () => step(1) }, '下一帧'), slider, counter,
    h('button', { type: 'button', onclick: () => seek(0) }, '归零'));
  return { node, draw };
}

export function mountComparison(app: HTMLElement, content: Content) {
  const scope = new SceneScope();
  const { selection, rate: initialRate } = selectionFromUrl();
  let rate: keyof typeof rates = initialRate;
  let scene = makeComparison(content, selection);
  const board = h('div', { class: 'cmp-board' }, comparisonBoard(scene));
  const controls = transport(scope, () => scene, () => Number(rate));
  const record = h('div', { class: 'cmp-links' });
  function updateLinks() {
    const url = new URL(location.href);
    const state = { look: selection.look.id, body: selection.body, gait: selection.gait, rate };
    for (const [key, value] of Object.entries(state)) url.searchParams.set(key, value);
    history.replaceState(history.state, '', url);
    record.replaceChildren(...scene.rows.map(({ id }) => {
      const query = new URLSearchParams({ mode: 'capture', menu: '1', ...state, body: id });
      return h('a', { href: './?' + query }, '录制' + bodies[id]);
    }));
  }
  function rebuild() {
    scene = makeComparison(content, selection);
    board.replaceChildren(...comparisonBoard(scene));
    controls.draw();
    updateLinks();
  }

  const outfits = document.createElement('select');
  outfits.setAttribute('aria-label', '搭配');
  for (const look of motionLooks) outfits.add(new Option(look.label, look.id));
  outfits.value = selection.look.id;
  outfits.onchange = () => { selection.look = motionLooks[outfits.selectedIndex]; rebuild(); };
  const toolbar = h('div', { class: 'cmp-tools' }, outfits,
    choices<GaitKind>('动作', actions, selection.gait, gait => { selection.gait = gait; rebuild(); }),
    choices('速度', rates, rate, next => { rate = next; updateLinks(); }),
    choices('身形', views, selection.body, body => { selection.body = body; rebuild(); }));

  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'cmp-primary';
  save.textContent = '导出 32 相位图';
  const notice = h('span', { role: 'status' });
  save.onclick = async () => {
    save.disabled = true;
    const frozen = { ...selection };
    try {
      await exportPhases(content, frozen, count => { notice.textContent = '正在绘制 ' + count + ' / ' + phases; });
      notice.textContent = actions[frozen.gait] + '相位图已导出';
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '导出失败，请重试';
    } finally {
      save.disabled = false;
    }
  };
  const header = h('header', {}, h('a', { href: './' }, '‹ 返回目录'), h('h1', {}, '四向动作对照'), notice, record, save);
  const page = h('main', { class: 'lab-compare' }, header, toolbar, board, controls.node);
  app.replaceChildren(page);
  controls.draw();
  updateLinks();
  scope.listen(window, 'pagehide', event => { if (!event.persisted) scope.dispose(); });
}
