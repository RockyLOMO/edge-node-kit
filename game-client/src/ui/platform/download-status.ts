import { h } from '../dom';
import type { LoaderProgress } from './preload';

/**
 * 资源后台下载轻浮胶囊（Doc 38 M3 §6.5 / T22）：
 * - 默认折叠为边缘轻量单行胶囊（图标 + 百分比），绝不遮挡画面中央或底角导航；
 * - 用户主动展开后保持展开状态，后台进度刷新绝不强行收起；
 * - 全部下载完成自动隐藏；失败时清晰展示状态、退避倒计时或手动重试按钮。
 */
export function downloadStatus() {
  const pillIcon = h('span', { class: 'rd-ico', 'aria-hidden': 'true' }, '📥');
  const pillPct = h('span', { class: 'rd-pct' }, '0%');
  const summary = h('summary', { class: 'rd-summary', 'aria-label': '资源下载进度' }, pillIcon, pillPct);

  const label = h('div', { class: 'rd-label' }, 'Downloading voice pack… / 正在后台下载语音包');
  const bar = h('progress', { max: 100, value: 0, 'aria-label': '资源下载进度' }) as HTMLProgressElement;
  const detail = h('div', { class: 'rd-detail muted small' }, '0 / 0');
  const retry = h('button', { type: 'button', class: 'candy-btn btn-cream btn-sm', hidden: true }, 'Retry 重试');
  const panel = h(
    'details',
    { class: 'resource-download', 'data-resource-download': 'true', hidden: true },
    summary,
    h('div', { class: 'resource-download-body' }, label, bar, detail, retry),
  ) as HTMLDetailsElement;
  document.body.appendChild(panel);
  let latest: LoaderProgress | null = null;
  function showDetail(): void {
    if (!latest || !panel.open) return;
    const { done, total, failed } = latest;
    const text = `${done}/${total}${failed ? ` (⚠️ ${failed})` : ''}`;
    if (detail.textContent !== text) detail.textContent = text;
  }
  panel.addEventListener('toggle', showDetail);

  return {
    el: panel,
    update(progress: LoaderProgress): void {
      if (!progress.total) return;
      const ratio = progress.bytesTotal ? progress.bytesDone / progress.bytesTotal : progress.done / progress.total;
      const value = Math.min(progress.failed ? 99 : 100, Math.round(ratio * 100));
      if (bar.value !== value) {
        bar.value = value;
        pillPct.textContent = `${value}%`;
      }
      latest = progress;
      if (panel.open) showDetail();
      if (panel.hidden || !retry.hidden) {
        pillIcon.textContent = '📥';
        label.textContent = 'Downloading voice pack… / 正在后台下载语音包';
        retry.hidden = true;
        panel.hidden = false;
      }
    },
    retrying(attempt: number, maxAttempts: number, delayMs: number): void {
      const sec = Math.max(1, Math.round(delayMs / 1000));
      pillIcon.textContent = '⏳';
      label.textContent = `Retrying failed files (${attempt}/${maxAttempts}) in ${sec}s… / ${sec}秒后重试失败项`;
      retry.hidden = true;
      panel.hidden = false;
    },
    fail(onRetry: () => void, failedCount = 0): void {
      pillIcon.textContent = '⚠️';
      label.textContent =
        failedCount > 0
          ? `${failedCount} files paused · 部分资源暂未下载成功`
          : 'Some files failed · 部分资源暂未下载成功';
      retry.hidden = false;
      retry.onclick = onRetry;
      panel.hidden = false;
    },
    hide(): void {
      panel.hidden = true;
      panel.open = false;
      latest = null;
    },
  };
}
