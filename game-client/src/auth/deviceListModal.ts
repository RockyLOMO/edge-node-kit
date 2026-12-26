/**
 * 家长中心「查看已登录设备列表 + 注销指定设备」弹窗。
 */
import type { DeviceSessionDto } from '../../../shared/protocol';
import type { Game } from '../game';
import { ApiError, NetworkError } from './api';
import { formatTime, h, mount } from '../ui/dom';
import { candyBtn, openModal, toast, type ModalHandle } from '../ui/feedback';

export function openDeviceListModal(game: Game, onSignOutCurrent: () => void): void {
  const body = h('div', { class: 'device-list-body', 'data-device-list': 'loading' }, h('p', { class: 'muted' }, '正在查询已登录设备…'));
  let alive = true;
  let listModal: ModalHandle | null = null;

  const revokeRemote = (device: DeviceSessionDto): void => {
    openModal({
      title: `注销「${device.deviceLabel}」？`,
      className: 'modal-warn',
      content: h('p', null, '注销后这台设备上的登录会话会立刻失效，需要重新输入账号和密码才能再次进入。'),
      actions: [
        {
          label: '确认注销',
          variant: 'pink',
          onClick: () => {
            void game.account
              .revokeDevice(device.deviceId)
              .then(() => {
                toast('已注销该设备', 'info');
                openDeviceListModal(game, onSignOutCurrent);
              })
              .catch((e: unknown) => {
                toast(
                  e instanceof NetworkError
                    ? '连不上服务器，暂时不能注销设备。'
                    : e instanceof ApiError
                      ? e.message
                      : '注销没有成功，请再试一次。',
                  'info',
                );
              });
          },
        },
        {
          label: '取消',
          variant: 'cream',
          onClick: () => openDeviceListModal(game, onSignOutCurrent),
        },
      ],
    });
  };

  const load = async (): Promise<void> => {
    mount(body, h('p', { class: 'muted' }, '正在查询已登录设备…'));
    body.dataset.deviceList = 'loading';
    try {
      const res = await game.account.listDevices();
      if (!alive || !document.body.contains(body)) return;
      body.dataset.deviceList = 'ready';
      if (!res.devices.length) {
        mount(body, h('p', { class: 'muted' }, '当前没有在线设备记录。'));
        return;
      }
      mount(
        body,
        h(
          'div',
          { class: 'device-list' },
          h('p', { class: 'muted small' }, '同一账号允许多个设备同时登录并游玩不同角色。可在这里查看所有在线设备或单独注销。'),
          ...res.devices.map((d) =>
            h(
              'div',
              { class: 'profile-row device-row', 'data-device-id': d.deviceId, 'data-device-current': d.current ? 'true' : 'false' },
              h(
                'div',
                { class: 'profile-row-info' },
                h(
                  'div',
                  { class: 'row wrap' },
                  h('b', null, d.deviceLabel),
                  d.current ? h('span', { class: 'chip' }, '当前设备') : null,
                  h(
                    'span',
                    { class: `chip${d.active ? ' chip-active' : ' chip-idle'}`, 'data-device-active': d.active ? 'true' : 'false' },
                    d.active ? '活跃' : '空闲',
                  ),
                  d.remember ? h('span', { class: 'chip' }, '记住登录 30 天') : null,
                ),
                h(
                  'div',
                  { class: 'muted small' },
                  `最近活动 ${formatTime(new Date(d.lastSeenAt).getTime())}`,
                  d.activeCharacters.length
                    ? ` · 正在游玩：${d.activeCharacters.map((c) => c.nickname).join('、')}`
                    : ' · 角色选择页',
                ),
              ),
              candyBtn(
                '注销',
                d.current ? 'pink' : 'cream',
                () => {
                  if (d.current) {
                    listModal?.close();
                    onSignOutCurrent();
                  } else {
                    listModal?.close();
                    revokeRemote(d);
                  }
                },
                { class: 'btn-sm', 'aria-label': `注销 ${d.deviceLabel}` },
              ),
            ),
          ),
        ),
      );
    } catch (e) {
      if (!alive || !document.body.contains(body)) return;
      body.dataset.deviceList = 'error';
      mount(
        body,
        h(
          'p',
          { class: 'muted', role: 'alert' },
          e instanceof NetworkError ? '现在连不上服务器，暂时看不到其他在线设备。' : e instanceof ApiError ? e.message : '加载设备列表失败。',
        ),
      );
    }
  };

  listModal = openModal({
    title: '📱 已登录设备列表',
    content: body,
    actions: [
      { label: '刷新', variant: 'cream', keepOpen: true, onClick: () => void load() },
      { label: '关闭', variant: 'pink' },
    ],
    onClose: () => {
      alive = false;
    },
  });
  void load();
}
