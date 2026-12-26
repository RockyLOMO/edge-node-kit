/**
 * 按角色打开与跨设备接管确认弹窗：供角色选择页、家长中心切换角色、深链恢复共用。
 */
import type { Game } from '../game';
import { formatTime, h } from '../ui/dom';
import { openModal, toast } from '../ui/feedback';

export async function openCharacterWithTakeover(
  game: Game,
  characterId: string,
  onOpened: () => void,
  opts: { onBusy?: () => void; onMissing?: () => void } = {},
): Promise<boolean> {
  const res = await game.openProfile(characterId);
  if (res.ok) {
    onOpened();
    return true;
  }
  if (res.reason !== 'takeover') {
    if (res.reason === 'busy') {
      if (opts.onBusy) opts.onBusy();
      else toast('这个角色正在另一个窗口里玩，请先关掉那个窗口', 'gentle');
    } else if (res.reason === 'missing') {
      if (opts.onMissing) opts.onMissing();
      else toast('找不到这个角色的存档', 'gentle');
    }
    return false;
  }
  const lastSeen = res.otherDeviceLastSeenAt
    ? `，最近活动：${formatTime(new Date(res.otherDeviceLastSeenAt).getTime())}`
    : '';
  const sameDevice = Boolean(res.sameDevice);
  openModal({
    title: sameDevice ? '这个角色正在当前设备的另一个标签页打开' : '这个角色正在另一台设备上玩',
    className: 'modal-warn',
    content: h(
      'div',
      null,
      h(
        'p',
        null,
        sameDevice
          ? `同一个角色同一时间只能在一个页面写入（对方：${res.otherDeviceLabel}${lastSeen}）。`
          : `同一个角色同一时间只能在一台设备上玩（对方设备：${res.otherDeviceLabel}${lastSeen}）。`,
      ),
      h('p', { class: 'muted' }, '切换后，原来的页面可以继续练习。那里还未提交的进度不会自动合并。'),
    ),
    actions: [
      {
        label: '切换到这台设备',
        variant: 'pink',
        onClick: () => {
          game.speakAction('Switch to this device.', { interrupt: true });
          void game.openProfile(characterId, { takeover: true }).then((next) => {
            if (next.ok) {
              onOpened();
              return;
            }
            if (next.reason === 'busy') {
              if (opts.onBusy) opts.onBusy();
              else toast('这个角色正在另一个窗口里玩，请先关掉那个窗口', 'gentle');
            } else if (next.reason === 'missing') {
              if (opts.onMissing) opts.onMissing();
              else toast('找不到这个角色的存档', 'gentle');
            }
          });
        },
      },
      { label: '先不打开', variant: 'cream', onClick: () => game.speakAction('Cancel', { interrupt: true }) },
    ],
  });
  return false;
}
