/**
 * 47 号 M2 — 人物肢体、鞋袜手套、握持、缓存 key 与宠物足部。
 *
 * - resolveLimbPose 是唯一的肢体解析：手掌 = 腕 + 手指方向 × 掌长，四向 / 六类姿势 / 男女体型 / 体型预设都从同一份结果出；
 * - 真实手与物件抓握点重合（见 homePosesAndBathroom.test.ts），这里再核对左右手不随转向互换、握持层级、鞋袜叠穿；
 * - 外观 key 覆盖全部影响画面的参数；左右手装备不同时侧面额外生成「朝左」一层；
 * - 服饰数据：12 件新鞋袜手套 + 3 个免费空状态，保留已拥有的鞋，未知 ID 安全回落。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  GRIP_IDS,
  HAND_BASE,
  PALM_OFFSET,
  FOOT_BASE,
  bootShaftTubeHeight,
  HANDBAG_GRIP,
  HANDHELD_GRIP,
  renderFootArt,
  renderHandArt,
  resolveLimbPose,
  limbScaleFor,
  type GripId,
  type HandAnchor,
  type LimbPose,
} from '../../../src/renderers/actor/limbs';
import { renderCharacterSVG, renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { heldInHand, renderEquippedBagsLayers } from '../../../src/renderers/inventory/bagArt';
import { renderPetSVG } from '../../../src/renderers/actor/pets';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { FOOTPRINT_SHAPES } from '../../../src/core/scene/movement/footsteps';
import { humanActorArtKey } from '../../../src/ui/scene/actor/worldActorNode';
import { buildActorAppearanceKey } from '../../../src/ui/scene/rendering/svgCache';
import { DEFAULT_OUTFIT, normalizeOutfit } from '../../../src/core/save/default';
import { SLOTS } from '../../../src/core/types';
import { WARDROBE_CATS } from '../../../src/ui/actor/wardrobeCatalogView';
import { buildWardrobePanelConfig } from '../../../src/activities/bedroom/wardrobe';
import { freshSave, loadContent, reload } from '../../helpers';

const content = loadContent();
const BASE = {
  appearance: { skin: 'peach' as const, eyes: 'violet' as const, bodyType: 'girl' as const },
  outfit: { ...DEFAULT_OUTFIT },
};
const look = (over: Partial<Record<string, string>> = {}, bodyType: 'girl' | 'boy' = 'girl') => ({
  appearance: { ...BASE.appearance, bodyType },
  outfit: { ...BASE.outfit, ...over },
});
const BAG = {
  instanceId: 'bag_t1',
  defId: 'carry.handbag.small' as const,
  skinId: 'bag_heart',
  ownerId: 'char_test',
  location: { kind: 'equipped' as const, slot: 'left_hand' as const },
};

function handOf(svg: string, side: 'left' | 'right'): { x: number; y: number; angle: number; sx: number; sy: number; grip: string } | null {
  const m = svg.match(new RegExp(`class="layer-hand" data-hand="${side}" data-grip="(\\w+)"[^>]*transform="translate\\(([-\\d.]+) ([-\\d.]+)\\) rotate\\(([-\\d.]+)\\) scale\\(([-\\d.]+) ([-\\d.]+)\\)"`));
  if (!m) return null;
  return { grip: m[1]!, x: Number(m[2]), y: Number(m[3]), angle: Number(m[4]), sx: Number(m[5]), sy: Number(m[6]) };
}

/** 从真正画出来的手反算掌心 */
function drawnPalm(svg: string, side: 'left' | 'right'): { x: number; y: number } | null {
  const h = handOf(svg, side);
  if (!h) return null;
  const rad = (h.angle * Math.PI) / 180;
  return { x: h.x - Math.sin(rad) * PALM_OFFSET * h.sy, y: h.y + Math.cos(rad) * PALM_OFFSET * h.sy };
}

function itemPoint(svg: string, cls: string): { x: number; y: number } | null {
  const m = svg.match(new RegExp(`class="${cls}"[^>]*?transform="translate\\(([-\\d.]+) ([-\\d.]+)\\)`));
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

describe('47 M2 — resolveLimbPose：唯一的肢体解析', () => {
  const FACINGS = ['down', 'up', 'left', 'right'] as const;
  const POSES = ['stand', 'wave', 'twirl', 'jump', 'sit'] as const;

  it.each(FACINGS)('朝向 %s：掌心 = 腕 + 手指方向 × 掌长，腕就是手臂路径的终点', (facing) => {
    for (const bodyType of ['girl', 'boy'] as const) {
      for (const pose of POSES) {
        for (const floorSit of [false, true]) {
          const limb = resolveLimbPose({ facing, pose, floorSit, bodyType });
          for (const side of ['left', 'right'] as const) {
            const h: HandAnchor = limb.hands[side];
            expect(h.arm.wrist, `${facing}/${bodyType}/${pose}/${floorSit}/${side}`).toEqual(h.wrist);
            const len = Math.hypot(h.arm.dir.x, h.arm.dir.y);
            expect(len).toBeCloseTo(1, 5);
            const palm = { x: h.wrist.x + h.arm.dir.x * PALM_OFFSET * limb.limbScale, y: h.wrist.y + h.arm.dir.y * PALM_OFFSET * limb.limbScale };
            expect(h.palm.x).toBeCloseTo(palm.x, 6);
            expect(h.palm.y).toBeCloseTo(palm.y, 6);
            // 腕在肩的外侧下方，手不会穿进身体或飘到画布外
            expect(h.wrist.x).toBeGreaterThan(40);
            expect(h.wrist.x).toBeLessThan(280);
            expect(h.wrist.y).toBeGreaterThan(120);
            expect(h.palm.y).toBeLessThan(330);
          }
        }
      }
    }
  });

  it('解剖左右手不随转向互换：正面右手在画布左，背面右手在画布右，侧面近侧手随朝向', () => {
    const front = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' });
    expect(front.hands.right.slot).toBe('canvasLeft');
    expect(front.hands.left.slot).toBe('canvasRight');
    const back = resolveLimbPose({ facing: 'up', pose: 'stand', bodyType: 'girl' });
    expect(back.hands.left.slot).toBe('canvasLeft');
    expect(back.hands.right.slot).toBe('canvasRight');
    const right = resolveLimbPose({ facing: 'right', pose: 'stand', bodyType: 'girl' });
    expect(right.hands.right.slot).toBe('near');
    expect(right.hands.left.layer).toBe('back');
    const left = resolveLimbPose({ facing: 'left', pose: 'stand', bodyType: 'girl' });
    expect(left.hands.left.slot).toBe('near');
    expect(left.hands.right.layer).toBe('back');
    // 脚同理：正面画布左是右脚
    expect(front.feet.right.slot).toBe('canvasLeft');
    expect(back.feet.left.slot).toBe('canvasLeft');
  });

  it('挂点跟着真实身形走：男女站姿的手腕就是各自手臂路径的终点，不再共用一张通用挂点表', () => {
    const girl = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' });
    const boy = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'boy' });
    for(const {arms,hands} of [girl,boy]){
      expect(arms.a.d.endsWith(`L${hands.right.wrist.x} ${hands.right.wrist.y}`)).toBe(true);
      const spread = arms.a.bodyType === 'girl';
      const reach = arms.a.shoulder.x - hands.right.wrist.x;
      expect(reach).toBeGreaterThan(spread ? 28 : 11);
      expect(reach).toBeLessThan(spread ? 30 : 12);
      expect(hands.left.wrist.x + hands.right.wrist.x).toBeCloseTo(320, 6);
      expect(hands.right.angle).toBeGreaterThan(spread ? 40 : 2);
      expect(hands.right.angle).toBeLessThan(spread ? 46 : 5);
      expect(hands.left.angle).toBeCloseTo(-hands.right.angle, 6);
    }
    expect(boy.hands.right.wrist.y).toBeGreaterThan(girl.hands.right.wrist.y);
  });

  it('六类姿势原行为保留：站 / 坐 / 盘坐 / 跳 / 招手 / 转圈的掌心各不相同', () => {
    const at = (pose: (typeof POSES)[number], floorSit = false, side: 'left' | 'right' = 'right') =>
      resolveLimbPose({ facing: 'down', pose, floorSit, bodyType: 'girl' }).hands[side].palm;
    expect(at('sit').y).toBeLessThan(at('stand').y);
    expect(at('sit', true).y).toBeGreaterThan(at('sit').y);
    expect(at('jump').y).toBeLessThan(at('stand').y);
    const wave = resolveLimbPose({ facing: 'down', pose: 'wave', bodyType: 'girl' });
    expect(wave.hands.left.palm.y).toBeLessThan(wave.hands.right.palm.y); // 招手的是解剖左手
    const twirl = resolveLimbPose({ facing: 'down', pose: 'twirl', bodyType: 'girl' });
    expect(twirl.hands.left.palm.x).toBeGreaterThan(twirl.hands.right.palm.x);
    expect(twirl.hands.left.palm.x - twirl.hands.right.palm.x).toBeGreaterThan(150); // 双臂张开
  });

  it('拇指朝身体中线（正 / 背面），侧面近侧手拇指朝前', () => {
    for (const facing of ['down', 'up'] as const) {
      const limb = resolveLimbPose({ facing, pose: 'stand', bodyType: 'girl' });
      const localX = Math.cos((Math.atan2(-limb.arms.a.dir.x, limb.arms.a.dir.y) * Math.PI) / 180);
      // 画布左手的本地 +X 朝画布右（身体中线）时不翻转
      expect(limb.hands[limb.arms.a === limb.hands.left.arm ? 'left' : 'right'].thumb).toBe(localX * (160 - limb.arms.a.wrist.x) >= 0 ? 1 : -1);
    }
    const side = resolveLimbPose({ facing: 'right', pose: 'stand', bodyType: 'girl' });
    expect(side.hands.right.thumb).toBe(1);
  });

  it('肢体比例随体型缩放：儿童更小、成人更大，默认身形为 1', () => {
    expect(limbScaleFor(undefined)).toBe(1);
    expect(limbScaleFor('young_girl')).toBeLessThan(1);
    expect(limbScaleFor('young_boy')).toBe(limbScaleFor('young_girl'));
    expect(limbScaleFor('adult_man')).toBeGreaterThan(1.1);
    expect(limbScaleFor('adult_woman')).toBeGreaterThan(1);
    for (const p of ['adult_man', 'adult_woman', 'young_man', 'young_woman', 'young_boy', 'young_girl'] as const) {
      expect(limbScaleFor(p)).toBeGreaterThanOrEqual(0.72);
      expect(limbScaleFor(p)).toBeLessThanOrEqual(1.22);
    }
    const kid = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl', bodyProfile: 'young_girl' });
    const adult = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl', bodyProfile: 'adult_woman' });
    const reach = (l: LimbPose): number => l.hands.right.palm.y - l.hands.right.wrist.y;
    expect(reach(kid)).toBeLessThan(reach(adult));
  });

  it('尺寸基准在方案给出的范围内', () => {
    expect(HAND_BASE.palmW).toBeGreaterThanOrEqual(15);
    expect(HAND_BASE.palmW).toBeLessThanOrEqual(20);
    expect(FOOT_BASE.length).toBeGreaterThanOrEqual(28);
    expect(FOOT_BASE.length).toBeLessThanOrEqual(36);
    expect(FOOT_BASE.width).toBeGreaterThanOrEqual(20);
    expect(FOOT_BASE.width).toBeLessThanOrEqual(26);
  });

  it('道具抓握：推车双手落在真实车把上，篮子只占用解剖右手', () => {
    const cart = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl', prop: 'cart' });
    expect(cart.hands.right.palm.x).toBeGreaterThanOrEqual(120);
    expect(cart.hands.left.palm.x).toBeLessThanOrEqual(200);
    expect(cart.hands.left.palm.x+cart.hands.right.palm.x).toBeCloseTo(320);
    const basket = resolveLimbPose({ facing:'down',pose:'stand',bodyType:'girl',prop:'basket' });
    const back = resolveLimbPose({ facing:'up',pose:'stand',bodyType:'girl',prop:'basket' });
    expect(basket.hands.right.palm.x).toBeLessThan(103);
    expect(back.hands.right.palm.x).toBeCloseTo(320-basket.hands.right.palm.x);
    expect(back.hands.left.palm).toEqual(resolveLimbPose({ facing:'up',pose:'stand',bodyType:'girl' }).hands.left.palm);
  });
});

describe('47 M2 — 五指手与十种握持', () => {
  const anchor = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' }).hands.right;

  it('十种握持都有定义，并且各自能画出来', () => {
    expect(GRIP_IDS).toEqual(['relaxed', 'open', 'grip', 'handle', 'pinch', 'push', 'support', 'steering', 'point', 'hold_hand']);
    for (const grip of GRIP_IDS) {
      const art = renderHandArt({ anchor, grip, skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, glove: null, scale: 1 });
      expect(art.back.length, grip).toBeGreaterThan(100);
      expect(art.back).toContain(`data-grip="${grip}"`);
    }
  });

  it('夹住物体的握持把手指画在物体之上；空手姿势手指与掌心同层', () => {
    const wraps: GripId[] = ['grip', 'handle', 'pinch', 'push', 'support', 'steering'];
    for (const grip of GRIP_IDS) {
      const art = renderHandArt({ anchor, grip, skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, glove: null, scale: 1 });
      if (wraps.includes(grip)) expect(art.front.length, grip).toBeGreaterThan(100);
      else expect(art.front, grip).toBe('');
    }
  });

  it('五指各不相同：四根手指长度依次是食 / 中 / 无名 / 小指，拇指在另一侧', () => {
    const art = renderHandArt({ anchor, grip: 'open', skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, glove: null, scale: 1 });
    // 四根手指 + 拇指 = 5 段胶囊（每段先描边后填充 = 10 条 path），加一个掌心
    expect(art.back.match(/<path d="M[-\d.]+ [-\d.]+L/g)).toHaveLength(10);
    expect(art.back).toContain(`scale(${anchor.thumb} 1)`);
  });

  it('手套接管颜色与袖口，五指形态随握持变化；花纹跟手套款式走', () => {
    const bare = renderHandArt({ anchor, grip: 'relaxed', skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, glove: null, scale: 1 });
    const gloved = renderHandArt({ anchor, grip: 'relaxed', skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, glove: { fill: '#F9A8D4', stroke: '#BE185D', cuff: '#FCE7F3' }, scale: 1 });
    for (const [hand, fill, stroke] of [[bare, '#FFE2CE', '#F5C2A8'], [gloved, '#F9A8D4', '#BE185D']] as const) {
      const palm = hand.back.match(/<path d="[^"]+"[^>]*>/)?.[0];
      const edge = hand.back.match(/<path data-edge="thumb"[^>]*>/)?.[0];
      expect(palm).toContain(`fill="${fill}" stroke="${stroke}"`);
      expect(edge).toContain(`fill="none" stroke="${stroke}"`);
    }
    expect(gloved.back).toContain('fill="#FCE7F3"');
    expect(bare.back).not.toContain('fill="#FCE7F3"');
    const open = renderHandArt({ anchor, grip: 'open', skin: { fill: '#F9A8D4', stroke: '#BE185D' }, glove: { fill: '#F9A8D4', stroke: '#BE185D', cuff: '#FCE7F3' }, scale: 1 });
    expect(open.back).not.toBe(gloved.back);
    const lace = renderHandArt({ anchor, grip: 'relaxed', skin: { fill: '#FCE7F3', stroke: '#C9A9B8' }, glove: { fill: '#FCE7F3', stroke: '#C9A9B8', cuff: '#FFFFFF', variant: 'lace' }, scale: 1 });
    expect(lace.back).toContain('cy="2.6"');
  });

  it('空手按姿势给自然握持：招手 / 跳跃 / 转圈张开，其余自然弯指', () => {
    expect(handOf(renderCharacterSVG(look(), content), 'right')!.grip).toBe('relaxed');
    expect(handOf(renderCharacterSVG(look(), content, { pose: 'wave' }), 'left')!.grip).toBe('open');
    expect(handOf(renderCharacterSVG(look(), content, { pose: 'jump' }), 'right')!.grip).toBe('open');
    expect(handOf(renderCharacterSVG(look(), content, { pose: 'twirl' }), 'right')!.grip).toBe('open');
    expect(handOf(renderCharacterSVG(look(), content, { pose: 'sit' }), 'right')!.grip).toBe('relaxed');
  });

  it('拿着什么就按什么握：手提包 handle、手持物 grip、推车 push、托箱 support、激光笔 / 刷子 / 扫描器 grip、递钱 pinch、摸宠物 open', () => {
    const eq = { leftHandBag: BAG, rightHandheldId: 'wand_butterfly' };
    expect(heldInHand(eq, 'left')).toBe('bag');
    expect(heldInHand(eq, 'right')).toBe('handheld');
    const svg = renderCharacterSVG(look(), content, { equippedBags: eq });
    expect(handOf(svg, 'left')!.grip).toBe('handle');
    expect(handOf(svg, 'right')!.grip).toBe('grip');
    expect(svg).toContain('data-grip="handle"');
    expect(svg).toContain('data-grip="grip"');
    expect(svg).toContain('data-bag-id="bag_t1"');
    const gripOf = (opts: Parameters<typeof renderCharacterSVG>[2], side: 'left' | 'right' = 'right'): string | undefined =>
      handOf(renderCharacterSVG(look(), content, opts), side)?.grip;
    expect(gripOf({ prop: 'cart' }, 'left')).toBe('push');
    expect(gripOf({ prop: 'trolley' })).toBe('push');
    expect(gripOf({ prop: 'box' })).toBe('support');
    expect(gripOf({ prop: 'basket' })).toBe('handle');
    expect(gripOf({ gesture: 'laser_point' }, 'left')).toBe('grip');
    expect(gripOf({ gesture: 'brush' }, 'left')).toBe('grip');
    expect(gripOf({ gesture: 'scan' })).toBe('grip');
    expect(gripOf({ gesture: 'offer_cash' })).toBe('pinch');
    expect(gripOf({ gesture: 'pat' }, 'left')).toBe('open');
    expect(gripOf({ gesture: 'cover_eyes' }, 'left')).toBe('open');
    expect(gripOf({ gesture: 'hold_box' }, 'left')).toBe('support');
    expect(gripOf({})).toBe('relaxed');
    const backBag = { ...BAG, defId: 'carry.backpack.basic' as const, skinId: 'bag_unicorn_backpack',
      location: { kind: 'equipped' as const, slot: 'back' as const } };
    const equippedBags = { backBag, rightHandheldId: 'wand_star' };
    expect(gripOf({ equippedBags })).toBe('grip');
    expect(gripOf({ equippedBags }, 'left')).toBe('relaxed');
  });

  it('物品抓握契约：手持物握点在杆身、手提包在提柄顶点', () => {
    expect(HANDHELD_GRIP).toEqual({ kind: 'grip', localGripPoint: { x: 24, y: 44 }, rotation: 0, layer: 'front', handsRequired: 1 });
    expect(HANDBAG_GRIP.kind).toBe('handle');
    expect(HANDBAG_GRIP.localGripPoint.y).toBeLessThan(14);
  });

  it('左右手不随转向互换：正面右手物在画布左，背面在画布右；侧面按朝向选近侧手', () => {
    const eq = { leftHandBag: BAG, rightHandheldId: 'wand_butterfly' };
    const front = renderCharacterSVG(look(), content, { equippedBags: eq });
    expect(itemPoint(front, 'layer-equipped-handheld')!.x).toBeLessThan(160);
    expect(itemPoint(front, 'layer-equipped-handbag')!.x).toBeGreaterThan(160);
    const back = renderCharacterSVG(look(), content, { equippedBags: eq, facing: 'up' });
    expect(itemPoint(back, 'layer-equipped-handheld')!.x).toBeGreaterThan(160);
    expect(itemPoint(back, 'layer-equipped-handbag')!.x).toBeLessThan(160);
    // 侧面：朝右时近侧是右手（魔杖画在身体之后会挡住，所以在身体之前）；朝左时右手是远侧
    const sideRight = renderCharacterSVG(look(), content, { equippedBags: eq, facing: 'right' });
    expect(sideRight.indexOf('layer-equipped-handheld')).toBeGreaterThan(sideRight.indexOf('layer-side-body'));
    const sideLeft = renderCharacterSVG(look(), content, { equippedBags: eq, facing: 'left' });
    expect(sideLeft.indexOf('layer-equipped-handheld')).toBeLessThan(sideLeft.indexOf('layer-side-body'));
    // 四向一次画好：左右手不对称时额外生成朝左的侧面，对称时不多占节点
    const four = renderCharacter4DirInner(look(), content, { equippedBags: eq });
    expect(four).toContain('dir-side dir-side-right');
    expect(four).toContain('dir-side dir-side-left');
    const same = { leftHandheldId: 'wand_star', rightHandheldId: 'wand_star' };
    expect(renderCharacter4DirInner(look(), content, { equippedBags: same })).not.toContain('dir-side-left');
    expect(renderCharacter4DirInner(look(), content, { equippedBags: {} })).not.toContain('dir-side-left');
  });

  it('朝左不消失也不倒着走：对称外观的朝右层两个朝向共用，不对称的朝左层预先镜像回朝右几何', () => {
    // 对称：只有一层侧面、不带 dir-side-own —— 朝左时各场景给 .char-flip 加 scale(-1 1) 整体镜像，CSS 不能藏它
    const symmetric = renderCharacter4DirInner(look(), content, { equippedBags: {} });
    expect(symmetric.match(/class="dir-view dir-side[^"]*"/g)).toEqual(['class="dir-view dir-side dir-side-right"']);
    expect(symmetric).not.toContain('dir-side-own');
    // 不对称：两层都带 dir-side-own；朝左画面在画布里已经镜像过一次（近侧 = 解剖左手），
    // 所以先镜像回朝右的几何，.char-flip 再镜一次才是最终画面（不然被镜像两次，人朝右走、脚下往左）
    const asym = renderCharacter4DirInner(look(), content, { equippedBags: { leftHandBag: BAG, rightHandheldId: 'wand_butterfly' } });
    expect(asym).toContain('<g class="dir-view dir-side dir-side-right dir-side-own">');
    const leftLayer = asym.slice(asym.indexOf('<g class="dir-view dir-side dir-side-left dir-side-own">'));
    expect(leftLayer.startsWith('<g class="dir-view dir-side dir-side-left dir-side-own"><g transform="translate(320 0) scale(-1 1)">')).toBe(true);
    // CSS 只在带 dir-side-own 时按朝向隐藏：朝左藏朝右层、朝右藏朝左层（小屋 / 世界人物与商店舞台各一份）
    const css = readFileSync(new URL('../../../src/styles/base.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const hiding = [...css.matchAll(/([^{}]+)\{[^{}]*display:\s*none[^{}]*\}/g)]
      .flatMap((m) => m[1]!.split(','))
      .map((s) => s.trim())
      .filter((s) => s.includes('.dir-side-right') || s.includes('.dir-side-left'));
    expect(hiding).toHaveLength(4);
    for (const sel of hiding) expect(sel).toMatch(/^\.([\w-]+)\[data-facing="(left|right)"\] \.dir-side-own\.dir-side-(right|left)$/);
    const pairs = hiding.map((sel) => (sel.match(/data-facing="(\w+)"\] \.dir-side-own\.dir-side-(\w+)/) ?? []).slice(1).join(':'));
    expect(pairs).toEqual(['left:right', 'right:left', 'left:right', 'right:left']);
  });

  it('四向 + 背面 / 侧面：每只手都画在对应腕部，手指压在物件之上（物件在掌心层与手指层之间）', () => {
    const eq = { leftHandBag: BAG, rightHandheldId: 'wand_butterfly' };
    for (const facing of ['down', 'up', 'left', 'right'] as const) {
      const svg = renderCharacterSVG(look(), content, { equippedBags: eq, facing });
      const wand = itemPoint(svg, 'layer-equipped-handheld')!;
      const bag = itemPoint(svg, 'layer-equipped-handbag')!;
      const holders = ['left', 'right'] as const;
      expect(Math.min(...holders.map((s) => dist(drawnPalm(svg, s)!, wand))), facing).toBeLessThanOrEqual(2);
      expect(Math.min(...holders.map((s) => dist(drawnPalm(svg, s)!, bag))), facing).toBeLessThanOrEqual(2);
      // 正面：掌心层 → 物件 → 手指层
      if (facing === 'down') {
        const palmAt = svg.indexOf('class="layer-hand" data-hand="right"');
        const itemAt = svg.indexOf('class="layer-equipped-handheld"');
        const fingerAt = svg.indexOf('class="layer-hand-fingers" data-hand="right"');
        expect(palmAt).toBeLessThan(itemAt);
        expect(itemAt).toBeLessThan(fingerAt);
      }
    }
  });
});

describe('47 M2 — 足部：裸足五趾、袜、鞋与鞋袜叠穿', () => {
  const feetOf = (over: Partial<Record<string, string>>): string[] => {
    const svg = renderCharacterSVG(look(over), content, {});
    return [...svg.matchAll(/data-footwear="(\w+)"/g)].map((m) => m[1]!);
  };

  it('四种足部状态：裸足 / 仅袜 / 仅鞋 / 袜 + 鞋', () => {
    expect(feetOf({ shoes: 'shoes_none', socks: 'socks_none' })).toEqual(['bare', 'bare']);
    expect(feetOf({ shoes: 'shoes_none', socks: 'socks_white' })).toEqual(['sock', 'sock']);
    expect(feetOf({ socks: 'socks_none' })).toEqual(['shoe', 'shoe']);
    expect(feetOf({ socks: 'socks_white' })).toEqual(['sock_shoe', 'sock_shoe']);
  });

  it('裸足能辨五趾（每只脚 5 枚与脚掌连成一体的趾），袜子里看不到趾', () => {
    const bare = renderCharacterSVG(look({ shoes: 'shoes_none', socks: 'socks_none' }), content, {});
    const feet = [...bare.matchAll(/<g class="layer-foot"[^>]*data-footwear="bare"[^>]*>(.*?)<\/g>/g)].map((m) => m[1]!);
    expect(feet).toHaveLength(2);
    for (const foot of feet) expect(foot.match(/<circle cx=/g)).toHaveLength(5);
    const sock = renderCharacterSVG(look({ shoes: 'shoes_none', socks: 'socks_white' }), content, {});
    const sockFeet = [...sock.matchAll(/<g class="layer-foot"[^>]*data-footwear="sock"[^>]*>(.*?)<\/g>/g)].map((m) => m[1]!);
    expect(sockFeet).toHaveLength(2);
    for (const foot of sockFeet) expect(foot).not.toContain('<circle cx=');
  });

  it('鞋的渲染层级统一决定袜口露不露：low 露、mid 只露长袜、boot 盖住、open 透出脚', () => {
    const tubes = (svg: string): number => (svg.match(/class="layer-shoe"/g) ?? []).length;
    const sockTube = (svg: string): number => (svg.match(/<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+" rx="[\d.]+" fill="#FFFDF5"/g) ?? []).length;
    const low = renderCharacterSVG(look({ shoes: 'shoes_pink', socks: 'socks_white' }), content, {});
    expect(tubes(low)).toBe(2);
    expect(sockTube(low)).toBeGreaterThan(0);
    const boot = renderCharacterSVG(look({ shoes: 'shoes_rainboots', socks: 'socks_white' }), content, {});
    expect(boot).not.toContain('fill="#FFFDF5"'); // 靴子把袜子完全盖住
    expect(boot).toContain('data-cut="boot"');
    const midAnkle = renderCharacterSVG(look({ shoes: 'shoes_sneakers', socks: 'socks_white' }), content, {});
    expect(midAnkle).not.toContain('fill="#FFFDF5"');
    const midKnee = renderCharacterSVG(look({ shoes: 'shoes_sneakers', socks: 'socks_star' }), content, {});
    expect(midKnee).toContain('fill="#C4B5FD"');
    const sandal = renderCharacterSVG(look({ shoes: 'shoes_sandals', socks: 'socks_pink' }), content, {});
    // 凉鞋透出的是穿袜的脚：状态是袜 + 鞋，脚掌用袜子颜色画
    expect(sandal).toContain('data-footwear="sock_shoe"');
    expect(sandal).toContain('data-cut="open"');
    expect(sandal).toMatch(/class="layer-foot"[^>]*data-footwear="sock_shoe"[^>]*><circle data-joint="ankle"[^>]*fill="#F9A8D4"/);
    const sandalBare = renderCharacterSVG(look({ shoes: 'shoes_sandals', socks: 'socks_none' }), content, {});
    expect(sandalBare).toMatch(/class="layer-foot"[^>]*data-footwear="shoe"[^>]*><circle data-joint="ankle"[^>]*fill="#FFE6D5"/);
    const glass = renderCharacterSVG(look({ shoes: 'shoes_glass', socks: 'socks_none' }), content, {});
    // 水晶鞋是透明的：状态仍是「鞋」，透出来的是裸足（肤色脚掌）
    expect(glass).toContain('data-footwear="shoe"');
    expect(glass).toMatch(/class="layer-foot"[^>]*data-footwear="shoe"[^>]*><circle data-joint="ankle"[^>]*fill="#FFE6D5"/);
  });

  it('六类鞋身按视向分楦，鞋帮与鞋面共用封闭轮廓', () => {
    expect(bootShaftTubeHeight('low', 30)).toBe(0);
    expect(bootShaftTubeHeight('mid', 30)).toBe(13);
    expect(bootShaftTubeHeight('high', 30)).toBe(17);
    expect(bootShaftTubeHeight('boot', 30)).toBeGreaterThan(17);
    const shoes = ['shoes_high_canvas', 'shoes_high_basket', 'shoes_low_runner', 'shoes_mary_jane', 'shoes_ankle_boot', 'shoes_rainbow_boot'];
    const shapes = new Set<string>();
    for (const facing of ['down', 'up', 'right'] as const) {
      const anchor = resolveLimbPose({ facing, pose: 'stand', bodyType: 'girl' }).feet.right;
      for (const id of shoes) {
        const shoe = content.item(id)!;
        const { over } = renderFootArt({ anchor, state: 'shoe', skin: { fill: '#FFE2CE', stroke: '#B87866' }, shoe, scale: 1 });
        const d = over.match(new RegExp(`<path d="([^"]+Z)" fill="${shoe.color}"`))?.[1];
        expect(d, `${id} · ${facing}`).toBeTruthy();
        shapes.add(d!);
      }
    }
    expect(shapes.size).toBe(3 * shoes.length);
  });

  it('浅口鞋的鞋面位于真实脚背之上，换袜替换开口下的肤色', () => {
    for (const shoes of ['shoes_mary_jane', 'shoes_bow_flat', 'shoes_pink']) {
      const anchor = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' }).feet.right;
      const art = (sock?: string) => renderFootArt({
        anchor, state: sock ? 'sock_shoe' : 'shoe', scale: 1, skin: { fill: '#AC714E', stroke: '#774433' },
        shoe: content.item(shoes), sock: sock ? content.item(sock) : undefined,
      }).over;
      expect(art()).toMatch(/data-joint="ankle"[^>]+fill="#AC714E"/);
      expect(art('socks_pink')).toMatch(/data-joint="ankle"[^>]+fill="#F9A8D4"/);
      expect(art('socks_pink')).not.toContain('#AC714E');
    }
  });

  it('脱鞋不脱袜、脱袜不脱鞋互不影响；睡觉时视觉上脱掉鞋子但不写存档', () => {
    const save = freshSave(content);
    save.profile.outfit.shoes = 'shoes_none';
    save.profile.outfit.socks = 'socks_rainbow';
    const reloaded = reload(save, content);
    expect(reloaded.profile.outfit).toMatchObject({ shoes: 'shoes_none', socks: 'socks_rainbow', gloves: 'gloves_none' });
    const sleeping = renderCharacterSVG(look({ socks: 'socks_white' }), content, { sleeping: true });
    expect(sleeping).not.toContain('layer-shoe');
    expect(sleeping).toContain('data-footwear="sock"');
    expect(sleeping).toContain('class="layer-hand"');
  });

  it('洗澡时临时隐藏鞋袜手套，不写存档', () => {
    const bath = renderCharacterSVG(look({ socks: 'socks_star', gloves: 'gloves_magic', shoes: 'shoes_sneakers' }), content, { bathMode: true });
    expect(bath).not.toContain('layer-shoe');
    expect(bath).not.toContain('data-footwear');
    expect(bath).not.toContain('fill="#C4B5FD"');
    expect(bath).toContain('data-bath-swimwear="true"');
  });

  it('长袜沿可见小腿画：衬衫身形露出大腿时袜筒更长', () => {
    const dressKnee = renderCharacterSVG(look({ dress: 'dress_pink', shoes: 'shoes_none', socks: 'socks_rainbow' }), content, {});
    const shirtKnee = renderCharacterSVG(look({ dress: 'shirt_blue', shoes: 'shoes_none', socks: 'socks_rainbow' }), content, {});
    // 49 号 §5：腿拆成大腿 / 小腿两段，袜筒也跟着分成两段（各随自己的骨头转）；两段首尾交叠，总覆盖长度不变
    const tube = (svg: string): number =>
      [...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="([\d.]+)" rx="[\d.]+" fill="#F9A8D4"/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(tube(shirtKnee)).toBeGreaterThan(tube(dressKnee));
    // 裙装：两条小腿各一段（每段 > 20）；衬衫：大腿段 + 小腿段加起来比裙装多出两条大腿
    expect(tube(dressKnee) / 2).toBeGreaterThan(20);
    expect(tube(shirtKnee) - tube(dressKnee)).toBeGreaterThan(2 * 30);
  });

  it('背面 / 侧面 / 坐姿 / 盘坐 / 跳跃同样有脚，脚点基准不变', () => {
    for (const opts of [
      { facing: 'up' as const },
      { facing: 'right' as const },
      { pose: 'sit' as const },
      { pose: 'sit' as const, floorSit: true },
      { pose: 'jump' as const },
    ]) {
      const svg = renderCharacterSVG(look({ shoes: 'shoes_none', socks: 'socks_none' }), content, opts);
      expect([...svg.matchAll(/class="layer-foot"/g)].length).toBe(2);
    }
    const limb = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' });
    expect(limb.feet.right.sole).toEqual({ x: 141, y: 378 });
    expect(limb.feet.left.sole).toEqual({ x: 179, y: 378 });
  });

  it('renderFootArt 单脚可独立调用，输出画在小腿之下 / 之上的两部分', () => {
    const anchor = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' }).feet.right;
    const bare = renderFootArt({ anchor, state: 'bare', skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, scale: 1 });
    expect(bare.under).toContain('data-footwear="bare"');
    expect(bare.over).toBe('');
    const knee = renderFootArt({ anchor, state: 'sock', skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, sock: content.item('socks_star'), scale: 1 });
    expect(knee.over).toContain('<rect');
    const boot = renderFootArt({ anchor, state: 'shoe', skin: { fill: '#FFE2CE', stroke: '#F5C2A8' }, shoe: content.item('shoes_rainboots'), scale: 1 });
    expect(boot.over).toContain('fill="#FBBF24"');
  });
});

describe('47 M2 — 服饰数据：12 件新鞋袜手套 + 3 个空状态', () => {
  it('槽位、默认值与品类：SLOTS 增加袜子与手套，衣柜 8 页签（鞋袜同页 + 手套）', () => {
    expect(SLOTS).toContain('socks');
    expect(SLOTS).toContain('gloves');
    expect(DEFAULT_OUTFIT.socks).toBe('socks_none');
    expect(DEFAULT_OUTFIT.gloves).toBe('gloves_none');
    expect(content.categoryOf('socks')).toBe('shoes');
    expect(content.categoryOf('gloves')).toBe('gloves');
    expect(WARDROBE_CATS.map((c) => c.id)).toEqual(['dress', 'top', 'bottom', 'outerwear', 'shoes', 'gloves', 'accessory', 'bags', 'handhelds', 'makeup']);
    expect(WARDROBE_CATS.find((c) => c.id === 'shoes')?.en).toBe('Footwear');
    expect(content.raw.items.categories.find((c) => c.id === 'gloves')?.slots).toEqual(['gloves']);
    expect(content.raw.items.categories.find((c) => c.id === 'shoes')?.slots).toEqual(['shoes', 'socks']);
  });

  it('12 件新商品的 id / 价格与方案一致，全部可在精品店 Lv.1 购买', () => {
    const expected: Record<string, [string, number, 'socks' | 'gloves']> = {
      socks_white: ['white ankle socks', 3, 'socks'],
      socks_pink: ['pink socks', 4, 'socks'],
      socks_lace: ['lace socks', 6, 'socks'],
      socks_rainbow: ['rainbow knee socks', 8, 'socks'],
      socks_star: ['star socks', 8, 'socks'],
      socks_bunny: ['bunny socks', 10, 'socks'],
      gloves_white: ['white gloves', 4, 'gloves'],
      gloves_pink: ['pink gloves', 5, 'gloves'],
      gloves_lace: ['lace gloves', 8, 'gloves'],
      gloves_star: ['star gloves', 8, 'gloves'],
      gloves_winter: ['winter gloves', 10, 'gloves'],
      gloves_magic: ['magic gloves', 12, 'gloves'],
    };
    for (const [id, [en, price, slot]] of Object.entries(expected)) {
      const item = content.item(id);
      expect(item, id).toMatchObject({ en, price, slot });
      expect(item!.none, id).toBeFalsy();
      expect(item!.words.length, id).toBeGreaterThan(0);
      expect(renderItemIconSVG(item!), id).toMatch(/<(path|ellipse|rect|circle)/);
    }
    expect(Object.keys(expected)).toHaveLength(12);
  });

  it('3 个空状态免费、不可见、永远可选；不作商品 / 奖励', () => {
    for (const id of ['shoes_none', 'socks_none', 'gloves_none']) {
      const item = content.item(id);
      expect(item, id).toMatchObject({ price: 0, none: true });
    }
    for (const id of ['shoes_none', 'socks_none', 'gloves_none', 'socks_white', 'gloves_magic']) {
      expect(content.itemsInCategory('pet').some((i) => i.id === id)).toBe(false);
    }
    // 55 号新增了付费中筒袜 socks_crew_stripes 等新袜款：这里只锁“47 号的 6 款付费袜仍在且 6 款手套数量不变”
    const paidSocks = content.raw.items.items.filter((i) => i.slot === 'socks' && !i.none && i.price > 0);
    for (const id of ['socks_white', 'socks_pink', 'socks_lace', 'socks_rainbow', 'socks_star', 'socks_bunny']) {
      expect(paidSocks.some((i) => i.id === id), id).toBe(true);
    }
    expect(content.raw.items.items.filter((i) => i.slot === 'gloves' && !i.none && i.price > 0)).toHaveLength(6);
  });

  it('所有原鞋款保留（12 款），并且都有渲染层级', () => {
    const shoes = content.raw.items.items.filter((i) => i.slot === 'shoes' && !i.none);
    expect(shoes.map((i) => i.id)).toEqual(expect.arrayContaining([
      'shoes_pink', 'shoes_white', 'shoes_glass', 'shoes_ribbon', 'shoes_rainboots', 'shoes_sneakers',
      'shoes_star', 'shoes_petal', 'shoes_pearl', 'shoes_sandals', 'shoes_lavender', 'shoes_golden',
    ]));
    // 47 号原 12 款的鞋帮类型都在 47 号的取值里；55 号新增的 shoes_high_canvas 使用新的 high
    for (const shoe of shoes) {
      expect(['low', 'mid', 'boot', 'open', 'high'], shoe.id).toContain(shoe.footwearCut);
    }
  });

  it('服饰归一化时缺省槽按不穿处理，非法值安全回落，原有鞋和已拥有资产不丢', () => {
    const save = freshSave(content, 'char_doc47', { outfit: { dress: 'dress_blue', shoes: 'shoes_golden', lips: 'lips_red' } });
    save.inventory.ownedItems = [...save.inventory.ownedItems, 'shoes_golden'];
    const reloaded = reload(save, content);
    const normalized = normalizeOutfit({ shoes: reloaded.profile.outfit.shoes }, content);
    expect(normalized.unknownIds).toEqual([]);
    expect(normalized.outfit.socks).toBe('socks_none');
    expect(normalized.outfit.gloves).toBe('gloves_none');
    expect(normalized.outfit.shoes).toBe('shoes_golden');
    expect(reloaded.inventory.ownedItems).toContain('shoes_golden');
    const { outfit, unknownIds } = normalizeOutfit({ ...DEFAULT_OUTFIT, socks: 'not_a_sock', gloves: 'gloves_pink', shoes: 'shoes_golden' }, content);
    expect(outfit.socks).toBe('socks_none');
    expect(outfit.gloves).toBe('gloves_pink');
    expect(outfit.shoes).toBe('shoes_golden');
    expect(unknownIds).toEqual(['not_a_sock']);
    expect(normalizeOutfit(undefined, content).outfit).toEqual(DEFAULT_OUTFIT);
  });

  it('全部 NPC 造型仍通过内容校验（新槽位缺省按不穿）', () => {
    for (const [id, def] of content.npcs) {
      for (const slot of SLOTS) {
        // 与内容校验同一条规则：旧 NPC 造型没写可选槽位（袜子/手套/上下装/外套）时按「不穿」处理
        const isOptional = slot === 'socks' || slot === 'gloves' || slot === 'top' || slot === 'bottom' || slot === 'outerwear';
        const wanted = def.look.outfit[slot] ?? (isOptional ? `${slot}_none` : '');
        const item = content.item(wanted);
        expect(item, `${id}/${slot}`).toBeTruthy();
        expect(item!.slot, `${id}/${slot}`).toBe(slot);
      }
    }
  });

  it('衣柜面板：Footwear 页有鞋和袜，Gloves 页只有手套，空状态不出卡片', () => {
    const save = freshSave(content);
    save.inventory.ownedItems = [...save.inventory.ownedItems, 'socks_white', 'gloves_star', 'shoes_sneakers'];
    const game = { s: save, content } as never;
    const handlers = {
      onSelectCat: () => undefined, onSelectItem: () => undefined, onEquipStandardItem: () => undefined, onUnequipStandardSlot: () => undefined,
      onEquipBag: () => undefined, onUnequipBagToWardrobe: () => undefined, onSwapHand: () => undefined, onEquipHandheld: () => undefined,
      onUnequipHandheld: () => undefined, onStartGarmentDrag: () => undefined, onListenNoun: () => undefined,
    };
    const g = globalThis as unknown as { document?: unknown; Node?: unknown; SVGSVGElement?: unknown };
    const prev = { document: g.document, Node: g.Node, SVGSVGElement: g.SVGSVGElement };
    class StubNode {
      attrs = new Map<string, string>();
      style: Record<string, string> = {};
      dataset: Record<string, string> = {};
      textContent = '';
      innerHTML = '';
      children: StubNode[] = [];
      get firstElementChild(): StubNode {
        return this.children[0] ?? new StubNode();
      }
      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, String(v));
      }
      appendChild(c: StubNode): StubNode {
        this.children.push(c);
        return c;
      }
      addEventListener(): void {}
    }
    g.Node = StubNode;
    g.SVGSVGElement = StubNode;
    g.document = { documentElement: { dataset: {} }, createElement: () => new StubNode(), createElementNS: () => new StubNode(), createTextNode: () => new StubNode() };
    try {
      const ids = (activeCat: 'shoes' | 'gloves'): string[] =>
        buildWardrobePanelConfig({ game, targetId: 'builtin:wardrobe', titleEn: 'Wardrobe', titleZh: '衣柜', activeCat, worldX: 0, worldY: 0, ...handlers }).items?.map((i) => i.id) ?? [];
      // 新档自带初始鞋袜，加上这次买的小白袜和运动鞋：鞋袜同页
      const footwear = ids('shoes');
      expect(footwear.length).toBeGreaterThanOrEqual(6);
      expect(footwear).toEqual(expect.arrayContaining(['shoes_sneakers', 'socks_white']));
      expect(ids('gloves')).toEqual(['gloves_star']);
      expect(ids('shoes').concat(ids('gloves')).some((id) => id.endsWith('_none'))).toBe(false);
    } finally {
      g.document = prev.document;
      g.Node = prev.Node;
      g.SVGSVGElement = prev.SVGSVGElement;
    }
  });

  it('外观 key 覆盖袜子 / 手套 / 肤色 / 左右手物品 / 包具实例；位置不进 key', () => {
    const base = buildActorAppearanceKey({ look: look() });
    expect(base).toBe(buildActorAppearanceKey({ look: look() }));
    expect(base).not.toBe(buildActorAppearanceKey({ look: look({ socks: 'socks_star' }) }));
    expect(base).not.toBe(buildActorAppearanceKey({ look: look({ gloves: 'gloves_magic' }) }));
    expect(base).not.toBe(buildActorAppearanceKey({ look: look({}, 'boy') }));
    expect(buildActorAppearanceKey({ look: look(), sleeping: true })).not.toBe(base);
    const eq = { leftHandBag: BAG, rightHandheldId: 'wand_star' };
    const swap = { rightHandBag: BAG, leftHandheldId: 'wand_star' };
    expect(buildActorAppearanceKey({ look: look(), equippedBags: eq })).not.toBe(buildActorAppearanceKey({ look: look(), equippedBags: swap }));
    const other = { ...BAG, instanceId: 'bag_t2' };
    expect(buildActorAppearanceKey({ look: look(), equippedBags: { leftHandBag: BAG } })).not.toBe(
      buildActorAppearanceKey({ look: look(), equippedBags: { leftHandBag: other } }),
    );
    const art = { look: look({ socks: 'socks_bunny', gloves: 'gloves_winter' }), equippedBags: eq };
    const key = humanActorArtKey(art);
    expect(humanActorArtKey(art)).toBe(key);
    expect(humanActorArtKey({ ...art, look: look({ socks: 'socks_bunny', gloves: 'gloves_magic' }), equippedBags: eq })).not.toBe(key);
    expect(humanActorArtKey({ ...art, look: { ...art.look, appearance: { ...BASE.appearance, skin: 'cocoa' } } })).not.toBe(key);
  });

  it('物品层与人物渲染同源：直接调用物品层也落在解析器的掌心上', () => {
    for (const facing of ['down', 'up', 'left', 'right'] as const) {
      const limb = resolveLimbPose({ facing, pose: 'sit', bodyType: 'boy' });
      const layers = renderEquippedBagsLayers(facing, { leftHandBag: BAG, rightHandheldId: 'wand_star' }, limb.hands);
      const point = /class="layer-equipped-handheld"[^>]*?translate\(([-\d.]+) ([-\d.]+)\)/.exec(layers.frontLayer + layers.backLayer)!;
      expect(Number(point[1])).toBeCloseTo(limb.hands.right.palm.x, 6);
      expect(Number(point[2])).toBeCloseTo(limb.hands.right.palm.y, 6);
    }
  });
});

describe('47 M2 — 宠物：真实物种足部', () => {
  const pet = (kind: 'cat' | 'dog' | 'rabbit' | 'duck', opts: Parameters<typeof renderPetSVG>[2] = {}): string => {
    const def = content.petDef(kind);
    return def ? renderPetSVG(kind, def, { size: 100, ...opts }) : '';
  };

  it('兔子：身体两侧露出长后足 + 小圆前足，不画猫狗肉垫', () => {
    const front = pet('rabbit');
    expect(front).toContain('rx="9.6" ry="3.3"');
    expect(front).not.toContain('#F9A8D4"');
  });
  it('鸭：三前趾连蹼的橙色蹼足，不画猫掌', () => {
    const duck = pet('duck') + pet('duck', { facing: 'right' });
    expect(duck).toContain('#FB923C');
    expect(duck).toContain('M-7.4 2.6L-6 -2.6L-2.4 0.2L0 -3.6L2.4 0.2L6 -2.6L7.4 2.6Q0 5 -7.4 2.6Z');
    expect(duck).not.toContain('#F9A8D4"');
  });
  it('猫狗：四趾圆爪（三道趾缝），趴卧睡觉时才露出肉垫；不强行画五指', () => {
    for (const kind of ['cat', 'dog'] as const) {
      const paws = (svg: string): string[] => [...svg.matchAll(/<g class="pet-paw"[^>]*>(.*?)<\/g>/g)].map((m) => m[1]!);
      const up = paws(pet(kind));
      expect(up).toHaveLength(2);
      for (const paw of up) {
        expect(paw).toContain('<ellipse');
        expect(paw).not.toContain('#F9A8D4"'); // 站着时看不到肉垫
      }
      const asleep = paws(pet(kind, { sleeping: true }));
      expect(asleep).toHaveLength(2);
      for (const paw of asleep) expect(paw).toContain('#F9A8D4"'); // 趴卧伸出前爪时露出肉垫
    }
  });
  it('脚印尺寸与物种足部同量级', () => {
    expect(FOOTPRINT_SHAPES.cat.w).toBeLessThan(FOOTPRINT_SHAPES.dog.w);
    expect(FOOTPRINT_SHAPES.rabbit.h).toBeGreaterThan(FOOTPRINT_SHAPES.cat.h);
    expect(FOOTPRINT_SHAPES.human_shoe.h).toBeGreaterThan(FOOTPRINT_SHAPES.duck.h);
  });
});
