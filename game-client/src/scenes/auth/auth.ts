/**
 * 登录 / 注册页（家长操作）：51 号入口外壳 + 6 张概念图轮播 + 独立表单宿主。
 * 切换登录/注册、提交失败或服务器探活变化时只重绘表单区，绝不重建概念图轮播。
 */
import type { Game } from '../../game';
import { ApiError, NetworkError } from '../../auth/api';
import { h, mount } from '../../ui/dom';
import { candyBtn } from '../../ui/feedback';
import { SceneScope } from '../../ui/scope';
import { createEntryShell, type EntryShellHandle } from '../../ui/entry/entryShell';
import { createGameShowcase, type ShowcaseHandle } from '../../ui/entry/gameShowcase';
import { createEntryVoiceScope, type EntryVoiceScope } from '../../ui/entry/entryVoice';
import { resolveShowcaseItems } from '../../ui/entry/showcaseConfig';
import type { Scene } from '../../ui/shell';

const UNREACHABLE_TEXT = 'Connect to enter town / 连上网络后再进小镇';
/** 服务器连不上时，每隔几秒再探一次（服务器刚部署完在重启的话，很快就会恢复） */
const PROBE_INTERVAL_MS = 5_000;

function errorText(e: unknown): string {
  if (e instanceof NetworkError) return UNREACHABLE_TEXT;
  if (e instanceof ApiError) return e.message;
  return '出了点小问题，请再试一次。';
}

export function authScene(game: Game): Scene {
  let shell: EntryShellHandle | null = null;
  let showcase: ShowcaseHandle | null = null;
  let entryVoice: EntryVoiceScope | null = null;
  let formHost: HTMLElement | null = null;
  let mode: 'login' | 'register' = 'login';
  let message = '';
  let busy = false;
  let unreachableNote: HTMLElement | null = null;
  let scope: SceneScope | null = null;
  let offAccount: (() => void) | null = null;

  const field = (
    id: string,
    label: string,
    type: 'text' | 'password',
    maxLength: number,
    autocomplete: string,
    initialValue = '',
    voice?: { key: string; en: string },
  ): HTMLElement => {
    const input = h('input', {
      class: 'text-input',
      id,
      type,
      maxlength: maxLength,
      autocomplete,
      autocapitalize: 'none',
      spellcheck: 'false',
      value: initialValue,
    });
    if (voice) entryVoice?.bindFieldFocus(input, voice.key, voice.en);
    return h('label', { class: 'field-label' }, label, input);
  };

  const renderForm = (): void => {
    if (!formHost) return;
    const account = game.account;
    const prevUsername = formHost.querySelector<HTMLInputElement>('#auth-username')?.value ?? '';
    const prevRemember = formHost.querySelector<HTMLInputElement>('#auth-remember')?.checked ?? false;
    const initialUsername =
      prevUsername ||
      ((account.status === 'revoked' || account.status === 'expired') && account.user?.username ? account.user.username : '');

    const username = field('auth-username', '家长账号（3–24 个字母、数字）', 'text', 64, 'username', initialUsername, {
      key: 'common.ui.username',
      en: 'Username.',
    });
    const password = field('auth-password', '密码（至少 8 个字符）', 'password', 128, mode === 'login' ? 'current-password' : 'new-password', '', {
      key: 'common.ui.password',
      en: 'Password.',
    });
    const again = field('auth-password-again', '再输一遍密码', 'password', 128, 'new-password', '', {
      key: 'common.ui.confirm-password',
      en: 'Confirm password.',
    });
    const rememberBox = h('input', {
      id: 'auth-remember',
      type: 'checkbox',
      checked: prevRemember,
      onchange: (e: Event) => {
        const on = (e.target as HTMLInputElement).checked;
        entryVoice?.speak(on ? 'common.ui.remember-me' : 'common.ui.dont-remember-me', on ? 'Remember me.' : "Don't remember me.");
      },
    });
    const remember = h('label', { class: 'setting-row' }, h('span', null, '记住登录（30 天内不用再输密码）'), rememberBox);

    const value = (id: string): string => (formHost?.querySelector<HTMLInputElement>(`#${id}`)?.value ?? '').trim();
    const rememberOn = (): boolean => formHost?.querySelector<HTMLInputElement>('#auth-remember')?.checked ?? false;

    const unreachableBanner = account.serverUnreachable
      ? h('div', { class: 'banner banner-warn', role: 'alert' }, UNREACHABLE_TEXT)
      : null;
    const messageLine = message ? h('p', { class: 'auth-message', role: 'alert' }, message) : null;
    const sessionNotice =
      account.status === 'revoked'
        ? '此设备的登录已被注销或撤销。请家长重新登录。'
        : account.status === 'expired'
          ? '这台设备的登录已过期或浏览器已清除登录信息。请家长重新登录。'
          : null;
    unreachableNote = message === UNREACHABLE_TEXT ? messageLine : unreachableBanner;

    const submit = async (): Promise<void> => {
      if (busy) return;
      message = '';
      const name = value('auth-username');
      const pass = value('auth-password');
      const rememberLogin = rememberOn();
      if (mode === 'register') {
        if (pass !== value('auth-password-again')) {
          message = '两次输入的密码不一样。';
          entryVoice?.speak('entry.auth.try-again', 'Please try again.');
          renderForm();
          return;
        }
      }
      entryVoice?.speak(
        mode === 'register' ? 'entry.auth.register-submit' : 'common.ui.sign-in-submit',
        mode === 'register' ? 'Create an account and sign in.' : 'Sign in.',
      );
      busy = true;
      renderForm();
      try {
        if (mode === 'register') {
          await game.account.register(name, pass);
          if (entryVoice?.alive) {
            if (game.play) game.go(game.play.mapId); else game.goHome();
            game.speakAction('Welcome to Starry Town!', { interrupt: true });
          }
          return;
        }
        await game.account.signIn(name, pass, rememberLogin);
        if (entryVoice?.alive) {
          if (game.play) game.go(game.play.mapId); else game.goHome();
          game.speakAction('Welcome back!', { interrupt: true });
        }
      } catch (e) {
        message = errorText(e);
        entryVoice?.speak('entry.auth.try-again', 'Please try again.');
      } finally {
        busy = false;
        renderForm();
      }
    };

    mount(
      formHost,
      h(
        'section',
        { class: 'auth-card' },
        h(
          'div',
          { class: 'entry-auth-welcome' },
          h('h2', { class: 'entry-auth-welcome-en' }, 'Welcome!'),
          h('p', { class: 'entry-auth-welcome-zh' }, '欢迎来到星语小镇 · 家长登录'),
        ),
        account.status === 'online' || account.status === 'offline'
          ? h(
              'div',
              { class: 'auth-form' },
              h('p', null, `已经登录账号「${account.user?.username ?? ''}」。`),
              candyBtn(
                '回到小镇',
                'pink',
                () => {
                  entryVoice?.speak('common.ui.continue-playing', 'Continue playing.');
                  if (game.play) game.go(game.play.mapId); else game.goHome();
                },
                { class: 'auth-submit-btn' },
              ),
            )
          : h(
              'form',
              {
                class: 'auth-form',
                onsubmit: (e: Event) => {
                  e.preventDefault();
                  void submit();
                },
              },
              h(
                'div',
                { class: 'auth-tabs', role: 'tablist' },
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'tab',
                    class: `tab-btn${mode === 'login' ? ' active' : ''}`,
                    'aria-selected': mode === 'login' ? 'true' : 'false',
                    onclick: () => {
                      mode = 'login';
                      message = '';
                      entryVoice?.speak('common.ui.sign-in', 'Sign in.');
                      renderForm();
                    },
                  },
                  '登录',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'tab',
                    class: `tab-btn${mode === 'register' ? ' active' : ''}`,
                    'aria-selected': mode === 'register' ? 'true' : 'false',
                    onclick: () => {
                      mode = 'register';
                      message = '';
                      entryVoice?.speak('common.ui.create-account', 'Create an account.');
                      renderForm();
                    },
                  },
                  '注册',
                ),
              ),
              unreachableBanner,
              sessionNotice ? h('div', { class: 'banner banner-warn', role: 'alert', 'data-session-ended': account.status }, sessionNotice) : null,
              username,
              password,
              mode === 'register' ? again : remember,
              messageLine,
              candyBtn(busy ? '请稍等…' : mode === 'login' ? '登录' : '注册并登录', 'pink', () => void submit(), {
                type: 'submit',
                disabled: busy,
                class: 'auth-submit-btn',
              }),
            ),
        h('p', { class: 'auth-foot-meta' }, '同一账号可以在不同设备游玩不同角色。同一角色可以切换设备。'),
      ),
    );
  };

  return {
    mount(root) {
      shell = createEntryShell({ page: 'auth' });
      entryVoice = createEntryVoiceScope(game, shell.root);
      showcase = createGameShowcase(resolveShowcaseItems(game.content, game.base), {
        onManualAction: (act) => {
          if (act.type === 'prev') entryVoice?.speak('entry.showcase.previous', 'Previous picture.');
          else if (act.type === 'next') entryVoice?.speak('entry.showcase.next', 'Next picture.');
          else if (act.type === 'pause') entryVoice?.speak('entry.showcase.pause', 'Pause.');
          else if (act.type === 'resume') entryVoice?.speak('entry.showcase.resume', 'Resume.');
          else if (act.type === 'topic') entryVoice?.speak(`entry.showcase.topic.${act.item.id}`, act.item.enTitle);
        },
      });
      formHost = h('div', { class: 'entry-auth-form-col' });
      const topbar = h(
        'div',
        { class: 'entry-auth-topbar' },
        h(
          'header',
          { class: 'entry-brand-head' },
          h('span', { class: 'entry-brand-kicker' }, '✦ STARRY TOWN ✦'),
          h(
            'div',
            { class: 'entry-brand-row' },
            h('h1', { class: 'entry-brand-title' }, '星语小镇'),
            h('p', { class: 'entry-brand-sub' }, '每一天，都是新的奇遇'),
          ),
        ),
        entryVoice.createMuteButton(),
      );
      const showcaseCol = h('div', { class: 'entry-auth-showcase-col' }, showcase.node);
      mount(
        shell.contentHost,
        h('div', { class: 'entry-auth-shell' }, topbar, h('div', { class: 'auth entry-auth-layout' }, showcaseCol, formHost)),
      );
      mount(root, shell.root);
      renderForm();

      const withdrawNote = (): void => {
        if (!formHost || !unreachableNote) return;
        if (message === UNREACHABLE_TEXT) message = '';
        unreachableNote.remove();
        unreachableNote = null;
      };
      offAccount = game.account.subscribe(() => {
        if (!game.account.serverUnreachable) withdrawNote();
      });
      scope?.dispose();
      scope = new SceneScope();
      scope.every(PROBE_INTERVAL_MS, () => {
        const signedOut = game.account.status === 'signed-out' || game.account.status === 'revoked';
        if (signedOut && (game.account.serverUnreachable || message === UNREACHABLE_TEXT)) {
          void game.account.probeServer().then((ok) => {
            if (ok) withdrawNote();
          });
        }
      });
    },
    unmount() {
      formHost = null;
      unreachableNote = null;
      scope?.dispose();
      scope = null;
      offAccount?.();
      offAccount = null;
      entryVoice?.dispose();
      entryVoice = null;
      showcase?.dispose();
      showcase = null;
      shell?.dispose();
      shell = null;
    },
  };
}
