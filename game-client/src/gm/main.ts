import './gm.css';
import { ApiClient, ApiError, NetworkError } from '../auth/api';
import { h } from '../ui/dom';
import { formatMinuteOfDay as hm, isShopOpenAt, localDateTime, localMinuteOfDay, SHOP_IDS, type ShopId } from '../../../shared/clock/worldSchedule';
import type { GameSettings } from '../../../shared/gm/gameSettings';
import type { GmOverview, GmScope } from '../../../shared/gm/adminProtocol';
import { box, button, field, hours, icon, input, labels, modes, note, panorama, seconds, shops, world } from './ui';
import { editor, type EditorContext, type Tab } from './settings';
import { audit } from './audit';
import { captureClientError, installClientErrors } from '../ui/scene/platform/clientErrors';

const api = new ApiClient(new URL('../', location.href).href);
installClientErrors({ apiRoot: api.root, surface: 'gm' });
const root = document.getElementById('gm')!;
const routes = { home: '运行概览', settings: '游戏设置', audit: '操作审计' };
type Route = keyof typeof routes;
const roleNames = { viewer: '查看员', operator: '操作员', admin: '管理员' };
const brand = () => box('brand', icon('star'), box('', '星语小镇', h('small', {}, '管理后台')));
const feedback = box('feedback');
feedback.setAttribute('role', 'status');
const sync = box('sync');
const content = box('content');
const title = h('h1');
const message = (e: unknown) => e instanceof ApiError ? e.message : '连接失败，请检查网络后重试。';
let overview: GmOverview | undefined, sampledAt = 0, writing = false;
let page: Route = 'home', count = 0;
let edit: ReturnType<typeof editor> | undefined;
let tick = () => {};
const now = () => overview!.serverTimeMs + Math.floor(performance.now() - sampledAt);
const stale = () => !overview || performance.now() - sampledAt >= 15000;
function notify(text = '', error = false) {
  feedback.classList.toggle('error', error);
  feedback.replaceChildren(...(text ? [h('span', {}, text), button('关闭', () => notify(), 'link')] : []));
}
function update() {
  if (!overview) return;
  sync.textContent = stale() ? '同步中 · 暂停写入' : '上次同步 ' + seconds(overview.serverTimeMs);
  sync.classList.toggle('error', stale());
  tick();
}
function accept(next: GmOverview) {
  if (overview && (overview.userId !== next.userId || overview.role !== next.role)) {
    gate('登录账号或权限已变化，请重新连接。', true);
    return false;
  }
  if (overview && (next.serverTimeMs < overview.serverTimeMs || next.settingsRevision < overview.settingsRevision ||
    next.global.revision < overview.global.revision || (next.self?.revision ?? 0) < (overview.self?.revision ?? 0))) return false;
  overview = next;
  sampledAt = performance.now();
  update();
  return true;
}
function expired(e: unknown) {
  if (e instanceof ApiError && e.status === 401) { gate('会话已过期，请重新登录。'); return true; }
  if (e instanceof ApiError && e.status === 403) { gate('拒绝访问 · 当前账号没有管理权限。', true); return true; }
  return false;
}

let pending: Promise<boolean> | undefined;
function refresh() {
  if (pending) return pending;
  const sample = overview;
  pending = api.gmOverview().then(next => !!overview && accept(next)).catch(e => {
    if (sample === overview && !expired(e)) sync.textContent = '同步失败 · 等待重试';
    return false;
  }).finally(() => { pending = undefined; });
  return pending;
}

const attempts = new Map<string, string>();
const submit: EditorContext['submit'] = async payload => {
  if (stale() || writing) { notify('正在同步，暂时无法提交。', true); return false; }
  const key = JSON.stringify(payload), requestId = attempts.get(key) ?? crypto.randomUUID();
  attempts.set(key, requestId);
  writing = true;
  content.inert = true;
  notify('提交中…');
  update();
  try {
    const result = 'scope' in payload ? await api.putGmClock({ ...payload, requestId }) : await api.putGmSettings({ ...payload, requestId });
    if (!overview) return false;
    accept(result.overview);
    attempts.delete(key);
    notify('已提交 · 操作 #' + result.operationId + ' · 版本 v' + result.revision + (result.expiresRealMs ? ' · ' + seconds(result.expiresRealMs) + ' 到期' : ''));
    return true;
  } catch (e) {
    if (expired(e)) return false;
    if (e instanceof NetworkError) {
      await refresh();
      try {
        const record = (await api.gmAudit({ actorId: overview!.userId })).items.find(v => v.requestId === requestId);
        if (record) {
          notify('审计已确认提交 · 操作 #' + record.id + ' · 版本 v' + record.after.revision);
          attempts.delete(key);
          return true;
        }
      } catch (err) { if (expired(err)) return false; }
      notify('未能确认结果，草稿已保留。请核对审计或用相同内容重试。请求 ID ' + requestId, true);
    } else if (e instanceof ApiError && e.status === 409) {
      const ok = await refresh();
      notify(ok ? '日期或版本发生变化，已刷新生效值。请核对差异并重新确认。' : '版本冲突，刷新失败。请稍后核对并重新确认。', true);
    } else {
      notify(message(e) + ' 草稿已保留。', true);
    }
    return false;
  } finally {
    writing = false;
    content.inert = false;
    update();
  }
};

function dashboard() {
  const clocks = box('clocks'), venues = box('venues'), landscape = box('landscape');
  const cards = (['real', 'global', 'self'] as const).map(scope => {
    const time = h('strong'), date = note(), status = box('source');
    const card = button('', () => void go('settings', { scope: scope === 'self' ? 'self' : 'global' }), 'clock-card ' + scope);
    card.append(box('flow', box('inline', icon('clock'), labels[scope]), icon('arrow')), time, date, status);
    clocks.append(card);
    return (o: GmOverview, real: number) => {
      const reading = scope === 'real' ? { effectiveScope: 'real' as const, worldTimeMs: real } : world(o, real, scope === 'self');
      const state = reading.effectiveScope === 'real' ? null : o[reading.effectiveScope];
      time.textContent = seconds(reading.worldTimeMs);
      date.textContent = localDateTime(reading.worldTimeMs).dateKey + ' · UTC+8';
      status.textContent = !state ? (scope === 'real' ? '上海时间' : '跟随现实') :
        (scope === 'self' && reading.effectiveScope === 'global' ? '随全服 · ' : '') + modes[state.mode] + ' · 剩 ' + Math.ceil((state.expiresRealMs! - real) / 60000) + ' 分钟';
    };
  });
  const rows = SHOP_IDS.map(id => {
    const status = box('tag'), span = h('b');
    const row = button('', () => void go('settings', { tab: 'shops', shop: id }), 'venue');
    row.append(h('b', {}, shops[id]), span, status, icon('arrow'));
    venues.append(row);
    return (v: GameSettings, minute: number) => {
      const open = isShopOpenAt(id, minute, v.hours);
      span.textContent = hours(v, id);
      status.textContent = open ? '营业中' : '已打烊';
      status.classList.toggle('closed', !open);
    };
  });
  const bus = button('', () => void go('settings', { tab: 'driver' }), 'bus');
  const busText = box(''), cutoff = h('strong');
  bus.append(box('flow', h('b', {}, '公交班次截止'), icon('arrow')), cutoff, busText);
  let shown = -1;
  tick = () => {
    const o = overview!, real = now(), minute = localMinuteOfDay(world(o, real, true).worldTimeMs);
    cards.forEach(fn => fn(o, real));
    rows.forEach(fn => fn(o.settings, minute));
    if (shown !== minute) landscape.replaceChildren(panorama(minute, '本人小镇'));
    shown = minute;
    cutoff.textContent = hm(o.settings.driver.cutoff);
    busText.textContent = minute < o.settings.driver.cutoff && isShopOpenAt('bus_company', minute, o.settings.hours) ? '可接新班次' : '已停止接新班次';
  };
  content.replaceChildren(clocks, box('grid overview', box('panel', box('flow', h('h2', {}, '店铺营业'), note('按本人有效时间')), venues),
    box('side', landscape, bus)));
  update();
}

type Destination = { scope?: GmScope; tab?: Tab; shop?: ShopId; restore?: GameSettings };
const readHash = (): Route => location.hash === '#/audit' ? 'audit' : location.hash === '#/settings' ? 'settings' : 'home';
const url = (p: Route) => location.pathname + (p === 'home' ? '' : '#/' + p);
function canLeave() { return !writing && (!edit?.dirty() || confirm('有未提交的草稿，确定放弃并离开吗？')); }
async function go(next: Route, dest: Destination = {}, fromHistory = false) {
  if (!overview) return;
  if (!canLeave()) { history.replaceState(null, '', url(page)); return; }
  if (!fromHistory && readHash() !== next) history.pushState(null, '', url(next));
  page = next;
  const current = ++count;
  edit = undefined;
  tick = () => {};
  notify();
  title.textContent = routes[page];
  root.querySelectorAll('nav button').forEach(b => b.setAttribute('aria-current', b.getAttribute('data-page') === page ? 'page' : 'false'));
  window.scrollTo(0, 0);
  if (page === 'home') return dashboard();
  if (page === 'audit') {
    content.replaceChildren(audit(api, overview, restore => void go('settings', { tab: 'shops', restore }), expired));
    return;
  }
  content.replaceChildren(note('正在读取游戏设置…'));
  try {
    const [view, fresh] = await Promise.all([api.gmSettings(), refresh()]);
    if (current !== count || !overview) return;
    if (!fresh || view.role !== overview.role || view.revision !== overview.settingsRevision) throw new Error();
    edit = editor({ overview: () => overview!, now, ready: () => !stale() && !writing, refresh, submit }, view, dest.tab ?? 'clock', dest.scope ?? 'self', dest.shop, dest.restore);
    content.replaceChildren(edit.root);
    tick = edit.tick;
  } catch (e) {
    if (current === count && !expired(e)) content.replaceChildren(note('游戏设置读取失败'), button('重试', () => void go(next, dest), '', 'back'));
  }
}

async function logout() {
  if (!canLeave()) return;
  try { await api.logout(); gate(); } catch (e) { alert(message(e)); }
}
function gate(text = '', signed = false) {
  ++count;
  overview = undefined;
  edit = undefined;
  attempts.clear();
  tick = () => {};
  document.querySelector('dialog')?.close();
  const username = input('账号', '', { autocomplete: 'username', required: true });
  const password = input('密码', '', { type: 'password', autocomplete: 'current-password', required: true });
  const error = box('error', text);
  const login = h('button', { class: 'primary', type: 'submit' }, '登录后台') as HTMLButtonElement;
  const form = h('form', { class: 'controls' }, field('账号', username), field('密码', password), login);
  form.onsubmit = async e => {
    e.preventDefault();
    login.disabled = true;
    try {
      const result = await api.login({ username: username.value.trim(), password: password.value });
      password.value = '';
      if (result.status !== 'ok') error.textContent = '账号正在使用中，请先在原设备退出。';
      else await connect();
    } catch (err) { error.textContent = message(err); }
    finally { login.disabled = false; }
  };
  root.replaceChildren(box('gate', box('panel', brand(), error, signed ? box('actions', button('重新连接', connect), button('退出登录', logout, '', 'logout')) : form)));
}
async function connect() {
  try {
    const { session } = await api.session();
    if (!session) return gate();
    const o = await api.gmOverview();
    if (o.userId !== session.user.id || !accept(o)) return gate('账号发生变化，请重新连接。', true);
    const nav = h('nav', {}, (Object.keys(routes) as Route[]).map(id => {
      const b = button(routes[id], () => { if (id !== page) void go(id); }, '', id);
      b.dataset.page = id;
      return b;
    }));
    const site = location.host;
    document.title = site + ' · 星语小镇管理后台';
    root.replaceChildren(h('aside', {}, brand(), nav, box('rail-site', 'Starry Town')),
      h('main', {}, h('header', {}, box('inline', box('tag site', site), title), box('account', sync,
        h('b', {}, session.user.username), roleNames[o.role], button('退出', logout, 'link', 'logout'))), feedback, content));
    await go(readHash(), {}, true);
  } catch (e) {
    if (!expired(e)) {
      captureClientError('boot', e);
      root.replaceChildren(box('gate', box('panel', note(message(e)), button('重新连接', connect))));
    }
  }
}
window.addEventListener('hashchange', () => { if (readHash() !== page) void go(readHash(), {}, true); });
window.addEventListener('beforeunload', e => { if (edit?.dirty() || writing) { e.preventDefault(); e.returnValue = true; } });
function poll() { if (overview && !document.hidden) void refresh(); }
document.addEventListener('visibilitychange', poll);
window.addEventListener('online', poll);
window.setInterval(poll, 5000);
window.setInterval(() => { if (!document.hidden) update(); }, 1000);
void connect();
