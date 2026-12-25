/**
 * 启动加载界面：真实的资源进度、阶段文案，以及加载完成后的「开始游戏」和失败时的「重试 / 先用已加载的内容继续」。
 * 静态骨架在 index.html 里（#loading-root，样式内联，JS 到达之前就有画面）；这里只负责更新它。
 * 阶段文案是英主中辅，和游戏里的双语一致。
 */
import { h, mount } from '../dom';

export type LoadStage = 'world' | 'pictures' | 'voices' | 'adventure';

const STAGES: Record<LoadStage, [string, string]> = {
  world: ['Loading world', '正在加载小镇'],
  pictures: ['Loading pictures', '正在加载图片'],
  voices: ['Loading voices', '正在加载声音'],
  adventure: ['Preparing your adventure', '正在准备冒险'],
};

export interface LoadingProgress {
  done: number;
  total: number;
  failed: number;
  bytesDone: number;
  bytesTotal: number;
}

export interface LoadingScreen {
  show(): void;
  hide(): void;
  setStage(stage: LoadStage): void;
  /** null = 还不知道总量（不确定进度） */
  setProgress(progress: LoadingProgress | null): void;
  /** 加载完成，等一次真实的点击再进入游戏（解锁声音）；被 cancel 打断时返回 false */
  waitForStart(kind: 'start' | 'continue', onConfirm?: () => void): Promise<boolean>;
  /** 有资源没加载成功：家长选重试，或先用已加载的内容继续；被 cancel 打断时返回 'cancel' */
  waitForChoice(problem: [string, string]): Promise<'retry' | 'continue' | 'cancel'>;
  /** 路由变了、不再需要这次加载：收起按钮并让等待中的 Promise 结束 */
  cancel(): void;
  /** 加载中显示一行说明（可为空） */
  setNote(note: [string, string] | null): void;
}

const mib = (bytes: number): string => (bytes / 1048576).toFixed(1);
const bilingual = (en: string, zh: string) => [h('span', { lang: 'en' }, en), h('small', null, zh)];

export function loadingScreen(root: HTMLElement): LoadingScreen {
  const stage = root.querySelector<HTMLElement>('[data-loading-stage]') ?? root;
  const bar = root.querySelector<HTMLElement>('[data-loading-bar]');
  const fill = root.querySelector<HTMLElement>('[data-loading-fill]');
  const count = root.querySelector<HTMLElement>('[data-loading-count]');
  const note = root.querySelector<HTMLElement>('[data-loading-note]');
  const actions = root.querySelector<HTMLElement>('[data-loading-actions]');
  const app = document.getElementById('app');
  if (!bar || !fill || !count || !actions) throw new Error('加载界面缺少必要的元素');

  const show = () => {
    root.hidden = false;
    // 加载时不让焦点跑到后面的界面上
    app?.toggleAttribute('inert', true);
  };
  const hide = () => {
    root.hidden = true;
    app?.toggleAttribute('inert', false);
  };
  const focusFirst = () => window.setTimeout(() => actions.querySelector<HTMLElement>('button')?.focus({ preventScroll: true }), 30);
  /** 正在等待的那个 Promise：按钮点击或 cancel 时结束它 */
  let pending: { resolve: (value: never) => void; cancelled: unknown } | null = null;
  const settle = <T>(value: T) => {
    const wait = pending;
    pending = null;
    mount(actions);
    wait?.resolve(value as never);
  };

  return {
    show,
    hide,
    setStage(next) {
      mount(stage, ...bilingual(...STAGES[next]));
    },
    setProgress(progress) {
      if (!progress || progress.total <= 0) {
        bar.removeAttribute('aria-valuenow');
        fill.style.width = '0%';
        count.textContent = '';
        return;
      }
      // 有字节数就按字节算，否则按完成的任务数；失败的也算「处理过」，但有失败时最多显示 99%（不能假装 100%）
      const ratio = progress.bytesTotal > 0 ? progress.bytesDone / progress.bytesTotal : progress.done / progress.total;
      const percent = Math.max(0, Math.min(100, Math.round(ratio * 100)));
      bar.setAttribute('aria-valuenow', String(progress.failed > 0 ? Math.min(percent, 99) : percent));
      fill.style.width = `${percent}%`;
      const size = progress.bytesTotal > 0 ? ` · ${mib(progress.bytesDone)} / ${mib(progress.bytesTotal)} MiB` : '';
      count.textContent = `${progress.done} / ${progress.total}${size}${progress.failed ? ` · ${progress.failed} failed` : ''}`;
    },
    setNote(text) {
      if (!note) return;
      mount(note, ...(text ? bilingual(...text) : []));
      note.hidden = !text;
    },
    waitForStart(kind, onConfirm) {
      return new Promise<boolean>((resolve) => {
        const label = kind === 'continue' ? bilingual('Continue', '继续') : bilingual('Start Game', '开始游戏');
        pending = { resolve: resolve as (value: never) => void, cancelled: false };
        mount(
          actions,
          h(
            'button',
            {
              type: 'button',
              class: 'candy-btn btn-pink loading-btn loading-btn-pink',
              onclick: () => {
                onConfirm?.();
                settle(true);
              },
            },
            ...label,
          ),
        );
        show();
        focusFirst();
      });
    },
    waitForChoice(problem) {
      return new Promise<'retry' | 'continue' | 'cancel'>((resolve) => {
        pending = { resolve: resolve as (value: never) => void, cancelled: 'cancel' };
        mount(actions,
          h('button', { type: 'button', class: 'candy-btn btn-pink loading-btn loading-btn-pink', onclick: () => settle('retry') }, ...bilingual('Retry', '重试')),
          h('button', { type: 'button', class: 'candy-btn btn-cream loading-btn', onclick: () => settle('continue') }, ...bilingual('Continue with essential resources', '先用已加载的内容继续')),
        );
        if (note) {
          mount(note, ...bilingual(...problem));
          note.hidden = false;
        }
        show();
        focusFirst();
      });
    },
    cancel() {
      if (!pending) return;
      const wait = pending;
      pending = null;
      mount(actions);
      wait.resolve(wait.cancelled as never);
    },
  };
}
