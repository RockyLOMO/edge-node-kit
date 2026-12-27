/**
 * 家长中心：通过 PIN 或乘法题进入（只防孩子误触，不是安全认证）。
 * 账号与登录设备、角色管理、练习报告、课程与声音设置、错误日志。
 */
import type { Game } from '../../game';
import type { SkillStat } from '../../core/types';
import { DIFFICULTY_DIMENSIONS, DIMENSION_META, normalizeMastery, type AdaptiveLevel } from '../../core/education/difficulty';
import { mathLabel } from '../../core/education/mathgen';
import { SYSTEM_VOICE } from '../../core/content';
import { NICKNAME_MAX } from '../../core/save/default';
import { formatTime, h, mount } from '../../ui/dom';
import type { Scene } from '../../ui/shell';
import { requireParent } from '../../ui/shell';
import { candyBtn, closeModal, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { bustNode, sceneName, tabBar } from '../../ui/kit';
import { openCharacterWithTakeover } from '../../auth/characterTakeover';
import { openDeviceListModal } from '../../auth/deviceListModal';
import { confirmSignOut } from '../auth/profiles';
import { performanceOverlay, type PerfOverlayMode } from '../../ui/scene/platform/performanceOverlay';
import { clearClientErrorLogs, formatClientErrorLogs, getClientErrorLogs } from '../../ui/scene/platform/clientErrors';

type Tab = 'account' | 'profiles' | 'report' | 'settings';
type SettingsSection = 'audio' | 'parent';
type ParentSubTab = 'curriculum' | 'report' | 'profiles' | 'account' | 'perf';

const OUTCOME_LABEL: Record<string, string> = { independent: '独立完成', hinted: '提示后完成', skipped: '跳过' };

const REST_OPTIONS: Array<[number, string]> = [
  [0, '不提醒'],
  [10, '10 分钟'],
  [15, '15 分钟'],
  [20, '20 分钟'],
  [30, '30 分钟'],
  [45, '45 分钟'],
  [60, '60 分钟'],
];

function skillLabel(game: Game, id: string): string {
  if (id.startsWith('en.pet.')) {
    const action = game.content.raw.scenes.petActions.find((a) => a.id === id.slice(7));
    if (action) return `${action.en}（${action.label}）`;
  }
  if (id.startsWith('en.word.')) {
    const w = game.content.word(id.slice(8));
    return w ? `${w.en}（${w.zh}）` : id;
  }
  if (id.startsWith('math.')) return mathLabel(id.slice(5));
  if (id === 'en.service') return '工作英语（Service English）';
  return id;
}

function sumOf(skills: Record<string, SkillStat>, prefix: string): SkillStat {
  const out: SkillStat = { independent: 0, hinted: 0, skipped: 0 };
  for (const [id, st] of Object.entries(skills)) {
    if (!id.startsWith(prefix)) continue;
    out.independent += st.independent;
    out.hinted += st.hinted;
    out.skipped += st.skipped;
  }
  return out;
}

function cardHeader(title: string, badge?: HTMLElement | null): HTMLElement {
  return h(
    'div',
    { class: 'parent-card-head' },
    h('h3', { class: 'section-title' }, title),
    badge ?? null,
  );
}

export function parentScene(game: Game): Scene {
  const view = createSettingsPanelController(game, { modalMode: false });
  let root: HTMLElement | null = null;
  return {
    mount(target) {
      root = target;
      mount(target, h('div', { class: 'parent' }, h('p', { class: 'muted center' }, '请家长验证后继续……')));
      void view.unlockAndMount(target, () => game.go(game.s.profile.lastScene));
    },
    unmount() {
      view.dispose();
      root = null;
      void root;
      closeModal();
    },
  };
}

let activeSettingsModal: ModalHandle | null = null;

function dispatchSettingsOverlay(open: boolean): void {
  window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open, source: 'settings' } }));
}

/**
 * 游戏内大设置弹框（右上角固定关闭、内部纵向滚动、无外层顶部家长导航栏）。
 * - 「声音与界面」默认直接打开（声音总开关置于最顶部，免验证即点即用）；
 * - 「家长中心」页签内一次性通过 PIN / 乘法题验证后解锁课程、报告、角色、账号与性能/日志。
 */
export function openSettingsModal(game: Game): ModalHandle | null {
  if (!game.hasProfile) return null;
  if (activeSettingsModal) {
    activeSettingsModal.close();
    activeSettingsModal = null;
  }
  const host = h('div', { class: 'settings-modal-root', 'data-settings-modal': 'true' });
  const controller = createSettingsPanelController(game, { modalMode: true });
  controller.mountModal(host);
  dispatchSettingsOverlay(true);
  const handle = openModal({
    title: '⚙️ 设置 · Settings',
    className: 'modal-settings',
    closable: true,
    content: host,
    onClose: () => {
      controller.dispose();
      dispatchSettingsOverlay(false);
      if (activeSettingsModal === handle) activeSettingsModal = null;
    },
  });
  activeSettingsModal = handle;
  return handle;
}

function createSettingsPanelController(game: Game, opts: { readonly modalMode: boolean }) {
  const c = () => game.content;
  let root: HTMLElement | null = null;
  let section: SettingsSection = opts.modalMode ? 'audio' : 'parent';
  let parentSubTab: ParentSubTab = 'curriculum';
  let tab: Tab = 'settings';
  let passed = false;
  let disposed = false;
  const off = game.subscribe(() => draw());
  const set = (patch: Record<string, unknown>): void => void game.do({ type: 'setSettings', patch });

  const toggle = (label: string, value: boolean, onChange: (next: boolean) => void): HTMLElement =>
    h(
      'label',
      { class: 'setting-row parent-toggle-row' },
      h('span', { class: 'parent-toggle-text' }, label),
      h('input', { type: 'checkbox', checked: value, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) }),
    );

  const rangeRow = (
    label: string,
    value: number,
    onLive: (v: number) => void,
    onCommit: (v: number) => void,
  ): HTMLElement => {
    const pct = h('span', { class: 'parent-range-val' }, `${Math.round(value * 100)}%`);
    const slider = h('input', {
      type: 'range',
      class: 'parent-range',
      min: '0',
      max: '100',
      value: String(Math.round(value * 100)),
      'aria-label': label,
      oninput: (e: Event) => {
        const next = Number((e.target as HTMLInputElement).value) / 100;
        pct.textContent = `${Math.round(next * 100)}%`;
        onLive(next);
      },
      onchange: (e: Event) => {
        const next = Number((e.target as HTMLInputElement).value) / 100;
        pct.textContent = `${Math.round(next * 100)}%`;
        onCommit(next);
      },
    }) as HTMLInputElement;
    return h('div', { class: 'parent-range-row' }, h('span', { class: 'parent-range-label' }, label), slider, pct);
  };

  const choiceRow = (label: string, options: Array<{ value: string; text: string }>, current: string, onPick: (v: string) => void): HTMLElement =>
    h(
      'div',
      { class: 'setting-row column' },
      h('span', { class: 'setting-label' }, label),
      h(
        'div',
        { class: 'row wrap' },
        ...options.map((o) =>
          h(
            'button',
            {
              type: 'button',
              class: `mini-chip${o.value === current ? ' active' : ''}`,
              'aria-pressed': o.value === current ? 'true' : 'false',
              onclick: () => onPick(o.value),
            },
            o.text,
          ),
        ),
      ),
    );

  // ───────────────────── 账号 ─────────────────────
  const accountTab = (): HTMLElement =>
    h(
      'div',
      { class: 'parent-tab parent-single-col', 'data-account-tab': game.account.status },
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader(
          '👤 当前账号',
          h(
            'span',
            { class: `chip${game.account.remember ? ' chip-active' : ' chip-idle'}` },
            game.account.remember ? '记住登录 30 天' : '普通会话',
          ),
        ),
        h('div', { class: 'parent-account-name' }, game.account.user?.username ?? '（未登录）'),
        h('p', { class: 'muted small' }, '同一账号可以在不同设备游玩不同角色，同一角色只在一个页面记录进度。'),
        h(
          'div',
          { class: 'row wrap' },
          candyBtn('📱 查看设备列表', 'purple', () => openDeviceListModal(game, () => confirmSignOut(game))),
          candyBtn('退出登录', 'cream', () => confirmSignOut(game)),
        ),
      ),
    );

  // ───────────────────── 角色 ─────────────────────
  const profilesTab = async (): Promise<HTMLElement> => {
    if (!game.hasProfile) return h('p', { class: 'muted center' }, '角色已被切走……');
    const list = await game.listProfiles().catch(() => null);
    if (!list) return h('p', { class: 'muted center' }, 'Connect to manage characters / 联网后管理角色');
    if (!game.hasProfile) return h('p', { class: 'muted center' }, '角色已被切走……');
    const current = game.s.profile.characterId;
    const nameInput = h('input', {
      class: 'text-input',
      type: 'text',
      maxlength: NICKNAME_MAX,
      value: game.s.profile.nickname,
      'aria-label': '角色昵称',
    }) as HTMLInputElement;
    return h(
      'div',
      { class: 'parent-tab' },
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader(`当前角色：${game.s.profile.nickname}`),
        h('div', { class: 'row wrap' }, nameInput, candyBtn('保存昵称', 'purple', () => void game.do({ type: 'setNickname', nickname: nameInput.value }))),
        h('p', { class: 'muted small' }, `创建于 ${formatTime(game.s.profile.createdAt)} · 上次去了${sceneName(game, game.s.profile.lastScene)}`),
      ),
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader(
          `全部角色（${list.length} / ${c().raw.economy.maxProfiles}）`,
          candyBtn('✨ 新建角色', 'purple', () => game.go('create'), { class: 'btn-sm' }),
        ),
        h('p', { class: 'muted small' }, '每个角色的进度互相隔离。删除角色需要输入昵称确认，删除后无法恢复。'),
        h(
          'div',
          { class: 'parent-profile-list' },
          ...list.map((p) =>
            h(
              'div',
              { class: `profile-row${p.characterId === current ? ' is-current' : ''}` },
              bustNode(game, { appearance: p.appearance, outfit: p.outfit }, 56),
              h(
                'div',
                { class: 'profile-row-info' },
                h('b', null, p.nickname),
                h('div', { class: 'muted small' }, `${p.coins} 星光币 · 上次去了${sceneName(game, p.lastScene)}`),
              ),
              p.characterId === current
                ? h('span', { class: 'chip chip-active' }, '正在游玩')
                : candyBtn('切换到这个角色', 'cream', () => void openCharacterWithTakeover(game, p.characterId, () => game.go(game.s.profile.lastScene)), { class: 'btn-sm' }),
              candyBtn('删除', 'pink', () => confirmDelete(p.characterId, p.nickname, p.version), { class: 'btn-danger btn-sm' }),
            ),
          ),
        ),
      ),
    );
  };

  const confirmDelete = (characterId: string, nickname: string, version: number): void => {
    const input = h('input', { class: 'text-input', type: 'text', 'aria-label': '输入昵称以确认删除' }) as HTMLInputElement;
    openModal({
      title: `删除角色「${nickname}」？`,
      content: h(
        'div',
        null,
        h('p', null, '这个角色的金币、家具、贴纸、照片和练习记录都会被删除，且无法恢复。'),
        h('label', { class: 'field-label' }, '请输入这个角色的昵称以确认：'),
        input,
      ),
      actions: [
        {
          label: '确认删除',
          variant: 'pink',
          keepOpen: true,
          onClick: () => {
            if (input.value.trim() !== nickname) {
              toast('昵称不一致，没有删除', 'gentle');
              return;
            }
            void (async () => {
              const play = game.play;
              if (!play || !play.online) {
                toast('请联网后再删除角色。', 'info');
                return;
              }
              try {
                const result = await play.pump.exclusive(() =>
                  game.account.api.deleteCharacter(characterId, {
                    requestId: crypto.randomUUID(),
                    expectedVersion: characterId === play.id ? play.version : version,
                  }),
                );
                if (game.play !== play || !result.deleted) return;
              } catch {
                toast('没有确认删除，请联网后核对角色列表。', 'info');
                return;
              }
              closeModal();
              if (characterId === game.s.profile.characterId) {
                game.discardProfile();
                game.go('/');
              } else {
                game.notify();
                draw();
              }
              toast('角色已删除', 'info');
            })();
          },
        },
        { label: '不删了', variant: 'cream' },
      ],
    });
  };

  // ───────────────────── 练习报告 ─────────────────────
  const reportTab = (): HTMLElement => {
    const s = game.s;
    const en = sumOf(s.learning.skills, 'en.');
    const math = sumOf(s.learning.skills, 'math.');
    const rows = Object.entries(s.learning.skills)
      .sort((a, b) => b[1].independent + b[1].hinted + b[1].skipped - (a[1].independent + a[1].hinted + a[1].skipped))
      .slice(0, 16);
    const recent = [...s.learning.recent].reverse().slice(0, 10);
    const m = s.progress.metrics;
    return h(
      'div',
      { class: 'parent-tab' },
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('📊 练习情况'),
        h('p', { class: 'muted small' }, '报告只描述练习情况，不是能力评价。看了提示才完成的不计为独立完成。'),
        h(
          'div',
          { class: 'stat-tiles' },
          h('div', { class: 'stat-tile' }, h('b', null, String(m.wishes ?? 0)), '完成的心愿'),
          h('div', { class: 'stat-tile' }, h('b', null, String(m.cooks ?? 0)), '做过的甜品'),
          h('div', { class: 'stat-tile' }, h('b', null, String(s.inventory.recipes.length)), '学会的食谱'),
          h('div', { class: 'stat-tile' }, h('b', null, String(s.progress.stickers.length)), '收集的贴纸'),
        ),
        h(
          'table',
          { class: 'report-table' },
          h('thead', null, h('tr', null, h('th', null, '科目'), h('th', null, '独立完成'), h('th', null, '提示后完成'), h('th', null, '跳过'))),
          h(
            'tbody',
            null,
            h('tr', null, h('td', null, '英语'), h('td', null, String(en.independent)), h('td', null, String(en.hinted)), h('td', null, String(en.skipped))),
            h('tr', null, h('td', null, '数学'), h('td', null, String(math.independent)), h('td', null, String(math.hinted)), h('td', null, String(math.skipped))),
          ),
        ),
      ),
      rows.length
        ? h(
            'section',
            { class: 'glass-card parent-card' },
            cardHeader('练习最多的内容'),
            h(
              'table',
              { class: 'report-table' },
              h('thead', null, h('tr', null, h('th', null, '内容'), h('th', null, '独立'), h('th', null, '提示后'), h('th', null, '跳过'))),
              h(
                'tbody',
                null,
                ...rows.map(([id, st]) =>
                  h('tr', null, h('td', null, skillLabel(game, id)), h('td', null, String(st.independent)), h('td', null, String(st.hinted)), h('td', null, String(st.skipped))),
                ),
              ),
            ),
          )
        : h('section', { class: 'glass-card parent-card' }, h('p', { class: 'muted' }, '还没有练习记录。接客人心愿或做订单时会出现英语和数学的练习。')),
      recent.length
        ? h(
            'section',
            { class: 'glass-card parent-card' },
            cardHeader('最近'),
            h('ul', { class: 'recent-list' }, ...recent.map((r) => h('li', null, formatTime(r.at), ' · ', OUTCOME_LABEL[r.outcome] ?? r.outcome, r.label ? ` · ${r.label}` : ''))),
          )
        : null,
    );
  };

  // ───────────────────── 错误日志卡片 ─────────────────────
  const errorLogCard = (): HTMLElement => {
    const countBadge = h('span', { class: 'chip chip-idle' }, `${getClientErrorLogs().length} 条记录`);
    const textarea = h('textarea', {
      class: 'error-log-textarea',
      readonly: true,
      rows: 7,
      spellcheck: 'false',
      'data-error-log': 'true',
      'aria-label': '错误日志',
      placeholder: '暂无错误记录',
    }) as HTMLTextAreaElement;

    const refresh = (): void => {
      const text = formatClientErrorLogs();
      textarea.value = text;
      countBadge.textContent = `${getClientErrorLogs().length} 条记录`;
    };
    refresh();

    const copy = (): void => {
      if (!textarea.value) {
        toast('暂无错误记录', 'info', 1600);
        return;
      }
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(textarea.value)
          .then(() => toast('已复制错误日志', 'info', 1600))
          .catch(() => {
            textarea.focus();
            textarea.select();
            toast('已选中日志，请手动复制', 'info', 1800);
          });
      } else {
        textarea.focus();
        textarea.select();
        toast('已选中日志，请手动复制', 'info', 1800);
      }
    };

    return h(
      'section',
      { class: 'glass-card parent-card parent-card-wide' },
      cardHeader(
        '📋 错误日志',
        h(
          'div',
          { class: 'row wrap parent-card-actions' },
          countBadge,
          candyBtn('复制', 'purple', copy, { class: 'btn-sm' }),
          candyBtn('刷新', 'cream', refresh, { class: 'btn-sm' }),
          candyBtn('清空', 'cream', () => {
            clearClientErrorLogs();
            refresh();
            toast('已清空错误日志', 'info', 1400);
          }, { class: 'btn-sm' }),
        ),
      ),
      h('p', { class: 'muted small' }, '仅记录当前会话的异常与请求 traceId（不含密码或个人数据），可复制给开发者排查。'),
      textarea,
    );
  };

  // ───────────────────── 设置 ─────────────────────
  const settingsTab = (): HTMLElement => {
    const s = game.s;
    const voices = game.content.voices();
    const mainVoice = voices.find((v) => v.role === 'main') ?? voices[0];
    const chosen = voices.find((v) => v.id === s.settings.voiceEn);
    const switchVoice = (id: string) =>
      void game.hooks.prepareVoice?.(id).then((ok) => {
        if (ok !== false) set({ voiceEn: id });
        else toast('新声音没有下载成功，先保留原来的声音。', 'info');
      });

    const voiceRows: HTMLElement[] = voices.length
      ? [
          choiceRow(
            '英语朗读声音',
            [...voices.map((v) => ({ value: v.id, text: v.label })), { value: SYSTEM_VOICE, text: '设备自带' }],
            s.settings.voiceEn,
            (v) => {
              if (v === s.settings.voiceEn) return;
              switchVoice(v);
            },
          ),
          h(
            'div',
            { class: 'row wrap' },
            candyBtn('🔊 试听', 'cream', () => game.previewVoice(s.settings.voiceEn), { class: 'btn-sm', 'aria-label': '试听选中的英语单词声音' }),
            mainVoice ? h('span', { class: 'muted small' }, `默认离线语音包：${mainVoice.label}`) : null,
          ),
          chosen && mainVoice && chosen.id !== mainVoice.id
            ? h(
                'div',
                { class: 'row wrap parent-upgrade-hint' },
                h(
                  'span',
                  { class: 'muted small' },
                  chosen.role === 'legacy'
                    ? '这套是旧声音，不再补新句子，新句子会改用设备自带语音。'
                    : `默认的朗读声音现在是「${mainVoice.label}」。`,
                ),
                candyBtn('换成新声音', 'pink', () => switchVoice(mainVoice.id), { class: 'btn-sm', 'aria-label': '把朗读声音换成新的默认声音' }),
              )
            : null,
          toggle('缺句时用设备自带语音补读', s.settings.voiceFallback, (voiceFallback) => set({ voiceFallback })),
        ].filter((row): row is HTMLElement => row !== null)
      : [h('p', { class: 'muted small' }, '朗读使用设备自带语音，离线时不保证可用。')];

    const mastery = normalizeMastery(s.progress.mastery);

    return h(
      'div',
      { class: 'parent-tab parent-grid' },
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('📚 课程与动态难度'),
        choiceRow(
          '学习范围',
          [
            { value: 'g1', text: '一年级' },
            { value: 'g2', text: '二年级' },
            { value: 'both', text: '两个都练' },
          ],
          s.settings.curriculum,
          (v) => set({ curriculum: v }),
        ),
        choiceRow(
          '心愿板偏好',
          [
            { value: 'even', text: '英语数学均衡' },
            { value: 'math', text: '偏数学' },
            { value: 'english', text: '偏英语' },
          ],
          s.settings.subjectRatio,
          (v) => set({ subjectRatio: v }),
        ),
        h('p', { class: 'muted small' }, '连续 5 关独立且快速过关自动升级，遇挫自动回落。'),
        h(
          'div',
          { class: 'parent-mastery-box', 'data-mastery-panel': 'true' },
          h(
            'div',
            { class: 'row between wrap' },
            h('span', { class: 'setting-label' }, '各维度上限与重置'),
            candyBtn('↺ 全部重置为 Lv.1', 'cream', () => void game.do({ type: 'setMasteryControl', op: 'reset' }), { class: 'btn-sm' }),
          ),
          ...DIFFICULTY_DIMENSIONS.map((dim) => {
            const st = mastery[dim];
            const meta = DIMENSION_META[dim];
            return h(
              'div',
              { class: 'setting-row column mastery-dim-row', dataset: { dim } },
              h(
                'div',
                { class: 'row between wrap' },
                h(
                  'span',
                  null,
                  h('b', null, `${meta.zh}（${meta.en}）`),
                  ' ',
                  h('span', { class: 'chip', 'data-mastery-level': String(st.level) }, `Lv.${st.level}`),
                  ' ',
                  h('span', { class: 'muted small' }, `连胜 ${st.streak}/5 · 累计 ${st.clears} 关`),
                ),
                candyBtn('重置', 'cream', () => void game.do({ type: 'setMasteryControl', op: 'reset', dimension: dim }), { class: 'btn-sm' }),
              ),
              h(
                'div',
                { class: 'row wrap' },
                ...([1, 2, 3] as AdaptiveLevel[]).map((cap) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      class: `mini-chip${st.maxLevel === cap ? ' active' : ''}`,
                      'aria-pressed': st.maxLevel === cap ? 'true' : 'false',
                      onclick: () => void game.do({ type: 'setMasteryControl', op: 'maxLevel', dimension: dim, maxLevel: cap }),
                    },
                    `最高 Lv.${cap}`,
                  ),
                ),
              ),
            );
          }),
        ),
      ),
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('🔊 声音与语言'),
        toggle('音效', s.settings.sound, (v) => set({ sound: v })),
        rangeRow('音效音量', s.settings.sfxVolume ?? 0.85, (v) => game.audio.setSfxVolume(v), (v) => set({ sfxVolume: v })),
        toggle('背景音乐', s.settings.bgm, (v) => set({ bgm: v })),
        rangeRow('音乐音量', s.settings.bgmVolume ?? 0.55, (v) => game.audio.setBgmVolume(v), (v) => set({ bgmVolume: v })),
        toggle('天气环境音', game.audio.getWeatherAmbientEnabled(), (v) => game.audio.setWeatherAmbientEnabled(v)),
        toggle('朗读', s.settings.voice, (v) => set({ voice: v })),
        rangeRow('朗读音量', s.settings.voiceVolume ?? 1, () => undefined, (v) => set({ voiceVolume: v })),
        choiceRow(
          '界面语言',
          [
            { value: 'en-zh', text: 'English + 中文' },
            { value: 'en', text: 'English only' },
            { value: 'zh-en', text: '中文 + English' },
          ] as const,
          s.settings.languageMode,
          (languageMode) => set({ languageMode }),
        ),
        toggle('英语互动朗读', s.settings.actionVoice, (actionVoice) => set({ actionVoice })),
        ...voiceRows,
      ),
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('🌙 休息与界面'),
        choiceRow(
          '晚安提醒',
          REST_OPTIONS.map(([value, text]) => ({ value: String(value), text })),
          String(s.settings.restMinutes),
          (v) => set({ restMinutes: Number(v) }),
        ),
        toggle('动画与粒子特效', s.settings.motion, (v) => set({ motion: v })),
        toggle('镜头自动跟随主角', Boolean(s.settings.autoFollowCamera), (autoFollowCamera) => set({ autoFollowCamera })),
      ),
      h(
        'div',
        { class: 'parent-side-stack' },
        h(
          'section',
          { class: 'glass-card parent-card' },
          cardHeader(
            '🔒 家长 PIN',
            h('span', { class: `chip${s.settings.parentPin ? ' chip-active' : ' chip-idle'}` }, s.settings.parentPin ? '已设置' : '未设置'),
          ),
          h('p', { class: 'muted small' }, s.settings.parentPin ? 'PIN 随角色保存，用于防孩子误入家长中心。' : '未设置时使用乘法题验证。'),
          h(
            'div',
            { class: 'row wrap' },
            candyBtn(s.settings.parentPin ? '更换 PIN' : '设置 PIN', 'purple', pinModal, { class: 'btn-sm' }),
            s.settings.parentPin ? candyBtn('取消 PIN', 'cream', () => void game.do({ type: 'setSettings', patch: { parentPin: '' } }), { class: 'btn-sm' }) : null,
          ),
        ),
        h(
          'section',
          { class: 'glass-card parent-card' },
          cardHeader('🛠️ 性能监控'),
          choiceRow(
            '浮层模式',
            [
              { value: 'off', text: '关闭' },
              { value: 'compact', text: '精简' },
              { value: 'detail', text: '详细' },
            ],
            performanceOverlay.currentMode,
            (next) => {
              performanceOverlay.unlockFromParent();
              performanceOverlay.setMode(next as PerfOverlayMode);
              draw();
            },
          ),
          h(
            'div',
            { class: 'row wrap' },
            candyBtn('录制 30 秒', 'cream', () => {
              performanceOverlay.unlockFromParent();
              performanceOverlay.startRecording(30);
              toast('已开始 30 秒性能录制', 'info', 1800);
            }, { class: 'btn-sm' }),
            candyBtn('录制 60 秒', 'cream', () => {
              performanceOverlay.unlockFromParent();
              performanceOverlay.startRecording(60);
              toast('已开始 60 秒性能录制', 'info', 1800);
            }, { class: 'btn-sm' }),
          ),
        ),
      ),
      errorLogCard(),
    );
  };

  const pinModal = (): void => {
    const input = h('input', { class: 'text-input', type: 'password', inputmode: 'numeric', maxlength: 8, pattern: '[0-9]*', 'aria-label': '新的 PIN' }) as HTMLInputElement;
    openModal({
      title: game.s.settings.parentPin ? '更换家长 PIN' : '设置家长 PIN',
      content: h('div', null, h('label', { class: 'field-label' }, '输入 4–8 位数字：'), input),
      actions: [
        {
          label: '保存',
          variant: 'purple',
          keepOpen: true,
          onClick: () => {
            const pin = input.value.replace(/\D/g, '');
            if (pin.length < 4) {
              toast('PIN 至少 4 位数字', 'gentle');
              return;
            }
            void game.do({ type: 'setSettings', patch: { parentPin: pin } }).then((ok) => {
              if (ok) closeModal();
              else toast('PIN 没有保存上，请再试一次', 'info');
            });
          },
        },
        { label: '取消', variant: 'cream' },
      ],
    });
  };

  // ───────────────────── 孩子可直达的「声音与界面」 ─────────────────────
  const audioAndDisplayView = (): HTMLElement => {
    const s = game.s;
    const voices = game.content.voices();
    const mainVoice = voices.find((v) => v.role === 'main') ?? voices[0];
    const chosen = voices.find((v) => v.id === s.settings.voiceEn);
    const switchVoice = (id: string) =>
      void game.hooks.prepareVoice?.(id).then((ok) => {
        if (ok !== false) set({ voiceEn: id });
        else toast('新声音没有下载成功，先保留原来的声音。', 'info');
      });
    const voiceRows: HTMLElement[] = voices.length
      ? [
          choiceRow(
            '英语朗读声音',
            [...voices.map((v) => ({ value: v.id, text: v.label })), { value: SYSTEM_VOICE, text: '设备自带' }],
            s.settings.voiceEn,
            (v) => {
              if (v === s.settings.voiceEn) return;
              switchVoice(v);
            },
          ),
          h(
            'div',
            { class: 'row wrap' },
            candyBtn('🔊 试听', 'cream', () => game.previewVoice(s.settings.voiceEn), { class: 'btn-sm', 'aria-label': '试听选中的英语单词声音' }),
            mainVoice ? h('span', { class: 'muted small' }, `默认离线语音包：${mainVoice.label}`) : null,
          ),
          chosen && mainVoice && chosen.id !== mainVoice.id
            ? h(
                'div',
                { class: 'row wrap parent-upgrade-hint' },
                h(
                  'span',
                  { class: 'muted small' },
                  chosen.role === 'legacy'
                    ? '这套是旧声音，不再补新句子，新句子会改用设备自带语音。'
                    : `默认的朗读声音现在是「${mainVoice.label}」。`,
                ),
                candyBtn('换成新声音', 'pink', () => switchVoice(mainVoice.id), { class: 'btn-sm', 'aria-label': '把朗读声音换成新的默认声音' }),
              )
            : null,
          toggle('缺句时用设备自带语音补读', s.settings.voiceFallback, (voiceFallback) => set({ voiceFallback })),
        ].filter((row): row is HTMLElement => row !== null)
      : [h('p', { class: 'muted small' }, '朗读使用设备自带语音，离线时不保证可用。')];

    return h(
      'div',
      { class: 'settings-section-grid', 'data-settings-audio-pane': 'true' },
      h(
        'section',
        { class: 'glass-card parent-card settings-sound-hero' },
        h(
          'div',
          { class: 'settings-hero-row' },
          h(
            'div',
            { class: 'settings-hero-copy' },
            h('strong', null, s.settings.sound ? '🔊 声音已开启' : '🔇 声音已静音'),
            h('span', { class: 'muted small' }, 'Sound effects, music & English voice'),
          ),
          h(
            'button',
            {
              type: 'button',
              class: `candy-btn ${s.settings.sound ? 'btn-mint' : 'btn-cream'} settings-sound-btn`,
              'data-setting': 'sound',
              'aria-pressed': s.settings.sound ? 'true' : 'false',
              'aria-label': s.settings.sound ? '声音：开（点一下关掉）' : '声音：关（点一下打开）',
              onclick: () => {
                game.audio.click();
                set({ sound: !s.settings.sound });
              },
            },
            s.settings.sound ? '🔊 声音：开' : '🔇 声音：关',
          ),
        ),
      ),
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('🔊 音量与语音'),
        toggle('音效', s.settings.sound, (v) => set({ sound: v })),
        rangeRow('音效音量', s.settings.sfxVolume ?? 0.85, (v) => game.audio.setSfxVolume(v), (v) => set({ sfxVolume: v })),
        toggle('背景音乐', s.settings.bgm, (v) => set({ bgm: v })),
        rangeRow('音乐音量', s.settings.bgmVolume ?? 0.55, (v) => game.audio.setBgmVolume(v), (v) => set({ bgmVolume: v })),
        toggle('天气环境音', game.audio.getWeatherAmbientEnabled(), (v) => game.audio.setWeatherAmbientEnabled(v)),
        toggle('朗读', s.settings.voice, (v) => set({ voice: v })),
        rangeRow('朗读音量', s.settings.voiceVolume ?? 1, () => undefined, (v) => set({ voiceVolume: v })),
        toggle('英语互动朗读', s.settings.actionVoice, (actionVoice) => set({ actionVoice })),
        ...voiceRows,
      ),
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('🎨 语言与画面'),
        choiceRow(
          '界面语言',
          [
            { value: 'en-zh', text: 'English + 中文' },
            { value: 'en', text: 'English only' },
            { value: 'zh-en', text: '中文 + English' },
          ] as const,
          s.settings.languageMode,
          (languageMode) => set({ languageMode }),
        ),
        toggle('动画与粒子特效', s.settings.motion, (v) => set({ motion: v })),
        toggle('镜头自动跟随主角', Boolean(s.settings.autoFollowCamera), (autoFollowCamera) => set({ autoFollowCamera })),
      ),
    );
  };

  // ───────────────────── 家长专区子视图 ─────────────────────
  const parentCurriculumView = (): HTMLElement => {
    const s = game.s;
    const mastery = normalizeMastery(s.progress.mastery);
    return h(
      'div',
      { class: 'parent-tab parent-grid' },
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('📚 课程与动态难度'),
        choiceRow(
          '学习范围',
          [
            { value: 'g1', text: '一年级' },
            { value: 'g2', text: '二年级' },
            { value: 'both', text: '两个都练' },
          ],
          s.settings.curriculum,
          (v) => set({ curriculum: v }),
        ),
        choiceRow(
          '心愿板偏好',
          [
            { value: 'even', text: '英语数学均衡' },
            { value: 'math', text: '偏数学' },
            { value: 'english', text: '偏英语' },
          ],
          s.settings.subjectRatio,
          (v) => set({ subjectRatio: v }),
        ),
        h('p', { class: 'muted small' }, '连续 5 关独立且快速过关自动升级，遇挫自动回落。'),
        h(
          'div',
          { class: 'parent-mastery-box', 'data-mastery-panel': 'true' },
          h(
            'div',
            { class: 'row between wrap' },
            h('span', { class: 'setting-label' }, '各维度上限与重置'),
            candyBtn('↺ 全部重置为 Lv.1', 'cream', () => void game.do({ type: 'setMasteryControl', op: 'reset' }), { class: 'btn-sm' }),
          ),
          ...DIFFICULTY_DIMENSIONS.map((dim) => {
            const st = mastery[dim];
            const meta = DIMENSION_META[dim];
            return h(
              'div',
              { class: 'setting-row column mastery-dim-row', dataset: { dim } },
              h(
                'div',
                { class: 'row between wrap' },
                h(
                  'span',
                  null,
                  h('b', null, `${meta.zh}（${meta.en}）`),
                  ' ',
                  h('span', { class: 'chip', 'data-mastery-level': String(st.level) }, `Lv.${st.level}`),
                  ' ',
                  h('span', { class: 'muted small' }, `连胜 ${st.streak}/5 · 累计 ${st.clears} 关`),
                ),
                candyBtn('重置', 'cream', () => void game.do({ type: 'setMasteryControl', op: 'reset', dimension: dim }), { class: 'btn-sm' }),
              ),
              h(
                'div',
                { class: 'row wrap' },
                ...([1, 2, 3] as AdaptiveLevel[]).map((cap) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      class: `mini-chip${st.maxLevel === cap ? ' active' : ''}`,
                      'aria-pressed': st.maxLevel === cap ? 'true' : 'false',
                      onclick: () => void game.do({ type: 'setMasteryControl', op: 'maxLevel', dimension: dim, maxLevel: cap }),
                    },
                    `最高 Lv.${cap}`,
                  ),
                ),
              ),
            );
          }),
        ),
      ),
      h(
        'div',
        { class: 'parent-side-stack' },
        h(
          'section',
          { class: 'glass-card parent-card' },
          cardHeader('🌙 休息提醒'),
          choiceRow(
            '晚安提醒',
            REST_OPTIONS.map(([value, text]) => ({ value: String(value), text })),
            String(s.settings.restMinutes),
            (v) => set({ restMinutes: Number(v) }),
          ),
        ),
        h(
          'section',
          { class: 'glass-card parent-card' },
          cardHeader(
            '🔒 家长 PIN',
            h('span', { class: `chip${s.settings.parentPin ? ' chip-active' : ' chip-idle'}` }, s.settings.parentPin ? '已设置' : '未设置'),
          ),
          h('p', { class: 'muted small' }, s.settings.parentPin ? 'PIN 随角色保存，用于防孩子误入家长中心。' : '未设置时使用乘法题验证。'),
          h(
            'div',
            { class: 'row wrap' },
            candyBtn(s.settings.parentPin ? '更换 PIN' : '设置 PIN', 'purple', pinModal, { class: 'btn-sm' }),
            s.settings.parentPin ? candyBtn('取消 PIN', 'cream', () => void game.do({ type: 'setSettings', patch: { parentPin: '' } }), { class: 'btn-sm' }) : null,
          ),
        ),
      ),
    );
  };

  const parentPerfView = (): HTMLElement =>
    h(
      'div',
      { class: 'parent-tab parent-grid' },
      h(
        'section',
        { class: 'glass-card parent-card' },
        cardHeader('🛠️ 性能监控'),
        choiceRow(
          '浮层模式',
          [
            { value: 'off', text: '关闭' },
            { value: 'compact', text: '精简' },
            { value: 'detail', text: '详细' },
          ],
          performanceOverlay.currentMode,
          (next) => {
            performanceOverlay.unlockFromParent();
            performanceOverlay.setMode(next as PerfOverlayMode);
            draw();
          },
        ),
        h(
          'div',
          { class: 'row wrap' },
          candyBtn('录制 30 秒', 'cream', () => {
            performanceOverlay.unlockFromParent();
            performanceOverlay.startRecording(30);
            toast('已开始 30 秒性能录制', 'info', 1800);
          }, { class: 'btn-sm' }),
          candyBtn('录制 60 秒', 'cream', () => {
            performanceOverlay.unlockFromParent();
            performanceOverlay.startRecording(60);
            toast('已开始 60 秒性能录制', 'info', 1800);
          }, { class: 'btn-sm' }),
        ),
      ),
      errorLogCard(),
    );

  const requestParentUnlock = (): void => {
    void requireParent(game).then((ok) => {
      if (disposed || !ok) return;
      passed = true;
      section = 'parent';
      draw();
    });
  };

  const drawModal = (): void => {
    if (!root || !game.hasProfile) return;
    const switchStrip = h(
      'div',
      { class: 'settings-primary-tabs', role: 'tablist' },
      h(
        'button',
        {
          type: 'button',
          role: 'tab',
          class: `settings-mode-tab${section === 'audio' ? ' is-active' : ''}`,
          'aria-selected': section === 'audio' ? 'true' : 'false',
          'data-settings-tab': 'audio',
          onclick: () => {
            section = 'audio';
            draw();
          },
        },
        '🔊 声音与界面',
      ),
      h(
        'button',
        {
          type: 'button',
          role: 'tab',
          class: `settings-mode-tab${section === 'parent' ? ' is-active' : ''}`,
          'aria-selected': section === 'parent' ? 'true' : 'false',
          'data-settings-tab': 'parent',
          onclick: () => {
            if (!passed) requestParentUnlock();
            else {
              section = 'parent';
              draw();
            }
          },
        },
        passed ? '🔒 家长中心' : '🔒 家长中心（需验证）',
      ),
    );
    const scroll = h('div', { class: 'settings-modal-scroll' });
    if (section === 'audio') {
      mount(scroll, audioAndDisplayView());
    } else if (passed) {
      const subTabs = tabBar<ParentSubTab>(
        [
          { id: 'curriculum', label: '📚 课程与安全' },
          { id: 'report', label: '📊 练习报告' },
          { id: 'profiles', label: '👥 角色' },
          { id: 'account', label: '☁️ 账号' },
          { id: 'perf', label: '🛠️ 性能与日志' },
        ],
        parentSubTab,
        (id) => {
          parentSubTab = id;
          draw();
        },
        game,
      );
      const pane = h('div', { class: 'settings-parent-pane', 'data-parent-pane': 'true' });
      if (parentSubTab === 'profiles') {
        mount(pane, h('p', { class: 'muted center' }, '加载中…'));
        void profilesTab().then((node) => {
          if (!disposed && root && document.body.contains(pane)) mount(pane, node);
        });
      } else {
        const content =
          parentSubTab === 'curriculum'
            ? parentCurriculumView()
            : parentSubTab === 'report'
              ? reportTab()
              : parentSubTab === 'account'
                ? accountTab()
                : parentPerfView();
        mount(pane, content);
      }
      mount(
        scroll,
        h(
          'div',
          { class: 'parent settings-parent-wrap' },
          h('div', { class: 'settings-parent-subbar' }, subTabs, h('span', { class: 'chip parent-badge' }, `账号 ${game.account.user?.username ?? ''}`)),
          pane,
        ),
      );
    }
    mount(root, switchStrip, scroll);
  };

  const draw = (): void => {
    if (disposed || !root || !game.hasProfile) return;
    if (opts.modalMode) {
      drawModal();
      return;
    }
    if (!passed) return;
    const body = h('div', { class: 'parent-body' });
    if (tab === 'profiles') {
      mount(body, h('p', { class: 'muted center' }, '加载中…'));
      void profilesTab().then((node) => {
        if (!disposed && root && document.body.contains(body)) mount(body, node);
      });
    } else {
      mount(body, tab === 'account' ? accountTab() : tab === 'report' ? reportTab() : settingsTab());
    }
    mount(
      root,
      h(
        'div',
        { class: 'parent' },
        h(
          'div',
          { class: 'sub-header-row parent-header' },
          tabBar<Tab>(
            [
              { id: 'account', label: '☁️ 账号' },
              { id: 'profiles', label: '👥 角色' },
              { id: 'report', label: '📊 练习报告' },
              { id: 'settings', label: '⚙️ 设置' },
            ],
            tab,
            (id) => {
              tab = id;
              draw();
            },
            game,
          ),
          h('span', { class: 'chip parent-badge' }, `🔒 家长中心 · 账号 ${game.account.user?.username ?? ''}`),
        ),
        body,
      ),
    );
  };

  return {
    mountModal(target: HTMLElement): void {
      root = target;
      draw();
    },
    async unlockAndMount(target: HTMLElement, onCancel: () => void): Promise<void> {
      root = target;
      const ok = await requireParent(game);
      if (disposed) return;
      if (!ok) {
        onCancel();
        return;
      }
      passed = true;
      draw();
    },
    dispose(): void {
      disposed = true;
      off();
      passed = false;
      root = null;
    },
  };
}
