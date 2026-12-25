import { describe, expect, it, vi } from 'vitest';
import { AccountManager } from '../../../src/auth/account';
import { NetworkError } from '../../../src/auth/api';
import type { Game } from '../../../src/game';

const user = { id: 'u1', username: 'alice', createdAt: '2026-12-05T00:00:00.000Z' };
const session = { user, deviceId: 'dev_1', expiresAt: '2026-12-06T00:00:00.000Z', remember: false };

function fixture() {
  const pump = { freeze: vi.fn(), reauthorize: vi.fn(), flush: vi.fn().mockResolvedValue(true) };
  const game = { base: 'http://x/', discardProfile: vi.fn(), play: { pump, pending: false }, hasProfile: false };
  const account = new AccountManager(game as unknown as Game);
  const api = { session: vi.fn().mockResolvedValue({ session }), login: vi.fn(), register: vi.fn(), logout: vi.fn(),
    takeover: vi.fn(), revokeDevice: vi.fn() };
  Object.assign(account.api, api);
  return { account, api, game, pump };
}

describe('账号只依赖服务端会话', () => {
  it('冷启动失败不恢复缓存身份，恢复可达性也不会替用户登录', async () => {
    const { account, api } = fixture();
    api.session.mockRejectedValueOnce(new NetworkError());
    const update = vi.fn();
    account.subscribe(update);
    await account.restore();
    expect(account.ready).toBe(false);
    expect(account.serverUnreachable).toBe(true);
    expect(account.user).toBeNull();
    expect(await account.probeServer()).toBe(true);
    expect(account.serverUnreachable).toBe(false);
    expect(account.ready).toBe(false);
    expect(update).toHaveBeenCalledTimes(2);
  });
  it('当前页联网打开后允许断网续玩，网络失败和无会话两种结果分开处理', async () => {
    const { account, api, game, pump } = fixture();
    await account.restore();
    expect(account.user).toEqual(user);
    expect(account.canSync).toBe(true);
    game.hasProfile = true;
    api.session.mockRejectedValueOnce(new NetworkError());
    expect(await account.checkSession()).toBe(false);
    expect(account.status).toBe('offline');
    expect(account.ready).toBe(true);
    expect(account.canSync).toBe(false);
    expect(game.discardProfile).not.toHaveBeenCalled();
    expect(await account.checkSession()).toBe(true);
    api.session.mockResolvedValue({ session: null, revoked: false });
    expect(await account.checkSession()).toBe(false);
    expect(account.status).toBe('expired');
    expect(pump.freeze).toHaveBeenCalledWith('expired');
    api.login.mockResolvedValue({ status: 'ok', session });
    await account.signIn('alice', 'test', true);
    expect(game.discardProfile).not.toHaveBeenCalled();
    expect(pump.reauthorize).toHaveBeenCalledTimes(2);
  });
  it('角色被接管时冻结当前页面，账号身份改变时清除当前页的数据', async () => {
    const { account, api, game, pump } = fixture();
    await account.restore();
    game.hasProfile = true;
    Object.assign(game, { save: { profile: { characterId: 'c1' } } });
    api.session.mockResolvedValueOnce({ session, characterKicked: true });
    expect(await account.checkSession()).toBe(false);
    expect(api.session).toHaveBeenCalledWith('c1');
    expect(pump.freeze).toHaveBeenCalledWith('revoked');
    api.session.mockResolvedValueOnce({ session: { ...session, user: { ...user, id: 'u2' } } });
    expect(await account.checkSession()).toBe(false);
    expect(game.discardProfile).toHaveBeenCalledOnce();
    expect(account.status).toBe('revoked');
    expect(account.user).toBeNull();
  });
  it('注册、接管、退出须由服务器确认，断网和未送达操作均不冒充成功', async () => {
    const { account, api, game } = fixture();
    api.register.mockResolvedValue({ session });
    await account.register('alice', 'test');
    expect(account.canSync).toBe(true);
    game.play.pending = true;
    await expect(account.signOut()).rejects.toMatchObject({ status: 503 });
    expect(api.logout).not.toHaveBeenCalled();
    game.play.pending = false;
    api.logout.mockRejectedValueOnce(new NetworkError());
    await expect(account.signOut()).rejects.toBeInstanceOf(NetworkError);
    expect(account.user).toEqual(user);
    await account.signOut();
    expect(account.user).toBeNull();
    expect(game.discardProfile).toHaveBeenCalledOnce();
    api.login.mockResolvedValue({ status: 'takeover_required', takeoverToken: 'one', otherDeviceLastSeenAt: null });
    expect(await account.signIn('alice', 'test', false)).toMatchObject({ status: 'takeover', takeoverToken: 'one' });
    expect(account.ready).toBe(false);
    api.takeover.mockResolvedValue({ status: 'ok', session });
    await account.takeover('one', false);
    expect(account.ready).toBe(true);
    api.revokeDevice.mockResolvedValue({ isCurrent: true });
    await account.revokeDevice('dev_1');
    expect(account.ready).toBe(false);
  });
  it('吊销与未登录分开，旧探测响应不能复活已退出账号', async () => {
    const { account, api } = fixture();
    api.session.mockResolvedValueOnce({ session: null, revoked: true });
    await account.restore();
    expect(account.status).toBe('revoked');
    api.session.mockResolvedValueOnce({ session: null, revoked: false });
    await account.restore();
    expect(account.status).toBe('signed-out');
    await account.restore();
    let release!: () => void;
    api.session.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ session }); }));
    const inFlight = account.checkSession();
    await account.signOut();
    release();
    expect(await inFlight).toBe(false);
    expect(account.ready).toBe(false);
  });
});
