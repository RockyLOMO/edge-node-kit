import { openFixture } from '../helpers/play';
import { readModel } from '../../../src/storage/save/playSession';
import { homeStarterPlacement, resolveSpeechPreferences } from '../../../src/core/save/default';
import { describe, expect, it } from 'vitest';
import { apply, freshSave, loadContent, NOW, photoFixture, reload, snapshot } from '../../helpers';
import { applyAction } from '../../../src/core/rules';
import { RuleError, type Action, type RuleContext, type SaveData, SLOTS } from '../../../src/core/types';
import { Rng } from '../../../src/core/rng';
import { HOME_MAX_COL, HOME_MIN_COL, canPlace } from '../../../src/core/home/room';
import { fashionMatch } from '../../../src/core/education/progress';

const content = loadContent();

function tryApply(save: ReturnType<typeof freshSave>, action: Action) {
  const ctx: RuleContext = { now: NOW, journal: [] };
  try {
    applyAction(save, action, content, ctx);
    return { ok: true, journal: ctx.journal, error: null };
  } catch (e) {
    return { ok: false, journal: ctx.journal, error: e as RuleError };
  }
}

describe('新建角色', () => {
  it('建号赠送 60 星星币、免费基础衣服家具宠物，并带着新手故事', () => {
    const save = freshSave(content);
    expect(save.inventory.coins).toBe(60);
    expect(save.inventory.stars).toBe(0);
    for (const item of content.raw.items.items.filter((i) => i.price === 0)) {
      expect(save.inventory.ownedItems, item.id).toContain(item.id);
    }
    expect(save.inventory.ownedItems).not.toContain('dress_aurora');
    expect(save.inventory.recipes.sort()).toEqual(['cake', 'cupcake', 'macaron', 'milktea']);
    expect(save.pet.kind).toBe('rabbit');
    expect(save.quests.map((q) => q.templateId)).toEqual(['story_new_home']);
    expect(save.progress.milestones).toEqual(['newcomer']);
    const home = save.rooms.find((r) => r.roomId === 'char_test:home')!;
    expect(home.furniture).toHaveLength(20);
    expect(home.furniture.map(f => f.furnitureId)).toEqual(expect.arrayContaining(['tv_console', 'sofa', 'rug', 'table', 'toy_tunnel']));
    expect(save.inventory.furniture.map(f => f.furnitureId)).toEqual(expect.arrayContaining(['bed', 'lamp', 'rug', 'table']));
    for (const p of home.furniture) {
      expect(canPlace(content.furniture, home.furniture, content.furniture.get(p.furnitureId)!, p.x, p.y, p.rotation, p.instanceId, { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL }), p.furnitureId).toBe(true);
    }
    expect(save.settings.restMinutes).toBe(15);
    expect(save.settings.curriculum).toBe('both');
    expect(save.profile.revision).toBe(1);
  });

  it('昵称会被清理：控制字符和尖括号去掉，超长截断', () => {
    const save = freshSave(content, 'c1', { nickname: '  <b>小莓</b>\u0000' + '名字'.repeat(7) + ' ' });
    // 去掉控制字符和 < >、去掉首尾空白后最多保留 12 个字
    expect(save.profile.nickname).toBe('b小莓/b' + '名字'.repeat(3) + '名');
    expect(save.profile.nickname).toHaveLength(12);
    const empty = freshSave(content, 'c2', { nickname: '   ' });
    expect(empty.profile.nickname).toBe('苏小莓');
  });
});

describe('购买：原子提交，不允许负数', () => {
  it('余额不足时拒绝，存档一个字节都不变', () => {
    const save = freshSave(content);
    const before = snapshot(save);
    const res = tryApply(save, { type: 'buy', kind: 'item', id: 'dress_cloud_rainbow' });
    expect(res.ok).toBe(false);
    expect(res.error!.code).toBe('INSUFFICIENT');
    expect(snapshot(save)).toBe(before);
  });

  it('买不起最便宜的东西时也拒绝，余额保持 0', () => {
    const save = freshSave(content);
    save.inventory.coins = 0;
    const res = tryApply(save, { type: 'buy', kind: 'furniture', id: 'teaset' });
    expect(res.error!.code).toBe('INSUFFICIENT');
    expect(save.inventory.coins).toBe(0);
  });

  it('成功购买：扣钱、发货、记录指标一次完成', () => {
    const save = freshSave(content);
    const res = tryApply(save, { type: 'buy', kind: 'item', id: 'dress_purple' });
    expect(res.ok).toBe(true);
    expect(save.inventory.coins).toBe(45);
    expect(save.inventory.ownedItems).toContain('dress_purple');
    expect(save.progress.metrics.bought).toBe(1);
    expect(res.journal).toContainEqual({ kind: 'purchase', id: 'dress_purple', price: 15 });
  });

  it('已拥有的不重复收费；未知商品被拒绝', () => {
    const save = freshSave(content);
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'dress_pink' }).error!.code).toBe('ALREADY_OWNED');
    save.inventory.ownedItems.push('dress_purple');
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'dress_purple' }).error!.code).toBe('ALREADY_OWNED');
    expect(save.inventory.coins).toBe(60);
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'nope' }).error!.code).toBe('UNKNOWN_ITEM');
    expect(tryApply(save, { type: 'buy', kind: 'furniture', id: 'nope' }).error!.code).toBe('UNKNOWN_ITEM');
    save.inventory.coins = 25;
    expect(tryApply(save, { type: 'buy', kind: 'theme', id: 'starry' }).error!.code).toBe('INSUFFICIENT'); // 50 币 > 25 币
    save.inventory.coins = 60;
    expect(tryApply(save, { type: 'buy', kind: 'theme', id: 'starry' }).ok).toBe(true);
    expect(save.inventory.coins).toBe(10);
    expect(save.inventory.ownedThemes).toContain('starry');
  });

  it('买到的家具先在收纳箱里，不自动出现', () => {
    const save = freshSave(content);
    apply(save, { type: 'buy', kind: 'furniture', id: 'wallshelf' }, content);
    const inst = save.inventory.furniture.find((f) => f.furnitureId === 'wallshelf')!;
    expect(inst).toBeTruthy();
    expect(save.rooms.every((r) => !r.furniture.some((p) => p.instanceId === inst.instanceId))).toBe(true);
    // 同一件家具只拥有一个实例：买过之后不能重复收费，之后随意摆放 / 收纳
    save.inventory.coins = 100;
    expect(tryApply(save, { type: 'buy', kind: 'furniture', id: 'wallshelf' }).error!.code).toBe('ALREADY_OWNED');
    expect(save.inventory.coins).toBe(100);
    expect(save.inventory.furniture.filter((f) => f.furnitureId === 'wallshelf')).toHaveLength(1);
  });
});

describe('换装', () => {
  it('只能穿已拥有的物品；失败时造型不变', () => {
    const save = freshSave(content);
    const before = snapshot(save);
    expect(tryApply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_aurora' } }).error!.code).toBe('NOT_OWNED');
    expect(tryApply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'crown_gold' } }).error!.code).toBe('UNKNOWN_ITEM');
    expect(tryApply(save, { type: 'setOutfit', subject: 'nobody', outfit: save.profile.outfit }).error!.code).toBe('UNKNOWN_NPC');
    expect(snapshot(save)).toBe(before);
  });

  it('自由换装没有任务限制，也不发奖励；访客造型分开保存', () => {
    const save = freshSave(content);
    const journal = apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_blue', wings: 'wings_pink' } }, content);
    expect(save.profile.outfit.dress).toBe('dress_blue');
    expect(save.inventory.coins).toBe(60);
    expect(journal.filter((j) => j.kind === 'reward')).toEqual([]);
    expect(save.progress.metrics.dressChanges).toBe(2);

    apply(save, { type: 'setOutfit', subject: 'kitty', outfit: { ...content.npcs.get('kitty')!.look.outfit, dress: 'dress_yellow' } }, content);
    expect(save.npcs.outfits.kitty.dress).toBe('dress_yellow');
    expect(save.profile.outfit.dress).toBe('dress_blue');
    expect(content.npcs.get('kitty')!.look.outfit.dress).toBe('dress_blue'); // 内容定义没被改动
  });

  it('时装秀按身上命中的主题标签计数（每个槽位算一个）', () => {
    const save = freshSave(content);
    const theme = content.fashionTheme('starry')!; // blue, purple, star, night, gold
    const look = { appearance: save.profile.appearance, outfit: { ...save.profile.outfit, dress: 'dress_blue', eyeshadow: 'eyes_purple', hairColor: 'hairc_pink', crown: 'crown_none' } };
    expect(fashionMatch(look, theme, content).count).toBe(2); // 裙子 + 眼影；粉色头发不算
    look.outfit.crown = 'crown_gold';
    expect(fashionMatch(look, theme, content).count).toBe(3); // 金色皇冠也算
    expect(fashionMatch(look, content.fashionTheme('forest')!, content).count).toBe(0);
  });
});

describe('奖励幂等与防刷', () => {
  it('同一个订单号重复提交只发一次奖励', () => {
    const save = freshSave(content);
    apply(save, { type: 'orderServed', orderId: 'dup-1', source: 'walkin', recipe: 'cake', toppings: [] }, content);
    const coins = save.inventory.coins;
    const stars = save.inventory.stars;
    apply(save, { type: 'orderServed', orderId: 'dup-1', source: 'walkin', recipe: 'cake', toppings: [] }, content);
    apply(save, { type: 'orderServed', orderId: 'dup-1', source: 'walkin', recipe: 'cake', toppings: [] }, content);
    expect(save.inventory.coins).toBe(coins);
    expect(save.inventory.stars).toBe(stars);
    expect(coins).toBeGreaterThanOrEqual(65);
    expect(coins).toBeLessThanOrEqual(68);
  });

  it('宠物同一个动作反复点，只发一次奖励；亲密度只增不减', () => {
    const save = freshSave(content);
    apply(save, { type: 'petAction', action: 'pet' }, content);
    expect(save.inventory.coins).toBe(62);
    for (let i = 0; i < 20; i++) apply(save, { type: 'petAction', action: 'pet' }, content);
    expect(save.inventory.coins).toBe(62);
    expect(save.pet.affinity).toBe(21);
    // 互动够了会解锁新动作；发现它最喜欢的动作会解锁洗澡
    apply(save, { type: 'petAction', action: 'feed' }, content);
    expect(save.pet.favoriteFound).toBe(true);
    expect(save.pet.unlockedActions).toEqual(expect.arrayContaining(['wash', 'brush', 'sleep']));
    expect(save.progress.stickers).toContain('st_pet_fav');
  });

  it('同一颗隐藏星星只能领一次奖励', () => {
    const save = freshSave(content);
    apply(save, { type: 'event', event: { type: 'find', discovery: 'd_town_tree' } }, content);
    // Doc 37 §12.2：发现隐藏星星只发星光币，不再递增独立 stars
    expect(save.inventory.stars).toBe(0);
    expect(save.inventory.coins).toBe(62);
    apply(save, { type: 'event', event: { type: 'find', discovery: 'd_town_tree' } }, content);
    apply(save, { type: 'event', event: { type: 'find', discovery: 'not_a_star' } }, content);
    expect(save.inventory.stars).toBe(0);
    expect(save.inventory.coins).toBe(62);
    expect(save.progress.discovered).toEqual(['d_town_tree']);
  });
});

describe('家具摆放', () => {
  it('重叠、越界、压窗户都放不下，失败时布局不变', () => {
    const save = freshSave(content);
    save.rooms[0].furniture = homeStarterPlacement(NOW);
    const home = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    const before = snapshot(save);
    // 床压到桌子
    expect(tryApply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 7, y: 2, rotation: 0, z: 0 }).error!.code).toBe('CANNOT_PLACE');
    // 越界（62 号 V3 横向列为 -15..49，宽 2 的床在 x=48 会超出右界 49）
    expect(tryApply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 48, y: 2, rotation: 0, z: 0 }).error!.code).toBe('CANNOT_PLACE');
    expect(tryApply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 3, y: -3, rotation: 0, z: 0 }).error!.code).toBe('CANNOT_PLACE');
    // 不属于这个房间
    expect(tryApply(save, { type: 'place', room: 'bakery', instanceId: 'f_bed', x: 0, y: 0, rotation: 0, z: 0 }).error!.code).toBe('CANNOT_PLACE');
    expect(tryApply(save, { type: 'place', room: 'home', instanceId: 'ghost', x: 0, y: 0, rotation: 0, z: 0 }).error!.code).toBe('UNKNOWN_ITEM');
    expect(snapshot(save)).toBe(before);
    expect(home.furniture.find((p) => p.instanceId === 'f_bed')!.x).toBe(0);
  });

  it('地毯可以垫在家具下面并四向旋转；普通家具只能镜像', () => {
    const save = freshSave(content);
    save.rooms[0].furniture = homeStarterPlacement(NOW);
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 3, y: 2, rotation: 0, z: 0 }, content);
    apply(save, { type: 'place', room: 'home', instanceId: 'f_rug', x: 0, y: 0, rotation: 1, z: 0 }, content);
    const rug = save.rooms[0].furniture.find((p) => p.instanceId === 'f_rug')!;
    expect(rug.rotation).toBe(1);
    expect(rug.x).toBe(0);
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 3, y: 2, rotation: 3, z: 2 }, content);
    const bed = save.rooms[0].furniture.find((p) => p.instanceId === 'f_bed')!;
    expect(bed.rotation).toBe(2);
    expect(bed.z).toBe(2);
    expect(save.progress.metrics.placed).toBe(3);
  });

  it('普通家具在「正面 / 镜像」之间来回翻转，镜像状态存得住、刷新后不丢', () => {
    const save = freshSave(content);
    save.rooms[0].furniture = homeStarterPlacement(NOW);
    const bedOf = (s: SaveData) => s.rooms[0].furniture.find((p) => p.instanceId === 'f_bed')!;
    // 界面上的「翻转」：0 → 2 → 0 → 2
    const flip = (s: SaveData) =>
      applyAction(
        s,
        { type: 'place', room: 'home', instanceId: 'f_bed', x: 0, y: 2, rotation: bedOf(s).rotation === 2 ? 0 : 2, z: 0 },
        content,
        { now: NOW, journal: [] },
      );
    expect(bedOf(save).rotation).toBe(0);
    flip(save);
    expect(bedOf(save).rotation).toBe(2);
    flip(save);
    expect(bedOf(save).rotation).toBe(0);
    flip(save);
    expect(bedOf(save).rotation).toBe(2);
    const reloaded = reload(save, content);
    expect(bedOf(reloaded)).toMatchObject({ rotation: 2, x: 0, y: 2 });
  });

  it('收纳后回到收纳箱，再摆出来位置由玩家决定', () => {
    const save = freshSave(content);
    save.rooms[0].furniture = homeStarterPlacement(NOW);
    apply(save, { type: 'storeFurniture', room: 'home', instanceId: 'f_table' }, content);
    const home = save.rooms[0];
    expect(home.furniture.some((p) => p.instanceId === 'f_table')).toBe(false);
    expect(save.inventory.furniture.some((f) => f.instanceId === 'f_table')).toBe(true);
    expect(tryApply(save, { type: 'storeFurniture', room: 'home', instanceId: 'f_table' }).error!.code).toBe('NOT_FOUND');
    apply(save, { type: 'place', room: 'home', instanceId: 'f_table', x: 5, y: 0, rotation: 0, z: 0 }, content);
    expect(home.furniture.find((p) => p.instanceId === 'f_table')!.y).toBe(0);
  });

  it('房间方案可以保存、恢复、删除；主题只能用已拥有的', () => {
    const save = freshSave(content);
    save.rooms[0].furniture = homeStarterPlacement(NOW);
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 3, y: 2, rotation: 0, z: 0 }, content);
    apply(save, { type: 'saveLayout', room: 'home', name: '粉色方案' }, content);
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: 0, y: 2, rotation: 0, z: 0 }, content);
    const home = save.rooms[0];
    expect(home.layouts).toHaveLength(1);
    apply(save, { type: 'applyLayout', room: 'home', layoutId: home.layouts[0].id }, content);
    expect(home.furniture.find((p) => p.instanceId === 'f_bed')!.x).toBe(3);
    apply(save, { type: 'deleteLayout', room: 'home', layoutId: home.layouts[0].id }, content);
    expect(home.layouts).toHaveLength(0);
    expect(tryApply(save, { type: 'setRoomTheme', room: 'home', themeId: 'garden' }).error!.code).toBe('NOT_OWNED');
    apply(save, { type: 'setRoomTheme', room: 'home', themeId: 'strawberry' }, content);
  });
});

describe('照片与搭配方案', () => {
  it('照片保存后进入相册并计入指标；不安全的 SVG 被拒绝', () => {
    const save = freshSave(content);
    apply(save, { type: 'savePhoto', photo: photoFixture(save, 'garden') }, content);
    expect(save.album).toHaveLength(1);
    expect(save.album[0].background).toBe('garden');
    expect(save.progress.metrics.photos).toBe(1);
    expect(save.progress.stickers).toContain('st_first_photo');
    const before = snapshot(save);
    expect(tryApply(save, { type: 'savePhoto', photo: { ...photoFixture(save), svg: '<svg onload="alert(1)"></svg>' } }).error!.code).toBe('INVALID_PHOTO');
    expect(tryApply(save, { type: 'savePhoto', photo: { ...photoFixture(save), svg: '<svg><script>x</script></svg>' } }).error!.code).toBe('INVALID_PHOTO');
    expect(tryApply(save, { type: 'savePhoto', photo: { ...photoFixture(save), background: 'nope' } }).error!.code).toBe('INVALID_PHOTO');
    expect(tryApply(save, { type: 'savePhoto', photo: { ...photoFixture(save), svg: 'x'.repeat(600_001) } }).error!.code).toBe('INVALID_PHOTO');
    expect(snapshot(save)).toBe(before);
    apply(save, { type: 'deletePhoto', photoId: save.album[0].photoId }, content);
    expect(save.album).toHaveLength(0);
  });

  it('相册到达上限时淘汰最旧的一张', () => {
    const save = freshSave(content);
    const max = content.raw.economy.maxPhotos;
    for (let i = 0; i < max + 5; i++) {
      apply(save, { type: 'savePhoto', photo: { ...photoFixture(save), photoId: `p${i}` } }, content, NOW + i);
    }
    expect(save.album).toHaveLength(max);
    expect(save.album[0].photoId).toBe('p5');
  });

  it('相册满了淘汰的仍然是最早拍的一张，不受数组顺序影响', () => {
    const save = freshSave(content);
    const max = content.raw.economy.maxPhotos;
    for (let i = 0; i < max; i++) {
      apply(save, { type: 'savePhoto', photo: { ...photoFixture(save), photoId: `p${i}` } }, content, NOW + i);
    }
    // 把顺序打乱：最早的一张排在最后（存档正常读取时会是按拍摄时间排好的）
    save.album = [save.album[max - 1], ...save.album.slice(1, max - 1), save.album[0]];
    apply(save, { type: 'savePhoto', photo: { ...photoFixture(save), photoId: 'p_new' } }, content, NOW + max);
    expect(save.album).toHaveLength(max);
    expect(save.album.some((a) => a.photoId === 'p0')).toBe(false);
    expect(save.album.some((a) => a.photoId === 'p_new')).toBe(true);
    // 重新读取后按拍摄时间排好，最新的在最后
    const id = save.profile.characterId;
    const { view } = openFixture(content, id);
    const items = save.album.map(({ photoId, characterId, sceneId, createdAt, background, expression, pose, look, subjectName, stickers }) =>
      ({ photoId, characterId, sceneId, createdAt, background, expression, pose, subjectName, stickers,
        look: { appearance: { skin: 'peach' as const, eyes: 'violet' as const }, outfit: { ...look.outfit } } }));
    const kept = readModel({ ...view, mapId: 'album', album: { items, total: items.length, nextCursor: null } }, id, 'album', 1);
    expect(kept.album.map((a) => a.photoId)).toEqual([...Array.from({ length: max - 1 }, (_, i) => `p${i + 1}`), 'p_new']);
  });

  it('把房间变成下雨 / 夜晚会分别记入「雨天场景」「夜晚场景」；改回晴天、白天不重复计数', () => {
    const save = freshSave(content);
    apply(save, { type: 'setAmbience', room: 'home', weather: 'rainy' }, content);
    expect(save.progress.metrics.rainPlayed).toBe(1);
    apply(save, { type: 'setAmbience', room: 'home', weather: 'sunny' }, content);
    expect(save.progress.metrics.rainPlayed).toBe(1);
    apply(save, { type: 'setAmbience', room: 'home', time: 'night' }, content);
    expect(save.progress.metrics.nightPlayed).toBe(1);
    apply(save, { type: 'setAmbience', room: 'home', time: 'day' }, content);
    expect(save.progress.metrics.nightPlayed).toBe(1);
    // 放回同样的天气 / 时间也会记一次：和孩子互动的次数一致，不做去重
    apply(save, { type: 'setAmbience', room: 'bakery', weather: 'rainy' }, content);
    expect(save.progress.metrics.rainPlayed).toBe(2);
    // 重新读取后仍然保留
    expect(reload(save, content).progress.metrics).toEqual(save.progress.metrics);
  });

  it('搭配方案最多 20 套，可更新、删除', () => {
    const save = freshSave(content);
    for (let i = 0; i < 20; i++) apply(save, { type: 'savePreset', name: `方案${i}`, outfit: save.profile.outfit }, content, NOW + i);
    expect(save.inventory.presets).toHaveLength(20);
    expect(tryApply(save, { type: 'savePreset', name: '多余', outfit: save.profile.outfit }).error!.code).toBe('PRESET_FULL');
    apply(save, { type: 'savePreset', presetId: save.inventory.presets[0].id, name: '改名', outfit: { ...save.profile.outfit, dress: 'dress_blue' } }, content);
    expect(save.inventory.presets[0].name).toBe('改名');
    expect(save.inventory.presets).toHaveLength(20);
    apply(save, { type: 'deletePreset', presetId: save.inventory.presets[0].id }, content);
    expect(save.inventory.presets).toHaveLength(19);
  });
});

describe('学习记录与设置', () => {
  it('三类结果分开记录，难度自适应', () => {
    const save = freshSave(content);
    for (let i = 0; i < 5; i++) apply(save, { type: 'learning', skillIds: ['math.add20'], outcome: 'independent' }, content);
    expect(save.learning.levels['math.add20']).toBe(1);
    apply(save, { type: 'learning', skillIds: ['math.add20'], outcome: 'hinted' }, content);
    expect(save.learning.levels['math.add20']).toBe(0);
    apply(save, { type: 'learning', skillIds: ['math.add20'], outcome: 'skipped' }, content);
    expect(save.learning.skills['math.add20']).toEqual({ independent: 5, hinted: 1, skipped: 1 });
  });

  it('家长设置有范围限制', () => {
    const save = freshSave(content);
    apply(save, { type: 'setSettings', patch: { restMinutes: 9999, curriculum: 'both', parentPin: '12a34', characterId: 'hack' } }, content);
    expect(save.settings.restMinutes).toBe(180);
    expect(save.settings.parentPin).toBe('1234');
    expect(save.settings.characterId).toBe('char_test');
    expect(tryApply(save, { type: 'setNickname', nickname: '新名字' }).ok).toBe(true);
    expect(save.profile.nickname).toBe('新名字');
  });

  it('只在播放时回退缺失声包，不改写角色偏好或开启已关闭的设备兜底', () => {
    const saved = { voiceEn: 'retired-voice', voiceFallback: false };
    expect(resolveSpeechPreferences(content, saved)).toEqual({ voiceEn: content.defaultVoice(), voiceFallback: false });
    expect(saved.voiceEn).toBe('retired-voice');
    for (const voiceEn of ['system', ...content.voices().map(v => v.id)]) {
      expect(resolveSpeechPreferences(content, { voiceEn })).toEqual({ voiceEn, voiceFallback: true });
    }
  });

  it('英语朗读的声音包：新角色用清单里的默认声音；只接受「设备自带」或能用的声音包；未设置时用默认语音', () => {
    const save = freshSave(content);
    const ready = content.voices();
    expect(ready.length).toBeGreaterThanOrEqual(2);
    expect(save.settings.voiceEn).toBe(content.defaultVoice());
    // 不认识的值：当作没有改这一项
    apply(save, { type: 'setSettings', patch: { voiceEn: 'no-such-voice' } }, content);
    expect(save.settings.voiceEn).toBe(content.defaultVoice());
    // 换成另一套能用的声音，保存后重新读取还在；也能换回设备自带
    const other = ready.find((v) => v.id !== save.settings.voiceEn)!;
    apply(save, { type: 'setSettings', patch: { voiceEn: other.id } }, content);
    expect(save.settings.voiceEn).toBe(other.id);
    expect(reload(save, content).settings.voiceEn).toBe(other.id);
    apply(save, { type: 'setSettings', patch: { voiceEn: 'system' } }, content);
    expect(reload(save, content).settings.voiceEn).toBe('system');
    expect(resolveSpeechPreferences(content, {}).voiceEn).toBe(content.defaultVoice());
  });

  it('系统语音兜底：新角色默认开启；关掉后保存、重新读取还在；非布尔值当作没有改', () => {
    const save = freshSave(content);
    expect(save.settings.voiceFallback).toBe(true);
    apply(save, { type: 'setSettings', patch: { voiceFallback: false } }, content);
    expect(reload(save, content).settings.voiceFallback).toBe(false);
    apply(save, { type: 'setSettings', patch: { voiceFallback: 'no' as never } }, content);
    expect(save.settings.voiceFallback).toBe(false);
    expect(resolveSpeechPreferences(content, {}).voiceFallback).toBe(true);
  });
});

describe('随机动作模糊测试', () => {
  it('2000 步随机操作后存档不变量全部成立', () => {
    const rng = new Rng('fuzz');
    const save = freshSave(content, 'fuzz');
    save.inventory.coins = 500;
    const items = content.raw.items.items.map((i) => i.id);
    const owned = () => save.inventory.ownedItems.filter((id) => content.item(id)!.slot !== 'petAcc');
    const npcIds = [...content.npcs.keys()];
    const allIds = () => save.inventory.furniture.map((f) => f.instanceId);
    const placedIds = () => save.rooms[0].furniture.map((p) => p.instanceId);

    for (let step = 0; step < 2000; step++) {
      const roll = rng.int(0, 17);
      try {
        switch (roll) {
          case 0:
          case 1: {
            const pool = rng.chance(0.5) ? items : content.raw.items.furniture.map((f) => f.id);
            applyAction(save, { type: 'buy', kind: pool === items ? 'item' : 'furniture', id: rng.pick(pool) }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 2: {
            const ids = allIds();
            if (!ids.length) break;
            applyAction(save, { type: 'place', room: 'home', instanceId: rng.pick(ids), x: rng.int(-1, 9), y: rng.int(-1, 5), rotation: rng.int(0, 3), z: rng.int(-6, 6) }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 3: {
            const placed = placedIds();
            if (placed.length) applyAction(save, { type: 'storeFurniture', room: 'home', instanceId: rng.pick(placed) }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 4:
            applyAction(save, { type: 'petAction', action: rng.pick(['feed', 'pet', 'play', 'brush', 'wash', 'sleep']) }, content, { now: NOW + step, journal: [] });
            break;
          case 5:
            applyAction(save, { type: 'orderServed', orderId: `o${step}`, source: 'walkin', recipe: rng.pick(content.raw.recipes.recipes).id, toppings: [], math: rng.chance(0.7) ? { templateId: rng.pick(['add20', 'change', 'mul', 'share', 'count', 'add100'] as const), outcome: 'independent' } : undefined }, content, { now: NOW + step, journal: [] });
            break;
          case 6: {
            const ev = rng.pick([
              { type: 'talk', npc: rng.pick(npcIds) },
              { type: 'visit', scene: rng.pick(['town', 'home', 'salon', 'bakery', 'shop', 'album']) },
              { type: 'catwalk', theme: rng.pick(content.raw.scenes.fashionThemes).id },
              { type: 'find', discovery: rng.pick(content.raw.scenes.discoveries).id },
              { type: 'interact', key: rng.pick(['sleep', 'wake', 'light:on', 'weather:rain']) },
              { type: 'serve', scene: 'salon' },
            ] as const);
            applyAction(save, { type: 'event', event: ev }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 7: {
            const outfit: Record<string, string> = {};
            for (const slot of SLOTS) outfit[slot] = rng.pick(owned());
            applyAction(save, { type: 'setOutfit', subject: rng.chance(0.5) ? 'self' : rng.pick(npcIds), outfit: outfit as never }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 8:
            applyAction(save, { type: 'startQuest', templateId: rng.pick(content.raw.quests.templates).id, seed: `f${step}` }, content, { now: NOW + step, journal: [] });
            break;
          case 9:
            if (save.quests.length) applyAction(save, { type: 'skipQuest', questId: rng.pick(save.quests).questId }, content, { now: NOW + step, journal: [] });
            break;
          case 10:
            applyAction(save, { type: 'rotateWishes' }, content, { now: NOW + step, journal: [] });
            break;
          case 11:
            applyAction(save, { type: 'savePhoto', photo: { ...photoFixture(save, rng.pick(content.raw.scenes.photoBackgrounds).id), photoId: `p${step}` } }, content, { now: NOW + step, journal: [] });
            break;
          case 12:
            if (save.album.length) applyAction(save, { type: 'deletePhoto', photoId: rng.pick(save.album).photoId }, content, { now: NOW + step, journal: [] });
            break;
          case 13: {
            const home = save.rooms[0];
            if (rng.chance(0.5)) applyAction(save, { type: 'saveLayout', room: 'home', name: `l${step}` }, content, { now: NOW + step, journal: [] });
            else if (home.layouts.length) applyAction(save, { type: 'applyLayout', room: 'home', layoutId: rng.pick(home.layouts).id }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 14:
            applyAction(save, { type: 'setAmbience', room: 'home', time: rng.pick(['day', 'night']), weather: rng.pick(['sunny', 'rainy']) }, content, { now: NOW + step, journal: [] });
            break;
          case 15: {
            const holders = save.rooms[0].furniture.filter((p) => content.furniture.get(p.furnitureId)?.canHoldPet);
            if (holders.length) applyAction(save, { type: 'setPetSpot', spot: { kind: 'furniture', instanceId: rng.pick(holders).instanceId, relation: rng.pick(['on', 'under']) } }, content, { now: NOW + step, journal: [] });
            else applyAction(save, { type: 'setPetSpot', spot: { kind: 'floor', x: rng.next(), y: rng.next() } }, content, { now: NOW + step, journal: [] });
            break;
          }
          case 16:
            applyAction(save, { type: 'learning', skillIds: [`math.${rng.pick(['add20', 'change'] as const)}`], outcome: rng.pick(['independent', 'hinted', 'skipped']) }, content, { now: NOW + step, journal: [] });
            break;
          default:
            if (save.quests.length) applyAction(save, { type: 'skipQuestStep', questId: rng.pick(save.quests).questId }, content, { now: NOW + step, journal: [] });
        }
      } catch (e) {
        expect(e, `step ${step}`).toBeInstanceOf(RuleError);
      }

      // ── 不变量 ──
      expect(save.inventory.coins, `coins @${step}`).toBeGreaterThanOrEqual(0);
      expect(save.inventory.stars).toBeGreaterThanOrEqual(0);
      expect(save.pet.affinity).toBeGreaterThanOrEqual(0);
      expect(save.quests.filter((q) => q.kind === 'wish' && q.status === 'active').length).toBeLessThanOrEqual(3);
      for (const q of save.quests) expect(q.status, `quest status @${step}`).toBe('active');
      for (const slot of SLOTS) {
        const item = content.item(save.profile.outfit[slot]);
        expect(item?.slot, `outfit ${slot} @${step}`).toBe(slot);
        if (item && !item.none) expect(save.inventory.ownedItems, `wearing unowned ${item.id} @${step}`).toContain(item.id);
      }
      for (const room of save.rooms) {
        const instanceIds = new Set(save.inventory.furniture.map((f) => f.instanceId));
        const bounds = room.roomId.endsWith(':home') ? { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL } : undefined;
        for (const p of room.furniture) {
          expect(instanceIds.has(p.instanceId), `placed instance exists @${step}`).toBe(true);
          const def = content.furniture.get(p.furnitureId)!;
          expect(canPlace(content.furniture, room.furniture, def, p.x, p.y, p.rotation, p.instanceId, bounds), `overlap ${p.furnitureId} @${step}`).toBe(true);
        }
        expect(room.layouts.length).toBeLessThanOrEqual(3);
      }
      expect(save.inventory.presets.length).toBeLessThanOrEqual(20);
      expect(save.album.length).toBeLessThanOrEqual(content.raw.economy.maxPhotos);
      expect(new Set(save.progress.stickers).size).toBe(save.progress.stickers.length);
      expect(save.progress.discovered.every((d) => content.raw.scenes.discoveries.some((x) => x.id === d))).toBe(true);
    }
  });
});
