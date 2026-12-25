import { describe, expect, it } from 'vitest';
import {
  CELL,
  COLS,
  FLOOR_ROWS,
  ROOM_H,
  ROOM_W,
  WALL_ROWS,
  artTransform,
  canPlace,
  cellsOf,
  findFreeSpot,
  normalizeRotation,
  petAnchor,
  sizeOf,
  sortForRender,
} from '../../../src/core/home/room';
import { homeStarterPlacement } from '../../../src/core/save/default';
import { repairIllegalPlacements } from '../../../src/core/home/room';
import { adjustLevel, levelOf, recordLearning } from '../../../src/core/education/learning';
import { articleFor, makeEnglishWish, prepositionLine } from '../../../src/core/education/english';
import { addIngredient, evaluate, isFinished, newSession, progressOf, stageOf } from '../../../src/core/kitchen/cooking';
import { isSafeSvg, sanitizeSvg } from '../../../src/core/save/sanitize';
import { scopeIds, svgUid } from '../../../src/renderers/uid';
import { Rng } from '../../../src/core/rng';
import { freshSave, loadContent, NOW } from '../../helpers';

const content = loadContent();
const defs = content.furniture;
const P = (furnitureId: string, x: number, y: number, rotation = 0, instanceId = furnitureId) => ({
  instanceId,
  furnitureId,
  x,
  y,
  rotation,
  z: 0,
  state: {},
  placedAt: NOW,
});

describe('房间网格', () => {
  it('逻辑坐标固定：10 列 × (3 行墙 + 6 行地板)，每个格子 40', () => {
    expect([COLS, WALL_ROWS, FLOOR_ROWS, CELL]).toEqual([10, 3, 6, 40]);
    expect(ROOM_W).toBe(400);
    expect(ROOM_H).toBe(360);
    expect(cellsOf(defs.get('bed')!, 2, 1, 0)).toEqual(['2,1', '3,1', '2,2', '3,2', '2,3', '3,3']);
  });

  it('不出界、不重叠；地毯和家具可以叠放；墙面物品不压窗户', () => {
    const bed = defs.get('bed')!;
    expect(canPlace(defs, [], bed, 9, 3, 0)).toBe(false); // 右边出界
    expect(canPlace(defs, [], bed, 0, 4, 0)).toBe(false); // 下边出界
    expect(canPlace(defs, [], bed, 8, 3, 0)).toBe(true); // 刚好贴着右下角
    expect(canPlace(defs, [], bed, 0, -1, 0)).toBe(false); // 跑到墙上
    expect(canPlace(defs, [], bed, 0, 0, 0)).toBe(true);
    expect(canPlace(defs, [P('table', 7, 3)], bed, 6, 2, 0)).toBe(false); // 压到桌子
    expect(canPlace(defs, [P('table', 7, 3)], bed, 5, 2, 0)).toBe(true);
    expect(canPlace(defs, [P('table', 7, 3)], defs.get('rug')!, 6, 2, 0)).toBe(true); // 地毯垫在下面
    expect(canPlace(defs, [P('rug', 3, 3)], defs.get('rug')!, 2, 2, 0)).toBe(false); // 两块地毯不叠
    expect(canPlace(defs, [P('bed', 0, 0)], defs.get('painting')!, 0, -1, 0)).toBe(true); // 墙上的挂画不受地板家具影响
    expect(canPlace(defs, [], defs.get('painting')!, 4, -2, 0)).toBe(false); // 压窗户
    expect(canPlace(defs, [], defs.get('painting')!, 0, 1, 0)).toBe(false); // 挂画不能放地板
    expect(canPlace(defs, [P('painting', 0, -1)], defs.get('painting')!, 1, -1, 0)).toBe(false);
    expect(canPlace(defs, [P('bed', 0, 0)], bed, 0, 0, 0, 'bed')).toBe(true); // 移动时忽略自己
  });

  it('旋转规则与占地尺寸', () => {
    const rug = defs.get('rug')!;
    const bed = defs.get('bed')!;
    expect(normalizeRotation(rug, 3)).toBe(3);
    expect(normalizeRotation(bed, 3)).toBe(2);
    expect(normalizeRotation(bed, 1)).toBe(2);
    expect(normalizeRotation(bed, 4)).toBe(0);
    // 已经是镜像的 2 必须保持不变：存进去再读出来还是镜像，否则「翻转」按下第二次就等于没按
    expect(normalizeRotation(bed, 2)).toBe(2);
    expect(normalizeRotation(bed, 0)).toBe(0);
    expect(normalizeRotation(bed, -2)).toBe(2);
    expect(sizeOf(rug, 1)).toEqual({ w: 2, h: 3 });
    expect(sizeOf(rug, 0)).toEqual({ w: 3, h: 2 });
    expect(sizeOf(bed, 2)).toEqual({ w: 2, h: 3 });
    expect(cellsOf(rug, 8, 0, 1)).toEqual(['8,0', '9,0', '8,1', '9,1', '8,2', '9,2']);
    expect(canPlace(defs, [], rug, 8, 0, 1)).toBe(true);
    expect(canPlace(defs, [], rug, 8, 0, 0)).toBe(false);
  });

  it('绘制顺序：墙 → 地毯 → 按脚底行号', () => {
    const sorted = sortForRender(defs, [P('bed', 0, 2), P('rug', 3, 3, 0, 'rug'), P('painting', 0, -1), P('table', 7, 3), P('lamp', 9, 0)]);
    expect(sorted.map((p) => p.instanceId)).toEqual(['painting', 'rug', 'lamp', 'bed', 'table']);
    const bed = P('bed', 0, 2);
    const t = artTransform(defs.get('bed')!, bed);
    expect(t).toEqual({ x: 40 - defs.get('bed')!.artW / 2, y: 5 * CELL + WALL_ROWS * CELL - defs.get('bed')!.artH, flip: false });
    expect(artTransform(defs.get('bed')!, { ...bed, rotation: 2 }).flip).toBe(true);
  });

  it('能自动找到空位；房间全满时返回 null', () => {
    const spot = findFreeSpot(defs, homeStarterPlacement(NOW), defs.get('sofa')!);
    expect(spot).not.toBeNull();
    expect(canPlace(defs, homeStarterPlacement(NOW), defs.get('sofa')!, spot!.x, spot!.y, 0)).toBe(true);
    const packed = [];
    for (let y = 0; y < FLOOR_ROWS; y++) for (let x = 0; x < COLS; x++) packed.push(P('cushion', x, y, 0, `c${x}-${y}`));
    expect(findFreeSpot(defs, packed, defs.get('cushion')!)).toBeNull();
  });

  it('宠物落点', () => {
    const a = petAnchor(defs, P('bed', 0, 2));
    expect(a.x).toBe(40);
    expect(a.y).toBeCloseTo(5 * CELL + WALL_ROWS * CELL - 3 * CELL * 0.68);
  });

  it('存档里重叠 / 越界的家具在读取时被挪到合法位置', () => {
    const save = freshSave(content);
    const home = save.rooms[0];
    home.furniture = homeStarterPlacement(NOW);
    home.furniture[0] = { ...home.furniture[0], x: 7, y: 3 }; // 床压到桌子
    home.furniture[1] = { ...home.furniture[1], x: 12, y: 9 }; // 桌子出界
    const fixed = repairIllegalPlacements(defs, home.furniture);
    for (const p of fixed.furniture) {
      expect(canPlace(defs, fixed.furniture, defs.get(p.furnitureId)!, p.x, p.y, p.rotation, p.instanceId), p.furnitureId).toBe(true);
    }
    expect(fixed.furniture).toHaveLength(4);
  });
});

describe('自适应难度', () => {
  it('连续 5 次独立答对升一档（最高 2），靠提示完成降一档，跳过不变', () => {
    const save = freshSave(content);
    const l = save.learning;
    expect(levelOf(l, 'math.add20')).toBe(0);
    // 先有 4 次独立答对的记录
    for (let i = 0; i < 4; i++) {
      recordLearning(l, ['math.add20'], 'independent', NOW);
      adjustLevel(l, 'math.add20', 'independent');
    }
    expect(levelOf(l, 'math.add20')).toBe(0);
    // 第 5 次连续独立答对 → 升一档
    expect(adjustLevel(l, 'math.add20', 'independent')).toBe(1);
    expect(levelOf(l, 'math.add20')).toBe(1);
    for (let i = 0; i < 5; i++) adjustLevel(l, 'math.add20', 'independent');
    expect(levelOf(l, 'math.add20')).toBe(2);
    for (let i = 0; i < 5; i++) adjustLevel(l, 'math.add20', 'independent');
    expect(levelOf(l, 'math.add20')).toBe(2);
    expect(adjustLevel(l, 'math.add20', 'skipped')).toBe(2);
    expect(adjustLevel(l, 'math.add20', 'hinted')).toBe(1);
    expect(adjustLevel(l, 'math.add20', 'hinted')).toBe(0);
    expect(adjustLevel(l, 'math.add20', 'hinted')).toBe(0);
    expect(l.recent.length).toBeLessThanOrEqual(80);
  });

  it('难度档位在连续答对被打断后重新计数', () => {
    const l = freshSave(content).learning;
    for (let i = 0; i < 4; i++) adjustLevel(l, 'math.mul', 'independent');
    adjustLevel(l, 'math.mul', 'hinted');
    for (let i = 0; i < 4; i++) adjustLevel(l, 'math.mul', 'independent');
    expect(levelOf(l, 'math.mul')).toBe(0);
    adjustLevel(l, 'math.mul', 'independent');
    expect(levelOf(l, 'math.mul')).toBe(1);
  });
});

describe('英语句子', () => {
  it('冠词：元音开头用 an，复数和不可数名词不加冠词', () => {
    expect(articleFor('pink dress')).toBe('a');
    expect(articleFor('orange dress')).toBe('an');
    expect(articleFor('pink wings')).toBe('');
    expect(articleFor('pink hair')).toBe('');
    expect(articleFor('red lips')).toBe('');
    expect(articleFor('gold crown')).toBe('a');
  });

  it('生成的句子没有多余空格，关键词被标出，单词 id 可追溯', () => {
    const rng = new Rng('en');
    const targets = [
      { slot: 'dress', itemId: 'dress_orange', en: 'orange dress', zh: '蜜桃橘橘裙' },
      { slot: 'wings', itemId: 'wings_pink', en: 'pink wings', zh: '粉色精灵翅' },
    ];
    for (let i = 0; i < 200; i++) {
      const wish = makeEnglishWish(targets, rng, content);
      expect(wish.sentence).not.toMatch(/\s{2,}/);
      expect(wish.sentence).not.toMatch(/[{}]/);
      expect(wish.sentence).not.toMatch(/\ba (orange|pink wings)/);
      expect(wish.sentence).not.toMatch(/\ban pink/);
      expect(wish.parts.map((p) => p.text).join('')).toBe(wish.sentence);
      expect(wish.parts.filter((p) => p.key).map((p) => p.text)).toEqual(['orange dress', 'pink wings']);
      expect(wish.skillIds).toEqual(expect.arrayContaining(['en.word.orange', 'en.word.dress', 'en.word.pink', 'en.word.wings']));
      for (const id of wish.skillIds) expect(content.word(id.slice(8)), id).toBeTruthy();
      expect(wish.zh).toContain('蜜桃橘橘裙');
      expect(wish.zh).not.toMatch(/[{}]/);
    }
  });

  it('单件配饰也能生成；方位句带介词', () => {
    const rng = new Rng('one');
    const wish = makeEnglishWish([{ slot: 'crown', itemId: 'crown_gold', en: 'gold crown', zh: '黄金小皇冠' }], rng, content);
    expect(wish.sentence).toContain('gold crown');
    const prep = prepositionLine('rabbit', '棉花糖', 'bed', '小床', 'under', content);
    expect(prep.sentence).toBe('Put the rabbit under the bed!');
    expect(prep.zh).toBe('把棉花糖放到小床下面！');
    expect(prep.skillIds).toEqual(expect.arrayContaining(['en.word.under', 'en.word.rabbit', 'en.word.bed']));
  });
});

describe('甜品制作', () => {
  it('按配方逐步完成，多余的食材被忽略，可以撤回', () => {
    const cake = content.recipes.get('cake')!;
    const s = newSession('cake');
    expect(stageOf(s, cake)).toBe('plate');
    expect(addIngredient(s, cake, 'flour')).toBe(false); // 还没拿盘子
    s.plate = true;
    expect(stageOf(s, cake)).toBe('ingredients');
    for (const ing of cake.ingredients) for (let i = 0; i < ing.count; i++) expect(addIngredient(s, cake, ing.id)).toBe(true);
    expect(addIngredient(s, cake, 'flour')).toBe(false); // 够了就不再加
    expect(addIngredient(s, cake, 'pearl')).toBe(false); // 配方里没有
    expect(stageOf(s, cake)).toBe('process');
    s.stirred = true;
    expect(stageOf(s, cake)).toBe('process');
    s.baked = true;
    expect(stageOf(s, cake)).toBe('decorate');
    expect(isFinished(s, cake)).toBe(true);
    expect(progressOf(s, cake)).toBe(1);
    expect(evaluate(s, cake, { recipe: 'cake', toppings: ['strawberry'] }).ok).toBe(false);
    s.toppings.push('strawberry');
    expect(evaluate(s, cake, { recipe: 'cake', toppings: ['strawberry'] }).ok).toBe(true);
    expect(evaluate(s, cake, { recipe: 'juice', toppings: [] }).ok).toBe(false);
  });

  it('每道食谱都能按流程做完，进度条单调递增', () => {
    for (const def of content.raw.recipes.recipes) {
      const s = newSession(def.id);
      let last = progressOf(s, def);
      s.plate = true;
      for (const ing of def.ingredients) {
        for (let i = 0; i < ing.count; i++) {
          addIngredient(s, def, ing.id);
          const p = progressOf(s, def);
          expect(p).toBeGreaterThanOrEqual(last);
          last = p;
        }
      }
      if (def.process.includes('stir')) s.stirred = true;
      if (def.process.includes('bake')) s.baked = true;
      expect(isFinished(s, def), def.id).toBe(true);
      expect(progressOf(s, def), def.id).toBe(1);
    }
  });
});

describe('SVG 清理', () => {
  it('拒绝脚本、外链、事件属性；普通图形可以通过', () => {
    expect(isSafeSvg('<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4" fill="red"/></svg>')).toBe(true);
    expect(isSafeSvg('<svg onload="alert(1)"></svg>')).toBe(false);
    expect(isSafeSvg('<svg><script>alert(1)</script></svg>')).toBe(false);
    expect(isSafeSvg('<svg><foreignObject></foreignObject></svg>')).toBe(false);
    expect(isSafeSvg('<svg><a href="https://evil.example"><rect/></a></svg>')).toBe(false);
    expect(isSafeSvg('<svg><rect fill="url(javascript:alert(1))"/></svg>')).toBe(false);
    expect(isSafeSvg('<svg><use href="#x"/></svg>')).toBe(false);
    expect(isSafeSvg('<svg><rect fill="url(#grad)"/></svg>')).toBe(true);
    expect(isSafeSvg('')).toBe(false);
  });

  it('sanitizeSvg 去掉事件属性，危险内容直接抛错', () => {
    expect(sanitizeSvg('<svg onclick="x()"><rect ONMOUSEOVER="y()"/></svg>')).toBe('<svg><rect/></svg>');
    expect(() => sanitizeSvg('<svg><script/></svg>')).toThrow();
    expect(() => sanitizeSvg('<svg><a href="https://x.y"/></svg>')).toThrow();
    expect(() => sanitizeSvg('<svg/>', 2)).toThrow(/过大/);
  });

  it('scopeIds：给图内的 id 和引用加实例后缀，不动 data-id 等其它属性；没有 id 时原样返回', () => {
    const markup =
      '<g data-id="f_bed" aria-label="x"><defs><linearGradient id="sky" x1="0"><stop/></linearGradient><linearGradient id="sky2"><stop/></linearGradient></defs>' +
      '<rect fill="url(#sky)"/><rect fill="url(#sky2)"/><text href="#sky">a</text></g>';
    const out = scopeIds(markup, 'k1');
    expect(out).toContain('data-id="f_bed"');
    expect(out).toContain('id="sky_k1"');
    expect(out).toContain('id="sky2_k1"');
    expect(out).toContain('fill="url(#sky_k1)"');
    expect(out).toContain('fill="url(#sky2_k1)"');
    expect(out).toContain('href="#sky_k1"');
    expect(out).not.toMatch(/url\(#sky\)"|url\(#sky2\)"/);
    // 是互为前缀的两个 id，替换时不能张冠李戴
    expect(out.match(/url\(#sky_k1\)/g)).toHaveLength(1);
    expect(out.match(/url\(#sky2_k1\)/g)).toHaveLength(1);
    expect(scopeIds('<svg><rect/></svg>', 'k1')).toBe('<svg><rect/></svg>');
    const first = scopeIds(markup, svgUid());
    const second = scopeIds(markup, svgUid());
    expect(first).not.toBe(second);
  });
});
