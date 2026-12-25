/**
 * 角色选择页：51 号入口外壳 + 全身角色与真实伙伴卡片 + 按角色跨设备接管。
 */
import type { Game } from '../../game';
import { ApiError, NetworkError } from '../../auth/api';
import { openCharacterWithTakeover } from '../../auth/characterTakeover';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, openModal, toast } from '../../ui/feedback';
import { sceneName } from '../../ui/kit';
import { createEntryShell, type EntryShellHandle } from '../../ui/entry/entryShell';
import { createEntryVoiceScope, type EntryVoiceScope } from '../../ui/entry/entryVoice';
import type { Scene } from '../../ui/shell';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { renderPetSVG } from '../../renderers/actor/pets';

const PLUS_ICON = `<svg viewBox="0 0 24 24" width="36" height="36" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>`;

const ACCOUNT_STATE: Record<string, string> = {
  online: '已登录',
  offline: '连上网络后再进小镇',
};

/** 退出登录（家长确认）。必须能连上服务器，否则这台设备上的登录吊销不掉 */
export function confirmSignOut(game: Game): void {
  openModal({
    title: '退出登录？',
    content: h(
      'div',
      null,
      h('p', null, '退出后这台设备上不能再继续玩这个账号，需要重新输入账号和密码。'),
      h(
        'p',
        { class: 'muted small' },
        '请保持联网，等待服务器确认退出。',
      ),
    ),
    actions: [
      {
        label: '退出登录',
        variant: 'pink',
        onClick: () => {
          game.speakAction('Sign out.', { interrupt: true });
          void game.account
            .signOut()
            .then(() => game.goHome())
            .catch((e: unknown) =>
              toast(
                e instanceof NetworkError
                  ? '现在连不上服务器，不能退出登录。请先联网。'
                  : e instanceof ApiError
                    ? e.message
                    : '退出没有成功，请再试一次',
                'gentle',
              ),
            );
        },
      },
      {
        label: '取消',
        variant: 'cream',
        onClick: () => game.speakAction('Cancel', { interrupt: true }),
      },
    ],
  });
}

/** 账号状态条：当前账号、在线 / 离线状态，以及退出登录 */
function accountBar(game: Game, entryVoice: EntryVoiceScope | null): HTMLElement {
  const account = game.account;
  return h(
    'section',
    { class: 'account-bar', 'data-account-status': account.status },
    h(
      'div',
      null,
      h('span', { class: 'account-name' }, `👤 ${account.user?.username ?? ''}`),
      h('div', { class: 'account-state' }, ACCOUNT_STATE[account.status] ?? ''),
    ),
    account.status === 'online'
      ? candyBtn(
          '退出登录',
          'cream',
          () => {
            entryVoice?.speak('common.ui.sign-out', 'Sign out.');
            confirmSignOut(game);
          },
          { class: 'btn-sm' },
        )
      : null,
  );
}

export function profilesScene(game: Game): Scene {
  let alive = true;
  let busy = false;
  let page = 0;
  let shell: EntryShellHandle | null = null;
  let entryVoice: EntryVoiceScope | null = null;
  let offAccount: (() => void) | null = null;
  let kickedBannerText = game.account.consumeKickedNotice();

  const render = async (): Promise<void> => {
    if (!shell) return;
    const host = shell.contentHost;
    const list = await game.listProfiles().catch(() => null);
    if (!alive || !shell || !game.account.ready) return;
    if (!list) {
      mount(host, h('div', { class: 'glass-card', role: 'status' },
        h('p', null, 'Connect to enter town / 连上网络后再进小镇'),
        candyBtn('Retry / 重试', 'pink', () => void render())));
      return;
    }
    const max = game.content.raw.economy.maxProfiles;
    const full = list.length >= max;
    const PER_PAGE = 2;
    const totalPages = Math.max(1, Math.ceil(list.length / PER_PAGE));
    page = Math.min(page, totalPages - 1);
    const visibleProfiles = list.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
    const newCard = h(
      'section',
      { class: `profile-card profile-new${full ? ' is-disabled' : ''}` },
      h('div', { class: 'profile-new-circle', 'aria-hidden': 'true' }, svgNode(PLUS_ICON)),
      h('div', { class: 'profile-card-info' }, h('div', { class: 'profile-name' }, full ? `角色已满 (${max})` : '创建新角色'), h('div', { class: 'profile-meta' }, full ? '可在家长中心删除角色' : 'New Character')),
      candyBtn(
        list.length ? '新建角色' : '开始创建我的角色',
        'purple',
        () => {
          entryVoice?.speak('common.ui.create-character', 'Create your character.');
          game.go('create');
        },
        {
          class: 'btn-block',
          disabled: full,
        },
      ),
    );

    mount(
      host,
      h(
        'div',
        { class: 'profiles entry-profiles-page' },
        h(
          'header',
          { class: 'entry-profiles-topbar' },
          h(
            'div',
            { class: 'entry-profiles-heading' },
            h('h1', { class: 'entry-profiles-title' }, 'Welcome Home!'),
            // 55 号 §1：品牌唯一（星语小镇 / Starry Town）；角色不再只有女孩，没有角色时的那句引导不再把第一个角色写成女孩
            h('p', { class: 'entry-profiles-sub' }, list.length ? '选择你的角色，开始今天的生活' : '创建你的第一个角色，开启星语小镇生活'),
          ),
          h('div', { class: 'entry-profiles-tools' }, entryVoice?.createMuteButton() ?? null, accountBar(game, entryVoice)),
        ),
        kickedBannerText
          ? h('div', { class: 'banner banner-warn', role: 'status', 'data-character-kicked-notice': 'true' }, kickedBannerText)
          : null,
        h(
          'div',
          { class: 'entry-profiles-stage' },
          list.length > PER_PAGE
            ? h(
                'div',
                { class: 'lobby-pager' },
                h('span', { class: 'muted small' }, `我的角色 (${list.length}/${max})`),
                h(
                  'div',
                  { class: 'pager-mini' },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'pager-btn',
                      disabled: page <= 0,
                      'aria-label': '上一页角色',
                      onclick: () => {
                        page--;
                        entryVoice?.speak('common.ui.previous-page', 'Previous page.');
                        void render();
                      },
                    },
                    '‹',
                  ),
                  h('span', { class: 'pager-info' }, `${page + 1}/${totalPages}`),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'pager-btn',
                      disabled: page >= totalPages - 1,
                      'aria-label': '下一页角色',
                      onclick: () => {
                        page++;
                        entryVoice?.speak('common.ui.next-page', 'Next page.');
                        void render();
                      },
                    },
                    '›',
                  ),
                ),
              )
            : null,
          h(
            'section',
            { class: 'entry-profiles-cards' },
            ...visibleProfiles.map((p, idx) => {
              const save = p;
              const petDef = save?.pet ? game.content.petDef(save.pet.kind) : undefined;
              const petHtml = save?.pet && petDef ? renderPetSVG(save.pet.kind, petDef, { size: 68, color: save.pet.color, happy: true }) : '';
              return h(
                'section',
                { class: 'profile-card', 'data-profile': p.characterId, 'data-slot-tint': String(idx % 2) },
                h(
                  'div',
                  { class: 'profile-card-art', 'aria-hidden': 'true' },
                  h('div', {
                    class: 'profile-art-char',
                    html: renderCharacterSVG({ appearance: p.appearance, outfit: p.outfit }, game.content, { pose: 'wave', expression: 'happy', still: true }),
                  }),
                  petHtml ? h('div', { class: 'profile-art-pet', html: petHtml }) : null,
                ),
                h(
                  'div',
                  { class: 'profile-card-info' },
                  h('div', { class: 'profile-name' }, p.nickname),
                  h('div', { class: 'profile-meta' }, `上次在：${sceneName(game, p.lastScene)} · ${p.coins} 星星币`),
                ),
                candyBtn(
                  '继续游戏 · Play',
                  idx % 2 === 0 ? 'pink' : 'purple',
                  () => {
                    if (busy) return;
                    entryVoice?.speak('common.ui.continue-playing', 'Continue playing.');
                    busy = true;
                    const startTime = performance.now();
                    void openCharacterWithTakeover(game, p.characterId, () => {
                      performance.clearMarks('dreamtown:choose-profile');
                      performance.mark('dreamtown:choose-profile', { startTime });
                      game.go(game.s.profile.lastScene);
                    }).finally(() => {
                      busy = false;
                    });
                  },
                  { class: 'btn-block', 'aria-label': `继续扮演${p.nickname}` },
                ),
              );
            }),
            newCard,
          ),
        ),
        h('p', { class: 'entry-profiles-foot' }, '每个角色都有自己的小屋、宠物和小镇生活。'),
      ),
    );
  };

  return {
    mount(root) {
      alive = true;
      shell = createEntryShell({ page: 'profiles' });
      entryVoice = createEntryVoiceScope(game, shell.root);
      mount(root, shell.root);
      offAccount = game.account.subscribe(() => {
        if (alive) void render().catch(game.hooks.storageError);
      });
      void render().catch(game.hooks.storageError);
    },
    unmount() {
      alive = false;
      offAccount?.();
      offAccount = null;
      entryVoice?.dispose();
      entryVoice = null;
      shell?.dispose();
      shell = null;
      kickedBannerText = null;
    },
  };
}
