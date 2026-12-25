import { h } from '../ui/dom';
import { formatMinuteOfDay as hm, isShopOpenAt, localDateTime, localMinuteOfDay, SHOP_IDS, type ShopId } from '../../../shared/clock/worldSchedule';
import { CLOCK_TTLS, clockAnchorOnRealDay, type ClockMode } from '../../../shared/gm/gmClock';
import { FASHION_POSTS } from '../core/service/fashionPosts';
import { FASHION_ROLE_IDS } from '../../../shared/service/service-contracts';
import { FASHION_MATERIAL_IDS, FASHION_MATERIAL_NAMES } from '../../../shared/actor/fashionDesign';
import { FASHION_THEME_IDS, type GameSettings, validateGameSettings } from '../../../shared/gm/gameSettings';
import { GM_CONFIRMATION, type GmClockWrite, type GmOverview, type GmScope, type GmSettingsView, type GmSettingsWrite } from '../../../shared/gm/adminProtocol';
import { asMinute, box, button, changes, dateTime, diagnosticOptions, effects, fashionShow, field, hours, input, modes, note, panorama, seconds, shops, themeName, timeField, toggleText, weekdays, world } from './ui';

export type Tab = keyof typeof tabs;
type Write = Omit<GmClockWrite, 'requestId'> | Omit<GmSettingsWrite, 'requestId'>;
export interface EditorContext {
  overview(): GmOverview;
  now(): number;
  ready(): boolean;
  refresh(): Promise<boolean>;
  submit(write: Write): Promise<boolean>;
}
const tabs = { clock: '世界时钟', shops: '店铺营业', fashion: '时尚馆', driver: '公交班次', diagnostics: '交互诊断' };
const presets = { '06:00': '清晨', '10:00': '上午', '12:00': '正午', '18:30': '黄昏', '21:00': '夜晚', '23:59': '跨日前夕' };
const continuity = '在办业务可继续完成或取消，店内玩家可安全离场。';
const validReason = (s: string) => s.trim().length >= 4 && s.trim().length <= 120;
function confirmation(title: string, lines: string[], reason: string) {
  const token = GM_CONFIRMATION;
  const dialog = document.createElement('dialog');
  const word = input('确认词', '', { placeholder: token });
  const confirm = button('确认' + title, () => { if (word.value === token) dialog.close('yes'); }, 'danger', 'check');
  confirm.disabled = true;
  word.oninput = () => { confirm.disabled = word.value !== token; };
  dialog.setAttribute('aria-label', title);
  dialog.append(box('dialog-content', box('eyebrow', location.host + '  /  全服'), h('h2', {}, title),
    lines.map(line => h('div', {}, line)), note(continuity), note('变更原因 · ' + reason),
    field('输入「' + token + '」确认', word), box('actions', button('取消', () => dialog.close()), confirm)));
  document.body.append(dialog);
  dialog.showModal();
  return new Promise<boolean>(resolve => { dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); }; });
}

function ruleDraft(v: GameSettings) {
  return { shops: Object.fromEntries(SHOP_IDS.map(id => [id, { open: hm(v.hours[id].openMinute), close: hm(v.hours[id].closeMinute) }])),
    fashion: { wages: { ...v.fashion.wages }, materialPrices: { ...v.fashion.materialPrices },
      weeklyThemes: [...v.fashion.weeklyThemes], weekendShowMinute: hm(v.fashion.weekendShowMinute) },
    cutoff: hm(v.driver.cutoff), diagnostics: { ...v.diagnostics }, reason: '' };
}
function clockDraft(scope: GmScope, o: GmOverview, now: number) {
  return { scope, time: hm(localMinuteOfDay(world(o, now, scope === 'self').worldTimeMs)),
    mode: 'run' as ClockMode, ttl: 30 as typeof CLOCK_TTLS[number], reason: '' };
}

export function editor(ctx: EditorContext, view: GmSettingsView, tab: Tab, scope: GmScope, shop?: ShopId, restore?: GameSettings) {
  const root = box('editor');
  const o = ctx.overview;
  let clock = clockDraft(scope, o(), ctx.now());
  let rules = ruleDraft(restore ?? view.values);
  let clockDirty = false, ruleDirty = !!restore;
  let refreshView = () => {};
  const dirty = () => clockDirty || ruleDirty;
  const mark = () => { if (tab === 'clock') clockDirty = true; else ruleDirty = true; refreshView(); };
  const reasonField = (draft: {reason: string}, required: boolean) => {
    const el = input('变更原因', draft.reason, { maxlength: 120, placeholder: required ? '请填写 4–120 个字符' : '可选，记录本次调试目的' });
    el.oninput = () => { draft.reason = el.value; mark(); };
    return field('变更原因' + (required ? ' *' : ''), el);
  };
  function render() {
    const nav = box('tabs', (Object.keys(tabs) as Tab[]).map(id => {
      const b = button(tabs[id], () => { tab = id; render(); }, tab === id ? 'active' : '');
      b.setAttribute('aria-pressed', String(tab === id));
      return b;
    }));
    root.replaceChildren(nav, tab === 'clock' ? clockPage() : rulesPage());
    refreshView();
  }

  function clockPage() {
    const self = clock.scope === 'self';
    const range = self ? '本人' : '全服';
    const before = box(''), after = box(''), effect = box('impact'), offset = note(), fallback = note();
    const live = box('live');
    const time = timeField('目标时间', clock.time, v => { clock.time = v; mark(); }, 60);
    const choices = Object.entries(presets).map(([v, label]) => {
      const btn = button(label, () => {
        time.querySelector('input')!.value = v;
        time.querySelector('input')!.dispatchEvent(new Event('input'));
      });
      btn.append(h('b', {}, v));
      return btn;
    });
    async function switchScope(next: GmScope) {
      if (next === clock.scope || !await ctx.refresh() || !root.isConnected) return;
      clock = clockDraft(next, o(), ctx.now());
      clockDirty = false;
      render();
    }
    const modeButtons = (['run', 'fixed'] as const).map(m => button(modes[m], () => { clock.mode = m; mark(); }));
    const ttlButtons = CLOCK_TTLS.map(t => button(t + ' 分钟', () => { clock.ttl = t; mark(); }));
    async function apply(release: boolean) {
      const current = o(), now = ctx.now();
      const mode = release ? 'inherit' : clock.mode;
      const reason = clock.reason.trim();
      const payload: Write = { expectedRevision: current[clock.scope]?.revision ?? 0,
        expectedLocalDate: localDateTime(now).dateKey, scope: clock.scope, mode, time: release ? null : clock.time,
        ttlMinutes: release ? null : clock.ttl, reason, confirmation: self ? '' : GM_CONFIRMATION };
      if (!self) {
        const target = release ? now : clockAnchorOnRealDay(now, clock.time);
        if (!target || !await confirmation(release ? '解除全服覆盖' : '应用到全服', [
          dateTime(world(current, now).worldTimeMs) + ' → ' + dateTime(target),
          release ? '立即跟随现实，无到期时间' : modes[mode] + ' · 预计到期 ' + dateTime(now + clock.ttl * 60000),
          effects(current.settings, current.settings, localMinuteOfDay(world(current, now).worldTimeMs), localMinuteOfDay(target)),
        ], reason)) return;
      }
      if (root.isConnected && await ctx.submit(payload)) {
        clock = clockDraft(clock.scope, o(), ctx.now());
        clockDirty = false;
        render();
      }
    }
    const save = button('应用到' + range, () => void apply(false), 'primary', 'check');
    const clear = button('解除' + range + '覆盖', () => void apply(true), '', 'back');
    const personal = box('warning', note('你的游戏仍在使用本人时间'), button('去解除本人覆盖', () => void switchScope('self')));
    const previewOnly = note('当前权限仅可预览此范围');
    const warning = box('warning', previewOnly, personal);
    let oldBefore = -1, oldAfter: number | null = -1;
    refreshView = () => {
      const current = o(), now = ctx.now(), active = world(current, now, self);
      const minute = localMinuteOfDay(active.worldTimeMs), next = asMinute(clock.time);
      const canWrite = self ? current.canWriteSelf : current.canWriteGlobal;
      const invalid = !canWrite || !ctx.ready() || (!self && !validReason(clock.reason));
      save.disabled = invalid || next === null;
      clear.disabled = invalid || active.effectiveScope !== clock.scope;
      live.textContent = range + ' · ' + seconds(active.worldTimeMs) + '  /  v' + (current[clock.scope]?.revision ?? 0);
      if (minute !== oldBefore) before.replaceChildren(panorama(minute, '当前' + range));
      if (next !== oldAfter) after.replaceChildren(next === null ? box('invalid', '请按 HH:mm 输入有效时间') : panorama(next, '拟变更'));
      oldBefore = minute;
      oldAfter = next;
      const diff = (next ?? 0) - localMinuteOfDay(now);
      offset.textContent = next === null ? '时间无效' : range + ' · 相对现实' + (diff >= 0 ? ' +' : ' −') + Math.abs(diff) + ' 分钟';
      effect.textContent = next === null ? '' : effects(current.settings, current.settings, minute, next);
      fallback.textContent = '预计 ' + seconds(now + clock.ttl * 60000) + ' 到期，回到' + (self ? '全服时间' : '现实时间');
      previewOnly.hidden = canWrite;
      personal.hidden = self || world(current, now, true).effectiveScope !== 'self';
      warning.hidden = personal.hidden && previewOnly.hidden;
      choices.forEach((b, i) => b.setAttribute('aria-pressed', String(clock.time === Object.keys(presets)[i])));
      modeButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(clock.mode === ['run', 'fixed'][i])));
      ttlButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(clock.ttl === CLOCK_TTLS[i])));
    };
    return box('grid clock-editor', box('panel preview', box('flow', h('h2', {}, '小镇预览'), live), before, after, offset, effect, fallback, note(continuity)),
      box('panel controls', box('segment', button('本人', () => void switchScope('self'), self ? 'active' : ''), button('全服', () => void switchScope('global'), self ? '' : 'active')),
        field('目标时间 · 上海时间', time), box('presets', choices),
        field('运行模式', box('segment', modeButtons)), field('有效期 · 现实时间', box('segment', ttlButtons)),
        reasonField(clock, !self), warning, box('actions', clear, save)));
  }

  function rulesPage() {
    const defaults = ruleDraft(view.defaults);
    const status = box('rule-status'), preview = box('diff'), warning = box('error');
    const liveRows = new Map<ShopId, HTMLElement>();
    const rows = SHOP_IDS.map(id => {
      const values = rules.shops[id], live = box('row-live');
      liveRows.set(id, live);
      return box('shop-row' + (shop === id ? ' selected' : ''), box('row-heading', h('h3', {}, shops[id]), live),
        box('row-values', note('生效 ', h('b', {}, hours(o().settings, id)), '　默认 ', hours(view.defaults, id)),
          box('flow', timeField(shops[id] + '开门', values.open, v => { values.open = v; mark(); }), '至',
            timeField(shops[id] + '关门', values.close, v => { values.close = v; mark(); }))),
        button('恢复默认', () => { rules.shops[id] = { ...defaults.shops[id] }; mark(); render(); }, 'link'));
    });
    const cutoff = timeField('司机截止', rules.cutoff, v => { rules.cutoff = v; mark(); });
    const gap = note();
    const currentCutoff = note();
    const driver = box('driver', h('h3', {}, '司机接新班次截止时间'), currentCutoff, cutoff, gap,
      button('恢复默认', () => { rules.cutoff = defaults.cutoff; mark(); render(); }, 'link'));
    const { minFps, maxFps } = view.constraints;
    const threshold = input('低帧阈值', String(rules.diagnostics.lowFpsThreshold), {
      type: 'number', inputmode: 'numeric', min: minFps, max: maxFps, step: 1, required: true, disabled: !o().canWriteGlobal,
    });
    threshold.oninput = () => {
      rules.diagnostics.lowFpsThreshold = threshold.valueAsNumber;
      mark();
    };
    const diagnostics = box('diagnostics', note('物品轮廓适用于小屋和超市。显示帧数与上报日志可独立设置，发布后自动同步到正在游戏的设备。'),
      diagnosticOptions.map(({ key, label, legend, hint }) => {
        const toggle = button('', () => {
          rules.diagnostics[key] = !rules.diagnostics[key];
          sync();
          mark();
        }, 'diagnostic-toggle');
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-label', label);
        toggle.disabled = !o().canWriteGlobal;
        function sync() {
          toggle.setAttribute('aria-checked', String(rules.diagnostics[key]));
          toggle.textContent = toggleText(rules.diagnostics[key]);
        }
        sync();
        return box('flow diagnostic-option', box('', h('h3', {}, label),
          note(h('span', { class: 'diagnostic-legend ' + key }, legend), ' · ' + hint)), toggle);
      }),
      box('flow diagnostic-threshold', box('', h('h3', {}, '低帧阈值'),
        note(`输入 ${minFps}–${maxFps} 的整数，默认 ${defaults.diagnostics.lowFpsThreshold} FPS`)),
        box('inline', threshold, 'FPS')),
      note('持续低帧期间不重复上报。日志只含场景、平均帧率、最低帧率、持续时间和阈值。'));
    const { minWage, maxWage, minMaterialPrice, maxMaterialPrice } = view.constraints;
    const schedule = note();
    const price = (name: string, value: number, min: number, max: number, set: (n: number) => void) => {
      const control = input(name, String(value), { type:'number', inputmode:'numeric', min, max, step:1, required:true });
      control.oninput = () => {
        control.setAttribute('aria-invalid', String(!control.validity.valid));
        set(control.valueAsNumber);
        mark();
      };
      return field(name, box('inline', control, '币'));
    };
    const fashion = () => h('fieldset', { class:'fashion-settings', disabled:!o().canWriteGlobal },
      h('h3', {}, '周末演出'), box('flow', timeField('周末开演时间', rules.fashion.weekendShowMinute,
        value => { rules.fashion.weekendShowMinute = value; mark(); }), schedule),
      h('h3', {}, '每周主题'), box('fashion-fields', weekdays.map((day,i) => {
        const select = h('select', { 'aria-label':day+'主题' }, FASHION_THEME_IDS.map(id =>
          h('option', { value:id, selected:rules.fashion.weeklyThemes[i] === id }, themeName(id)))) as HTMLSelectElement;
        select.onchange = () => {
          rules.fashion.weeklyThemes[i] = FASHION_THEME_IDS[select.selectedIndex];
          mark();
        };
        return field(day, select);
      })),
      h('h3', {}, '每单工资'), note(`填入 ${minWage}–${maxWage} 的整数。已签工单按签发时的工资结算。`),
      box('fashion-fields', FASHION_ROLE_IDS.map(id => price(FASHION_POSTS[id].zh + '工资', rules.fashion.wages[id], minWage, maxWage,
        value => { rules.fashion.wages[id] = value; }))),
      h('h3', {}, '材料单价'), note(`填入 ${minMaterialPrice}–${maxMaterialPrice} 的整数。超市和时尚馆使用相同单价。`),
      box('fashion-fields', FASHION_MATERIAL_IDS.map(id => price(FASHION_MATERIAL_NAMES[id][1] + '单价', rules.fashion.materialPrices[id],
        minMaterialPrice, maxMaterialPrice, value => { rules.fashion.materialPrices[id] = value; }))));
    function values() {
      return validateGameSettings({ hours: Object.fromEntries(SHOP_IDS.map(id => [id,
        { openMinute: asMinute(rules.shops[id].open), closeMinute: asMinute(rules.shops[id].close) }])), driver: { cutoff: asMinute(rules.cutoff) }, diagnostics: rules.diagnostics,
        fashion: { ...rules.fashion, weekendShowMinute: asMinute(rules.fashion.weekendShowMinute) } });
    }
    const publish = button('发布全服规则', async () => {
      const current = o(), v = values(), reason = rules.reason.trim();
      if (!v || !await confirmation('发布全服规则', ['规则长期有效，时钟到期后仍保留。', ...changes(current.settings, v)], reason)) return;
      if (root.isConnected && await ctx.submit({ expectedRevision: current.settingsRevision, reason,
        confirmation: GM_CONFIRMATION, values: v, schemaVersion: 1 })) {
        rules = ruleDraft(o().settings);
        ruleDirty = false;
        render();
      }
    }, 'primary', 'check');
    refreshView = () => {
      const current = o(), global = world(current, ctx.now()).worldTimeMs, minute = localMinuteOfDay(global), v = values();
      const diff = v ? changes(current.settings, v) : [];
      liveRows.forEach((el, id) => {
        el.textContent = isShopOpenAt(id, minute, current.settings.hours) ? '营业中' : '已打烊';
        rows[SHOP_IDS.indexOf(id)].querySelector('p b')!.textContent = hours(current.settings, id);
      });
      status.textContent = '全服 ' + seconds(global) + ' · v' + current.settingsRevision;
      currentCutoff.textContent = '生效 ' + hm(current.settings.driver.cutoff) + '　默认 ' + defaults.cutoff;
      gap.textContent = v ? '距公交公司关门还有 ' + (v.hours.bus_company.closeMinute - v.driver.cutoff) + ' 分钟' : '';
      const bad = SHOP_IDS.find(id => {
        const a = asMinute(rules.shops[id].open), b = asMinute(rules.shops[id].close);
        return a === null || b === null || b - a < view.constraints.minOpenMinutes;
      });
      threshold.setAttribute('aria-invalid', String(!threshold.validity.valid));
      schedule.textContent = v ? '周六、周日 ' + fashionShow(v) : '';
      const invalidPay = FASHION_ROLE_IDS.some(id => {
        const n = rules.fashion.wages[id];
        return !Number.isInteger(n) || n < minWage || n > maxWage;
      });
      const invalidPrice = FASHION_MATERIAL_IDS.some(id => {
        const n = rules.fashion.materialPrices[id];
        return !Number.isInteger(n) || n < minMaterialPrice || n > maxMaterialPrice;
      });
      warning.textContent = v ? '' : bad ? shops[bad] + '须按 HH:mm 输入，当日营业至少 ' + view.constraints.minOpenMinutes + ' 分钟'
        : !threshold.validity.valid ? `低帧阈值须为 ${minFps}–${maxFps} 的整数`
        : invalidPay ? `时尚馆工资须为 ${minWage}–${maxWage} 的整数`
        : invalidPrice ? `材料单价须为 ${minMaterialPrice}–${maxMaterialPrice} 的整数`
        : asMinute(rules.fashion.weekendShowMinute) === null ? '时尚馆开演时间须按 HH:mm 输入'
        : '司机截止 ' + rules.cutoff + ' 须晚于公交公司开门且不晚于关门 ' + rules.shops.bus_company.close;
      preview.replaceChildren(...diff.map(s => note(s)), v && diff.length ? box('impact', effects(current.settings, v, minute, minute)) : note('暂无可发布的变更'));
      publish.disabled = !ctx.ready() || !current.canWriteGlobal || !diff.length || !validReason(rules.reason);
    };
    return box('grid rules-editor', box('panel', box('flow', h('h2', {}, tabs[tab]), button(tab === 'diagnostics' || tab === 'fashion' ? '恢复默认' : '全部恢复默认', () => {
      if (tab === 'diagnostics') rules.diagnostics = { ...defaults.diagnostics };
      else if (tab === 'fashion') rules.fashion = defaults.fashion;
      else rules = { ...ruleDraft(view.defaults), reason: rules.reason };
      mark(); render();
    }, 'link', 'back')), tab === 'shops' ? rows : tab === 'driver' ? driver : tab === 'fashion' ? fashion() : diagnostics),
    box('panel controls', h('h2', {}, '发布预览'), status, warning, preview, note(continuity), note('规则长期有效，时钟到期不还原。'),
      reasonField(rules, true), !o().canWriteGlobal && note('仅管理员可发布'), publish));
  }
  render();
  if (shop) requestAnimationFrame(() => root.querySelector('.selected')?.scrollIntoView({ block: 'nearest' }));
  return { root, dirty, tick: () => refreshView() };
}
