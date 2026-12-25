import { h } from '../ui/dom';
import type { ApiClient } from '../auth/api';
import type { GmAuditClock, GmAuditEntry, GmAuditSettings, GmOverview, GmScope } from '../../../shared/gm/adminProtocol';
import type { GameSettings } from '../../../shared/gm/gameSettings';
import { formatMinuteOfDay as hm, SHOP_IDS } from '../../../shared/clock/worldSchedule';
import { box, button, dateTime, diagnosticOptions, hours, input, modes, note, shops, toggleText } from './ui';

function clockState(s: GmAuditClock) {
  return box('snapshot', h('b', {}, 'v' + s.revision + ' · ' + modes[s.mode]), dateTime(s.worldTimeMs),
    note(s.expiresRealMs ? dateTime(s.expiresRealMs) + ' 到期' : '无到期时间'));
}
function ruleState(s: GmAuditSettings) {
  return box('snapshot', h('b', {}, 'v' + s.revision), SHOP_IDS.map(id => note(shops[id] + '　' + hours(s.values, id))), note('司机截止　' + hm(s.values.driver.cutoff)),
    diagnosticOptions.map(({ key, label }) => note(label + '　' + toggleText(s.values.diagnostics[key]))),
    note('低帧阈值　' + s.values.diagnostics.lowFpsThreshold + ' FPS'));
}

export function audit(api: ApiClient, overview: GmOverview, restore: (v: GameSettings) => void, expired: (e: unknown) => boolean) {
  const admin = overview.role === 'admin';
  const list = box('history'), footer = box('footer');
  const actor = input('操作者 ID', '', { placeholder: '操作者 ID' });
  let scope: GmScope | undefined, kind: GmAuditEntry['kind'] | undefined, generation = 0;
  let filter: Parameters<ApiClient['gmAudit']>[0];
  function entry(item: GmAuditEntry) {
    const copy = button('复制请求 ID', async () => {
      try { await navigator.clipboard.writeText(item.requestId); copy.textContent = '已复制'; }
      catch { copy.textContent = '请手动复制'; }
    }, 'link', 'copy');
    const global = item.scopeKey === 'global' || item.kind === 'settings';
    return h('details', {}, h('summary', {}, h('span', { class: 'id' }, '#' + item.id), dateTime(item.committedRealMs),
      box('tag' + (global ? ' amber' : ''), global ? '全服' : '本人'),
      h('b', {}, item.kind === 'settings' ? '游戏规则' : modes[item.after.mode]),
      h('span', { class: 'reason' }, item.reason || '未填原因'), 'v' + item.after.revision),
    box('detail', note('操作者 ' + item.actorId), note('原因 · ' + (item.reason || '未填写')),
      box('snapshots', item.kind === 'clock' ? clockState(item.before) : ruleState(item.before), '→',
        item.kind === 'clock' ? clockState(item.after) : ruleState(item.after)),
      item.kind === 'clock' && item.naturallyExpired && box('tag', '已自然到期'),
      box('flow', note('请求 ID · ' + item.requestId), copy),
      admin && item.kind === 'settings' && button('以此版本为草稿', () => restore(item.after.values), '', 'back')));
  }

  async function load(beforeId?: number) {
    const run = ++generation;
    if (!beforeId) {
      list.replaceChildren();
      filter = { scope, kind, actorId: actor.value.trim() || undefined };
    }
    footer.replaceChildren(note('正在读取操作记录…'));
    try {
      const page = await api.gmAudit({ ...filter, beforeId });
      if (run !== generation) return;
      list.append(...page.items.map(entry));
      footer.replaceChildren(page.nextBeforeId ? button('加载更多', () => void load(page.nextBeforeId!)) :
        note(list.childElementCount ? '已显示全部记录' : '暂无操作记录'));
    } catch (e) {
      if (run !== generation || expired(e)) return;
      footer.replaceChildren(note('操作记录读取失败'), button('重试', () => void load(beforeId), '', 'back'));
    }
  }
  function group<T extends string>(options: [string, T | undefined][], update: (v: T | undefined) => void) {
    const buttons = options.map(([label, v]) => button(label, () => {
      update(v);
      buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][1] === v)));
      void load();
    }));
    buttons[0].setAttribute('aria-pressed', 'true');
    return box('segment', buttons);
  }
  actor.onkeydown = e => { if (e.key === 'Enter') void load(); };
  const filters = box('filters', group<GmAuditEntry['kind']>([['全部类型', undefined], ['世界时钟', 'clock'], ['游戏规则', 'settings']], v => { kind = v; }),
    admin ? group<GmScope>([['全部范围', undefined], ['本人', 'self'], ['全服', 'global']], v => { scope = v; }) : note('仅显示本人记录'),
    admin && actor, button('查询', () => void load(), 'primary'));
  void load();
  return box('panel audit', box('flow', h('h2', {}, '变更记录'), note('按真实操作时间倒序 · 上海时间')), filters, list, footer);
}
