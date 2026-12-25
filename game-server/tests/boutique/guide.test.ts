/**
 * 70 号 T1：T1 新手引导收口服务端真实验证。
 *
 * 覆盖：
 * - 只有当前账号/当前角色在 SQLite `phone_messages` 已读的克莱尔欢迎短信能经 messageRead 推进真实 talk；
 *   未读、非本人、非欢迎引导消息都拒绝，客户端伪造 guideStepKey 不被采用，重复提交幂等；
 * - 真实成功 place / petAction 经共享进度事件与 settle 推进 story_new_home，奖励只发一次；
 * - 分支 startQuest 从已完成父模板 choiceOf 的同前缀步骤推导进度（其余默认 0），不接受任意 doneSteps。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PhoneReadResultDto,
  PhoneThreadPageDto,
} from '../../../shared/protocol.ts';
import type {
  CreateCharacterRequest,
  GetCharacterMapResult,
  OpenCharacterResult,
  PlayViewDto,
  SubmitActionsResult,
} from '../../../shared/save/playProtocol.ts';
import { createTestApp, send, sessionCookieOf, type TestApp } from '../helpers.ts';
import { buildNewCharacterBundle } from '../../src/save/newCharacter.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { ProgressIntentError } from '../../src/save/progress/errors.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { applyProgressIntent } from '../../src/save/progressIntents.ts';

const API = '/api/v1';
const PASSWORD = 'correct horse battery';
const NOW = Date.parse('2026-12-07T04:00:00.000Z');
const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

interface Player {
  cookie: string;
  opened: OpenCharacterResult;
  headers: Record<string, string>;
}

const createBody = (characterId: string): CreateCharacterRequest => ({
  characterId,
  nickname: '小莓',
  appearance: { skin: 'peach', eyes: 'violet' },
  pet: { kind: 'cat', name: '布丁' },
});

/** 纯规则用例使用与线上建角完全一致的完整角色正文，只回到「尚未接取开局故事」的起始态。 */
function liveProfile(characterId: string): AnyRecord {
  const bundle = buildNewCharacterBundle(createBody(characterId), NOW);
  const profile = bundle.profiles[0] as AnyRecord;
  profile.quests = [];
  delete profile.progress.storyFlags['started:story_new_home'];
  return profile;
}

async function newPlayer(
  app: TestApp['app'],
  username: string,
  characterId: string,
  sessionId: string,
): Promise<Player> {
  const reg = await send(app, 'POST', `${API}/auth/register`, { username, password: PASSWORD });
  expect(reg.statusCode, reg.body).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);
  const create = await send(app, 'POST', `${API}/characters`, createBody(characterId), { cookie });
  expect(create.statusCode, create.body).toBe(200);
  const openRes = await send(app, 'POST', `${API}/characters/${characterId}/open`, { sessionId }, { cookie });
  expect(openRes.statusCode, openRes.body).toBe(200);
  const opened = openRes.json<OpenCharacterResult>();
  const headers = {
    'x-play-session': sessionId,
    'x-writer-epoch': String(opened.writerEpoch),
    'x-data-epoch': String(opened.dataEpoch),
  };
  return { cookie, opened, headers };
}

async function syncAndWelcome(
  app: TestApp['app'],
  player: Player,
  characterId: string,
): Promise<{ messages: PhoneThreadPageDto['messages']; welcomeId: string }> {
  const sync = await send(app, 'POST', `${API}/saves/${characterId}/phone/sync`, {}, {
    cookie: player.cookie,
    headers: player.headers,
  });
  expect(sync.statusCode, sync.body).toBe(200);
  const thread = await send(app, 'GET', `${API}/saves/${characterId}/phone/threads/claire?limit=20`, undefined, {
    cookie: player.cookie,
  });
  expect(thread.statusCode, thread.body).toBe(200);
  const messages = thread.json<PhoneThreadPageDto>().messages;
  const welcome = messages.find((m) => m.kind === 'welcome' && m.guideStepKey === 'welcome');
  expect(welcome, '应有服务端生成的克莱尔欢迎短信').toBeTruthy();
  expect(welcome!.senderId).toBe('claire');
  return { messages, welcomeId: welcome!.id };
}

async function submit(
  app: TestApp['app'],
  player: Player,
  characterId: string,
  version: number,
  batchId: string,
  action: Record<string, unknown>,
): Promise<SubmitActionsResult> {
  const res = await send(
    app,
    'POST',
    `${API}/characters/${characterId}/actions`,
    {
      sessionId: player.opened.sessionId,
      writerEpoch: player.opened.writerEpoch,
      dataEpoch: player.opened.dataEpoch,
      version,
      batchId,
      actions: [{ opId: `${batchId}_op`, sequence: 1, mapId: 'home', dependsOn: [], action }],
    },
    { cookie: player.cookie, headers: player.headers },
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json<SubmitActionsResult>();
}

async function homeView(
  app: TestApp['app'],
  player: Player,
  characterId: string,
): Promise<PlayViewDto> {
  const res = await send(app, 'GET', `${API}/characters/${characterId}/maps/home`, undefined, {
    cookie: player.cookie,
    headers: player.headers,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GetCharacterMapResult>().view;
}

function flagsOf(view: PlayViewDto): Record<string, boolean> {
  return ((view.progress as Record<string, { storyFlags?: Record<string, boolean> }>).storyFlags ?? {}) as Record<string, boolean>;
}

function metricsOf(view: PlayViewDto): Record<string, number> {
  return ((view.progress as Record<string, { metrics?: Record<string, number> }>).metrics ?? {}) as Record<string, number>;
}

function coinsOf(view: PlayViewDto): number {
  return Number((view.inventory as Record<string, unknown>).coins ?? 0);
}

function friendshipOf(view: PlayViewDto, npcId: string): number {
  const npcs = view.npcs as { friendship?: Record<string, number> };
  return Number(npcs.friendship?.[npcId] ?? 0);
}

function activeQuestOf(view: PlayViewDto, templateId: string): Record<string, unknown> | undefined {
  return view.quests.find((q) => q.templateId === templateId && q.status === 'active');
}

describe('70 号 T1 新手引导：messageRead 只认服务端已读欢迎短信', () => {
  it('未读/跨账号/非欢迎短信拒绝；已读后用 DB guideStepKey 推进 talk，客户端伪造键无效且幂等', async () => {
    ctx = await createTestApp(WIDE, { nowMs: () => NOW });
    const alice = await newPlayer(ctx.app, 'guide_alice', 'char_guide_a', 'sess_guide_alice_a');
    const { messages, welcomeId } = await syncAndWelcome(ctx.app, alice, 'char_guide_a');
    const bankTip = messages.find((m) => m.guideStepKey === 'bank_intro');
    expect(bankTip).toBeTruthy();

    let version = alice.opened.version;

    // 未在手机侧点开阅读（DB read_at IS NULL）时，即使客户端提交正确 guideStepKey 也拒绝且不推进任务。
    const unread = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_unread', {
      type: 'messageRead',
      messageId: welcomeId,
      guideStepKey: 'welcome',
    });
    expect(unread.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid_action' });
    expect(unread.version).toBe(version);
    let view = await homeView(ctx.app, alice, 'char_guide_a');
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(0);
    expect(flagsOf(view).star_phone_welcomed).toBeUndefined();

    // 手机真实已读接口写入 DB read_at 与 guideReceipt。
    const read = await send(ctx.app, 'POST', `${API}/saves/char_guide_a/phone/messages/${welcomeId}/read`, {}, {
      cookie: alice.cookie,
      headers: alice.headers,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json<PhoneReadResultDto>().guideReceipt?.guideStepKey).toBe('welcome');

    // 故意提交伪造 guideStepKey：服务端必须只用 DB 的 welcome，并真实推进 talk claire。
    const forged = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_forged_key', {
      type: 'messageRead',
      messageId: welcomeId,
      guideStepKey: 'forged_step',
    });
    expect(forged.results[0]).toMatchObject({ status: 'applied' });
    version = forged.version;
    view = await homeView(ctx.app, alice, 'char_guide_a');
    const flags = flagsOf(view);
    expect(flags[`msg_read:${welcomeId}`]).toBe(true);
    expect(flags['guide_step:welcome']).toBe(true);
    expect(flags['guide_step:forged_step']).toBeUndefined();
    expect(flags.star_phone_welcomed).toBe(true);
    expect(friendshipOf(view, 'claire')).toBe(1);
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(1);

    // 重复提交同一已读消息：幂等返回成功，不再重复加好感或推进步骤。
    const repeat = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_repeat', {
      type: 'messageRead',
      messageId: welcomeId,
      guideStepKey: 'welcome',
    });
    expect(repeat.results[0]).toMatchObject({ status: 'applied' });
    version = repeat.version;
    view = await homeView(ctx.app, alice, 'char_guide_a');
    expect(friendshipOf(view, 'claire')).toBe(1);
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(1);

    // 同账号银行贴士未读时拒绝，不改档。
    const tipUnread = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_bank_tip_unread', {
      type: 'messageRead',
      messageId: bankTip!.id,
      guideStepKey: 'welcome',
    });
    expect(tipUnread.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid_action' });
    expect(tipUnread.version).toBe(version);

    // 银行贴士（bank_intro）真实已读后只记自己的幂等标记，不触发 talk、不推进欢迎/任务、不改经济。
    view = await homeView(ctx.app, alice, 'char_guide_a');
    const coinsBeforeTip = coinsOf(view);
    const tipRead = await send(ctx.app, 'POST', `${API}/saves/char_guide_a/phone/messages/${bankTip!.id}/read`, {}, {
      cookie: alice.cookie,
      headers: alice.headers,
    });
    expect(tipRead.statusCode, tipRead.body).toBe(200);
    expect(tipRead.json<PhoneReadResultDto>().guideReceipt?.guideStepKey).toBe('bank_intro');
    const bankGuide = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_bank_tip', {
      type: 'messageRead',
      messageId: bankTip!.id,
      guideStepKey: 'welcome',
    });
    expect(bankGuide.results[0]).toMatchObject({ status: 'applied' });
    version = bankGuide.version;
    view = await homeView(ctx.app, alice, 'char_guide_a');
    expect(flagsOf(view)[`msg_read:${bankTip!.id}`]).toBe(true);
    expect(flagsOf(view)['guide_step:bank_intro']).toBe(true);
    expect(friendshipOf(view, 'claire')).toBe(1);
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(1);
    expect(coinsOf(view)).toBe(coinsBeforeTip);

    // 重复提交同一已读银行贴士幂等成功，不重复改档。
    const bankRepeat = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_bank_tip_repeat', {
      type: 'messageRead',
      messageId: bankTip!.id,
      guideStepKey: 'forged_step',
    });
    expect(bankRepeat.results[0]).toMatchObject({ status: 'applied' });
    version = bankRepeat.version;
    view = await homeView(ctx.app, alice, 'char_guide_a');
    expect(friendshipOf(view, 'claire')).toBe(1);
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(1);
    expect(flagsOf(view)['guide_step:forged_step']).toBeUndefined();

    // 另一账号已读的欢迎短信不能拿来推进 Alice 的任务。
    const bob = await newPlayer(ctx.app, 'guide_bob', 'char_guide_b', 'sess_guide_bob_a');
    const bobWelcome = await syncAndWelcome(ctx.app, bob, 'char_guide_b');
    const bobRead = await send(ctx.app, 'POST', `${API}/saves/char_guide_b/phone/messages/${bobWelcome.welcomeId}/read`, {}, {
      cookie: bob.cookie,
      headers: bob.headers,
    });
    expect(bobRead.statusCode, bobRead.body).toBe(200);
    const crossOwner = await submit(ctx.app, alice, 'char_guide_a', version, 'b_guide_cross_owner', {
      type: 'messageRead',
      messageId: bobWelcome.welcomeId,
      guideStepKey: 'welcome',
    });
    expect(crossOwner.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid_action' });
    expect(crossOwner.version).toBe(version);
    view = await homeView(ctx.app, alice, 'char_guide_a');
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(1);
    expect(friendshipOf(view, 'claire')).toBe(1);
  });
});

describe('70 号 T1 新手引导：真实 place / pet 推进 story_new_home 与分支前缀', () => {
  it('messageRead → place → petAction 完成任务只发一次奖励；分支从已完成父模板相同步骤前缀接续', async () => {
    ctx = await createTestApp(WIDE, { nowMs: () => NOW });
    const player = await newPlayer(ctx.app, 'guide_flow', 'char_guide_flow', 'sess_guide_flow_a');
    const { welcomeId } = await syncAndWelcome(ctx.app, player, 'char_guide_flow');
    let version = player.opened.version;

    const read = await send(ctx.app, 'POST', `${API}/saves/char_guide_flow/phone/messages/${welcomeId}/read`, {}, {
      cookie: player.cookie,
      headers: player.headers,
    });
    expect(read.statusCode, read.body).toBe(200);
    const greet = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_greet', {
      type: 'messageRead',
      messageId: welcomeId,
      guideStepKey: 'welcome',
    });
    expect(greet.results[0]).toMatchObject({ status: 'applied' });
    version = greet.version;

    let view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(1);

    // 真实合法摆放：写入家具位置并只触发一次 place 进度事件/settle。
    const place = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_place', {
      type: 'place',
      room: 'home',
      instanceId: 'welcome_cloud_chair',
      x: 7,
      y: 2,
      rotation: 0,
      z: 0,
    });
    expect(place.results[0]).toMatchObject({ status: 'applied' });
    version = place.version;
    view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(metricsOf(view).placed).toBe(1);
    expect(activeQuestOf(view, 'story_new_home')?.stepIndex).toBe(2);
    const homeRoom = view.rooms?.[0] as unknown as { furniture?: Array<{ instanceId: string; x: number }> } | undefined;
    expect(homeRoom?.furniture?.find((f) => f.instanceId === 'welcome_cloud_chair')?.x).toBe(7);

    const beforePet = view;
    const content = gameContent();
    const introTemplate = content.templates.get('story_new_home');
    const rewardCoins = introTemplate?.reward?.coins as [number, number] | undefined;
    expect(rewardCoins?.[0]).toBe(rewardCoins?.[1]);
    const storyReward = Number(rewardCoins?.[0] ?? 0);
    const petReward = Number(content.economy.petFirstAction.coins);

    // 真实 petAction：触发 pet 事件并 settle 完成 story_new_home，首奖 + 故事奖励各一次。
    const pet = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_pet', {
      type: 'petAction',
      action: 'feed',
    });
    expect(pet.results[0]).toMatchObject({ status: 'applied' });
    version = pet.version;
    view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(activeQuestOf(view, 'story_new_home')).toBeUndefined();
    expect(flagsOf(view)['done:story_new_home']).toBe(true);
    expect(metricsOf(view).petActions).toBe(1);
    expect(coinsOf(view)).toBe(coinsOf(beforePet) + petReward + storyReward);
    const claimedAfterPet = (view.progress.claimedEventIds as string[]).filter((id) => id.startsWith('quest:'));
    expect(claimedAfterPet).toHaveLength(1);

    // 再次照顾宠物只正常累计互动，不会重复发首奖或故事奖励。
    const petAgain = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_pet_again', {
      type: 'petAction',
      action: 'feed',
    });
    expect(petAgain.results[0]).toMatchObject({ status: 'applied' });
    version = petAgain.version;
    view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(coinsOf(view)).toBe(coinsOf(beforePet) + petReward + storyReward);
    const claimedAfterAgain = (view.progress.claimedEventIds as string[]).filter((id) => id.startsWith('quest:'));
    expect(claimedAfterAgain).toHaveLength(1);

    // 分支接取：任意 doneSteps 不能跳过；服务端按已完成父模板的相同前缀步骤推导为 3。
    const badDoneSteps = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_branch_bad', {
      type: 'startQuest',
      templateId: 'story_new_home_dress',
      doneSteps: 1,
    });
    expect(badDoneSteps.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid_action' });
    expect(badDoneSteps.version).toBe(version);
    view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(activeQuestOf(view, 'story_new_home_dress')).toBeUndefined();

    // 前端仍携带与推导值一致的 doneSteps=3 时接受，但进度来自服务端目录推导。
    const dress = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_branch_dress', {
      type: 'startQuest',
      templateId: 'story_new_home_dress',
      doneSteps: 3,
    });
    expect(dress.results[0]).toMatchObject({ status: 'applied' });
    version = dress.version;
    view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(activeQuestOf(view, 'story_new_home_dress')?.stepIndex).toBe(3);

    // 不传 doneSteps 同样由服务端推导前缀（cook 同样跳过已与父模板相同的 3 步）。
    const cook = await submit(ctx.app, player, 'char_guide_flow', version, 'b_flow_branch_cook', {
      type: 'startQuest',
      templateId: 'story_new_home_cook',
    });
    expect(cook.results[0]).toMatchObject({ status: 'applied' });
    version = cook.version;
    view = await homeView(ctx.app, player, 'char_guide_flow');
    expect(activeQuestOf(view, 'story_new_home_cook')?.stepIndex).toBe(3);
    // 接取分支本身不发奖励。
    expect(coinsOf(view)).toBe(coinsOf(beforePet) + petReward + storyReward);
  });
});

describe('70 号 T1 startQuest 服务端目录前缀校验（纯规则）', () => {
  it('非分支模板默认从 0 开始；任意 doneSteps 或缺少已读凭据均拒绝且不改档', () => {
    const plain = liveProfile('char_guide_unit');
    expect(applyProgressIntent(plain, { type: 'startQuest', templateId: 'story_new_home' }, 'home', NOW)).toBe(true);
    const opened = (plain.quests as Array<Record<string, unknown>>).find((q) => q.templateId === 'story_new_home');
    expect(opened?.stepIndex).toBe(0);

    const branch = liveProfile('char_guide_unit_branch');
    branch.progress.storyFlags['done:story_new_home'] = true;
    expect(() =>
      applyProgressIntent(
        branch,
        { type: 'startQuest', templateId: 'story_new_home_dress', doneSteps: 1 },
        'home',
        NOW,
      ),
    ).toThrow(ProgressIntentError);
    expect(branch.quests).toEqual([]);

    const noEvidence = liveProfile('char_guide_unit_message');
    const snapshot = JSON.stringify(noEvidence);
    expect(() =>
      applyProgressIntent(
        noEvidence,
        { type: 'messageRead', messageId: 'msg_forged', guideStepKey: 'welcome' },
        'home',
        NOW,
      ),
    ).toThrow(ProgressIntentError);
    expect(JSON.stringify(noEvidence)).toBe(snapshot);
  });
});
