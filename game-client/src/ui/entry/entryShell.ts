/**
 * 51 号公共入口外壳：auth / profiles / create 三页共用同一套背景层 + 安全内容层与生命周期销毁。
 */
import { h, mount } from '../dom';
import { createEntryBackground, type EntryBackgroundHandle, type EntryBgVariant } from './entryBackground';

export interface EntryShellOptions {
  page: EntryBgVariant;
  nowMs?: () => number;
}

export interface EntryShellHandle {
  readonly root: HTMLElement;
  readonly contentHost: HTMLElement;
  readonly background: EntryBackgroundHandle;
  dispose(): void;
}

export function createEntryShell(opts: EntryShellOptions): EntryShellHandle {
  const background = createEntryBackground({ variant: opts.page, nowMs: opts.nowMs });
  const contentHost = h('div', { class: `entry-content entry-content-${opts.page}` });
  const root = h(
    'div',
    { class: `entry-shell entry-shell-${opts.page}`, 'data-entry-page': opts.page },
    h('div', { class: 'entry-bg-layer', 'aria-hidden': 'true' }, background.root),
    contentHost,
  );

  return {
    root,
    contentHost,
    background,
    dispose() {
      background.dispose();
      mount(contentHost);
      root.remove();
    },
  };
}
