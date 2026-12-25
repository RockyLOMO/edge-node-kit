/**
 * 家长中心：入口需要长按 3 秒，再通过 PIN 或一道乘法题（只防孩子误触，不是安全认证）。
 * 角色管理、练习报告、课程与休息设置、登录设备与删除。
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
import { candyBtn, closeModal, openModal, toast } from '../../ui/feedback';
import { bustNode, sceneName, tabBar } from '../../ui/kit';
import { openCharacterWithTakeover } from '../../auth/characterTakeover';
import { openDeviceListModal } from '../../auth/deviceListModal';
import { confirmSignOut } from '../auth/profiles';
import { performanceOverlay, type PerfOverlayMode } from '../../ui/scene/platform/performanceOverlay';

type Tab = 'account' | 'profiles' | 'report' | 'settings';

const OUTCOME_LABEL: Record<string, string> = { independent: '独立完成', hinted: '提示后完成', skipped: '跳过' };

const REST_OPTIONS: Array<[number, string]> = [
  [0, '不提醒'],
  [10, '10 分钟'],
  [15, '15 分钟（默认）'],
  [20, '20 分钟'],
  [30, '30 分钟'],
  [45, '45 分钟'],
  [60, '60 分钟'],
];

function skillLabel(game: Game, id: string): string {
  if (id.startsWith('en.pet.')) {
    const action = game.content.raw.scenes.petActions.find(a => a.id === id.slice(7));
    if (action) return `${action.en}（${action.label}）`;
  }
  if (id.startsWith('en.word.')) {
    const w = game.content.word(id.slice(8));
    return w ? `${w.en}（${w.zh}）` : id;
  }
  if (id.startsWith('math.')) return mathLabel(id.slice(5));
  // 59 号：服务工作里的英语任务（美容院接待、收银对话）记在这个技能下；不写名字会在家长中心显示成原始 id
  if (id === 'en.service') return '工作英语（Service English）';
  if (id === 'legacy.english') return '英语任务（旧版存档迁移）';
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

export function parentScene(game: Game): Scene {
  const c = () => game.content;
  let root: HTMLElement | null = null;
  let tab: Tab = 'settings';
  let passed = false;
  const off = game.subscribe(() => draw());
  const set = (patch: Record<string, unknown>): void => void game.do({ type: 'setSettings', patch });

  const toggle = (label: string, value: boolean, onChange: (next: boolean) => void): HTMLElement =>
    h(
      'label',
      { class: 'setting-row' },
      h('span', null, label),
      h('input', { type: 'checkbox', checked: value, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) }),
    );

  const choiceRow = (label: string, options: Array<{ value: string; text: string }>, current: string, onPick: (v: string) => void): HTMLElement =>
    h(
      'div',
      { class: 'setting-row column' },
      h('span', { class: 'setting-label' }, label),
      h(
        'div',
        { class: 'row wrap' },
        ...options.map((o) =>
          h('button', { type: 'button', class: `mini-chip${o.value === current ? ' active' : ''}`, 'aria-pressed': o.value === current ? 'true' : 'false', onclick: () => onPick(o.value) }, o.text),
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
    const nameInput = h('input', { class: 'text-input', type: 'text', maxlength: NICKNAME_MAX, value: game.s.profile.nickname, 'aria-label': '角色昵称' }) as HTMLInputElement;
    const body = h('div', { class: 'parent-tab' },
      h('section', { class: 'glass-card' },
        h('h3', { class: 'section-title' }, `当前角色：${game.s.profile.nickname}`),
        h('div', { class: 'row' }, nameInput, candyBtn('保存昵称', 'purple', () => void game.do({ type: 'setNickname', nickname: nameInput.value }))),
        h('p', { class: 'muted small' }, `创建于 ${formatTime(game.s.profile.createdAt)} · 上次去了${sceneName(game, game.s.profile.lastScene)}`),
      ),
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, `全部角色（${list.length} / ${c().raw.economy.maxProfiles}）`),
        h('p', { class: 'muted small' }, '每个角色的进度互相隔离。删除角色需要输入昵称确认，删除后无法恢复。'),
        ...list.map((p) =>
          h(
            'div',
            { class: 'profile-row' },
            bustNode(game, { appearance: p.appearance, outfit: p.outfit }, 60),
            h('div', { class: 'profile-row-info' }, h('b', null, p.nickname), h('div', { class: 'muted small' }, `${p.coins} 星星币 · 上次去了${sceneName(game, p.lastScene)}`)),
            p.characterId === current
              ? h('span', { class: 'chip' }, '正在游玩')
              : candyBtn('切换到这个角色', 'cream', () => void openCharacterWithTakeover(game, p.characterId, () => game.go(game.s.profile.lastScene))),
            candyBtn('删除', 'pink', () => confirmDelete(p.characterId, p.nickname, p.version), { class: 'btn-danger' }),
          ),
        ),
        candyBtn('✨ 新建角色', 'purple', () => {
          game.go('create');
        }),
      ),
    );
    return body;
  };

  const confirmDelete = (characterId: string, nickname: string, version: number): void => {
    const input = h('input', { class: 'text-input', type: 'text', 'aria-label': '输入昵称以确认删除' }) as HTMLInputElement;
    openModal({
      title: `删除角色「${nickname}」？`,
      content: h('div', null, h('p', null, '这个角色的金币、家具、贴纸、照片和练习记录都会被删除，且无法恢复。'), h('label', { class: 'field-label' }, '请输入这个角色的昵称以确认：'), input),
      actions: [
        {
          label: '确认删除',
          variant: 'pink',
          // 昵称不对时弹窗留着，让家长接着改；真的删了才关
          keepOpen: true,
          onClick: () => {
            if (input.value.trim() !== nickname) {
              toast('昵称不一致，没有删除', 'gentle');
              return;
            }
            void (async () => {
              const play = game.play;
              if (!play || !play.online) { toast('请联网后再删除角色。', 'gentle'); return; }
              try {
                const result = await play.pump.exclusive(() => game.account.api.deleteCharacter(characterId, {
                  requestId: crypto.randomUUID(), expectedVersion: characterId === play.id ? play.version : version,
                }));
                if (game.play !== play || !result.deleted) return;
              } catch {
                toast('没有确认删除，请联网后核对角色列表。', 'gentle');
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
    const legacy = sumOf(s.learning.skills, 'legacy.');
    const rows = Object.entries(s.learning.skills)
      .filter(([id]) => id !== 'legacy.english')
      .sort((a, b) => b[1].independent + b[1].hinted + b[1].skipped - (a[1].independent + a[1].hinted + a[1].skipped))
      .slice(0, 16);
    const recent = [...s.learning.recent].reverse().slice(0, 10);
    const m = s.progress.metrics;
    return h(
      'div',
      { class: 'parent-tab' },
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '📊 练习情况（独立完成 / 提示后完成 / 跳过）'),
        h('p', { class: 'muted small' }, '报告只描述练习情况，不是能力评价。看了提示才完成的不计为独立完成；自由装扮和自由厨房不计入这里。'),
        h(
          'table',
          { class: 'report-table' },
          h('thead', null, h('tr', null, h('th', null, '科目'), h('th', null, '独立完成'), h('th', null, '提示后完成'), h('th', null, '跳过'))),
          h(
            'tbody',
            null,
            h('tr', null, h('td', null, '英语'), h('td', null, String(en.independent)), h('td', null, String(en.hinted)), h('td', null, String(en.skipped))),
            h('tr', null, h('td', null, '数学'), h('td', null, String(math.independent)), h('td', null, String(math.hinted)), h('td', null, String(math.skipped))),
            legacy.independent ? h('tr', null, h('td', null, '旧版存档带来的记录'), h('td', null, String(legacy.independent)), h('td', null, '—'), h('td', null, '—')) : null,
          ),
        ),
        h('div', { class: 'stat-tiles' },
          h('div', { class: 'stat-tile' }, h('b', null, String(m.wishes ?? 0)), '完成的心愿'),
          h('div', { class: 'stat-tile' }, h('b', null, String(m.cooks ?? 0)), '做过的甜品'),
          h('div', { class: 'stat-tile' }, h('b', null, String(s.inventory.recipes.length)), '学会的食谱'),
          h('div', { class: 'stat-tile' }, h('b', null, String(s.progress.stickers.length)), '收集的贴纸'),
        ),
      ),
      rows.length
        ? h(
            'section',
            { class: 'glass-card' },
            h('h3', { class: 'section-title' }, '练习最多的内容'),
            h('p', { class: 'muted small' }, '「提示后完成」和「跳过」较多的内容，可能是孩子最近需要多陪一陪的地方。'),
            h(
              'table',
              { class: 'report-table' },
              h('thead', null, h('tr', null, h('th', null, '内容'), h('th', null, '独立'), h('th', null, '提示后'), h('th', null, '跳过'))),
              h('tbody', null, ...rows.map(([id, st]) => h('tr', null, h('td', null, skillLabel(game, id)), h('td', null, String(st.independent)), h('td', null, String(st.hinted)), h('td', null, String(st.skipped))))),
            ),
          )
        : h('section', { class: 'glass-card' }, h('p', { class: 'muted' }, '还没有练习记录。接客人心愿或做订单时会出现英语和数学的练习。')),
      recent.length
        ? h('section', { class: 'glass-card' }, h('h3', { class: 'section-title' }, '最近'), h('ul', { class: 'recent-list' }, ...recent.map((r) => h('li', null, formatTime(r.at), ' · ', OUTCOME_LABEL[r.outcome] ?? r.outcome, r.label ? ` · ${r.label}` : ''))))
        : null,
    );
  };

  // ───────────────────── 设置 ─────────────────────
  const settingsTab = (): HTMLElement => {
    const s = game.s;
    // 英语朗读的声音：音频已经入库的声音包各一项，再加一项「设备自带」。声音包里没有的句子和中文用设备自带的语音
    const voices = game.content.voices();
    const mainVoice = voices.find((v) => v.role === 'main') ?? voices[0];
    const chosen = voices.find((v) => v.id === s.settings.voiceEn);
    // 换声音：先把新声音包下载好再切换；没下载成功就保留原来的声音
    const switchVoice = (id: string) =>
      void game.hooks.prepareVoice?.(id).then((ok) => {
        if (ok !== false) set({ voiceEn: id });
        else toast('新声音没有下载成功，先保留原来的声音。', 'gentle');
      });
    const voiceRows: HTMLElement[] = voices.length
      ? [
          choiceRow(
            '英语用哪个声音读',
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
            candyBtn('🔊 试听', 'cream', () => game.previewVoice(s.settings.voiceEn), { 'aria-label': '试听选中的英语单词声音' }),
            h('span', { class: 'muted small' }, '全镇统一使用离线英文语音包（默认 maisie）朗读，界面保持英主中辅双语展示。'),
          ),
          // 旧声音（不再补新句子），或者默认声音换过之后还停在上一任默认声音上的角色：给一个明确的升级入口，不静默替换
          chosen && mainVoice && chosen.id !== mainVoice.id
            ? h(
                'div',
                { class: 'row wrap' },
                h(
                  'span',
                  { class: 'muted small' },
                  chosen.role === 'legacy'
                    ? '这套是旧声音，已经不再补新句子，新句子会改用设备自带的语音。'
                    : `默认的朗读声音现在是「${mainVoice.label}」。`,
                ),
                candyBtn('换成新声音', 'pink', () => switchVoice(mainVoice.id), { 'aria-label': '把朗读声音换成新的默认声音' }),
              )
            : null,
          toggle('声音包里没有的句子，用设备自带的语音接着读', s.settings.voiceFallback, (voiceFallback) => set({ voiceFallback })),
        ].filter((row): row is HTMLElement => row !== null)
      : [h('p', { class: 'muted small' }, '朗读使用设备自带的语音，离线时不保证可用。')];
    return h(
      'div',
      { class: 'parent-tab' },
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '📚 课程范围'),
        choiceRow('孩子目前在学的范围（决定题目难度）', [
          { value: 'g1', text: '一年级' },
          { value: 'g2', text: '二年级' },
          { value: 'both', text: '两个都练' },
        ], s.settings.curriculum, (v) => set({ curriculum: v })),
        choiceRow('心愿板更常出现哪类任务', [
          { value: 'even', text: '英语数学均衡' },
          { value: 'math', text: '偏数学' },
          { value: 'english', text: '偏英语' },
        ], s.settings.subjectRatio, (v) => set({ subjectRatio: v })),
        h('p', { class: 'muted small' }, '自适应难度由引擎静默管理：连续 5 关独立且快速过关自动升级，遇挫自动回落，不显示星级压力。'),
      ),
      (() => {
        const mastery = normalizeMastery(s.progress.mastery);
        return h(
          'section',
          { class: 'glass-card', 'data-mastery-panel': 'true' },
          h('div', { class: 'row between wrap' },
            h('h3', { class: 'section-title' }, '🎯 自适应动态难度（家长控制）'),
            candyBtn('↺ 全部重置为 Lv.1', 'cream', () => void game.do({ type: 'setMasteryControl', op: 'reset' }), { class: 'btn-sm' }),
          ),
          h('p', { class: 'muted small' }, '孩子端无手动选星，默认 Lv.1 起步；家长可查看各维度当前等级，并可锁定最高等级上限或重置。'),
          ...DIFFICULTY_DIMENSIONS.map((dim) => {
            const st = mastery[dim];
            const meta = DIMENSION_META[dim];
            return h(
              'div',
              { class: 'setting-row column mastery-dim-row', dataset: { dim } },
              h('div', { class: 'row between wrap' },
                h('span', null, h('b', null, `${meta.zh}（${meta.en}）`), ' · ', h('span', { class: 'chip', 'data-mastery-level': String(st.level) }, `当前 Lv.${st.level}`), ' ', h('span', { class: 'muted small' }, `连胜 ${st.streak}/5 · 累计 ${st.clears} 关`)),
                candyBtn('重置', 'cream', () => void game.do({ type: 'setMasteryControl', op: 'reset', dimension: dim }), { class: 'btn-sm' }),
              ),
              h('div', { class: 'row wrap' },
                h('span', { class: 'muted small' }, '最高等级上限：'),
                ...([1, 2, 3] as AdaptiveLevel[]).map((cap) =>
                  h('button', {
                    type: 'button',
                    class: `mini-chip${st.maxLevel === cap ? ' active' : ''}`,
                    'aria-pressed': st.maxLevel === cap ? 'true' : 'false',
                    onclick: () => void game.do({ type: 'setMasteryControl', op: 'maxLevel', dimension: dim, maxLevel: cap }),
                  }, `最高 Lv.${cap}`),
                ),
              ),
            );
          }),
        );
      })(),
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '🌙 休息提醒'),
        choiceRow('单次游玩多久后进入「晚安模式」', REST_OPTIONS.map(([value, text]) => ({ value: String(value), text })), String(s.settings.restMinutes), (v) => set({ restMinutes: Number(v) })),
        h('p', { class: 'muted small' }, '到时间后角色会打哈欠去睡觉，需要家长验证才能继续。进度在每一步操作时都已经保存。'),
      ),
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '🔊 声音与动效'),
        toggle('音效', s.settings.sound, (v) => set({ sound: v })),
        h(
          'div',
          { class: 'toggle-row' },
          h('span', null, `音效音量（${Math.round((s.settings.sfxVolume ?? 0.85) * 100)}%）`),
          h('input', {
            type: 'range',
            min: '0',
            max: '100',
            value: String(Math.round((s.settings.sfxVolume ?? 0.85) * 100)),
            oninput: (e: Event) => {
              const v = Number((e.target as HTMLInputElement).value) / 100;
              game.audio.setSfxVolume(v);
              set({ sfxVolume: v });
            },
          }),
        ),
        toggle('背景音乐（八音盒）', s.settings.bgm, (v) => set({ bgm: v })),
        h(
          'div',
          { class: 'toggle-row' },
          h('span', null, `背景音乐音量（${Math.round((s.settings.bgmVolume ?? 0.55) * 100)}%）`),
          h('input', {
            type: 'range',
            min: '0',
            max: '100',
            value: String(Math.round((s.settings.bgmVolume ?? 0.55) * 100)),
            oninput: (e: Event) => {
              const v = Number((e.target as HTMLInputElement).value) / 100;
              game.audio.setBgmVolume(v);
              set({ bgmVolume: v });
            },
          }),
        ),
        toggle('雨雪与晨雾环境音（低音量白噪音）', game.audio.getWeatherAmbientEnabled(), (v) => game.audio.setWeatherAmbientEnabled(v)),
        toggle('朗读', s.settings.voice, (v) => set({ voice: v })),
        h(
          'div',
          { class: 'toggle-row' },
          h('span', null, `朗读声音音量（${Math.round((s.settings.voiceVolume ?? 1) * 100)}%）`),
          h('input', {
            type: 'range',
            min: '0',
            max: '100',
            value: String(Math.round((s.settings.voiceVolume ?? 1) * 100)),
            oninput: (e: Event) => {
              const v = Number((e.target as HTMLInputElement).value) / 100;
              set({ voiceVolume: v });
            },
          }),
        ),
        choiceRow('儿童界面语言', [
          { value: 'en-zh', text: 'English + 中文' },
          { value: 'en', text: 'English only' },
          { value: 'zh-en', text: '中文 + English' },
        ] as const, s.settings.languageMode, (languageMode) => set({ languageMode })),
        toggle('英语互动朗读', s.settings.actionVoice, (actionVoice) => set({ actionVoice })),
        ...voiceRows,
        toggle('动画与粒子特效（设备较慢时可以关闭）', s.settings.motion, (v) => set({ motion: v })),
        toggle('大宅镜头自动跟随主角（关闭时拖拽看其他房间不会自动拉回）', Boolean(s.settings.autoFollowCamera), (autoFollowCamera) => set({ autoFollowCamera })),
      ),
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '📱 登录设备管理'),
        h(
          'p',
          { class: 'muted small' },
          `当前账号允许多个设备同时在线并游玩不同角色。${game.account.remember ? '本机已开启「记住登录 30 天」，角色被其他设备接管时也会保持登录状态。' : '未开启 30 天记住登录（普通会话）。'}`,
        ),
        h(
          'div',
          { class: 'row wrap' },
          candyBtn('📱 查看设备列表', 'purple', () => openDeviceListModal(game, () => confirmSignOut(game))),
          candyBtn('退出当前设备登录', 'cream', () => confirmSignOut(game)),
        ),
      ),
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '🛠️ 开发者调试 · 性能监控'),
        h('p', { class: 'muted small' }, '仅当前会话生效，刷新或退出账号后自动关闭。关闭时不产生额外逐帧采样或后台扫描；PC 已解锁时可按 F3 切换。'),
        choiceRow(
          '浮层显示模式',
          [
            { value: 'off', text: '关闭' },
            { value: 'compact', text: '精简（左上角）' },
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
            toast('已开始 30 秒性能录制', 'gentle');
          }),
          candyBtn('录制 60 秒', 'cream', () => {
            performanceOverlay.unlockFromParent();
            performanceOverlay.startRecording(60);
            toast('已开始 60 秒性能录制', 'gentle');
          }),
        ),
      ),
      h(
        'section',
        { class: 'glass-card' },
        h('h3', { class: 'section-title' }, '🔒 家长 PIN'),
        h('p', { class: 'muted small' }, s.settings.parentPin ? '已设置。PIN 随角色保存，用来防止孩子误入家长中心。' : '还没有设置。没有 PIN 时，进入家长中心需要算一道乘法题。'),
        candyBtn(s.settings.parentPin ? '更换 PIN' : '设置 PIN', 'purple', pinModal),
        s.settings.parentPin ? candyBtn('取消 PIN', 'cream', () => void game.do({ type: 'setSettings', patch: { parentPin: '' } })) : null,
      ),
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
          // PIN 太短或没保存上时弹窗留着，可以接着改
          keepOpen: true,
          onClick: () => {
            const pin = input.value.replace(/\D/g, '');
            if (pin.length < 4) {
              toast('PIN 至少 4 位数字', 'gentle');
              return;
            }
            void game.do({ type: 'setSettings', patch: { parentPin: pin } }).then((ok) => {
              if (ok) closeModal();
              else toast('PIN 没有保存上，请再试一次', 'gentle');
            });
          },
        },
        { label: '取消', variant: 'cream' },
      ],
    });
  };

  const accountTab = (): HTMLElement => h('div', { class: 'parent-tab', 'data-account-tab': game.account.status },
    h('section', { class: 'glass-card' },
      h('h3', { class: 'section-title' }, '👤 当前账号'),
      h('p', null, `账号名：${game.account.user?.username ?? '（未登录）'}`),
      h('div', { class: 'row wrap' },
        candyBtn('📱 查看设备列表', 'purple', () => openDeviceListModal(game, () => confirmSignOut(game))),
        candyBtn('退出登录', 'cream', () => confirmSignOut(game)),
      ),
      h('p', { class: 'muted small' }, '同一账号可以在不同设备游玩不同角色，同一角色只在一个页面记录进度。'),
    ));

  const draw = (): void => {
    if (!root || !passed) return;
    const body = h('div', { class: 'parent-body' }, h('p', { class: 'muted' }, '加载中…'));
    const load = async () => {
      const node = await (tab === 'account' ? accountTab() : tab === 'profiles' ? profilesTab() : tab === 'report' ? Promise.resolve(reportTab()) : settingsTab());
      if (root && document.body.contains(body)) mount(body, node);
    };
    void load();
    mount(
      root,
      h(
        'div',
        { class: 'parent' },
        h(
          'div',
          { class: 'sub-header-row' },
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
          h('span', { class: 'chip' }, `🔒 家长中心 · 账号 ${game.account.user?.username ?? ''}`),
        ),
        body,
      ),
    );
  };

  return {
    mount(view) {
      root = view;
      mount(view, h('div', { class: 'parent' }, h('p', { class: 'muted center' }, '请家长验证后继续……')));
      void requireParent(game).then((ok) => {
        if (!ok) {
          game.go(game.s.profile.lastScene);
          return;
        }
        passed = true;
        draw();
      });
    },
    unmount() {
      off();
      passed = false;
      root = null;
      closeModal();
    },
  };
}
