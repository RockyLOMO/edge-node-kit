import { describe, expect, it } from 'vitest';
import type { BodyType, FacingDir, ItemDef, Look } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { GARMENT_DESIGNS, type GarmentDesignEntry } from '../../../src/renderers/actor/clothingArt';
import {
  BASE_GARMENT_SPECS,
  TWELVE_SAMPLE_IDS,
  renderGarmentLayers,
} from '../../../src/renderers/actor/clothing';
import { shoeCutOf, sockHeightOf } from '../../../src/renderers/actor/limbs';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';

const content = loadContent();

function defaultLookFor(bodyType: BodyType): Look {
  return {
    appearance: { skin: 'peach', eyes: 'violet', bodyType },
    outfit: { ...DEFAULT_OUTFIT },
  };
}

function buildLookForSample(sampleId: string, bodyType: BodyType): Look {
  const base = defaultLookFor(bodyType);
  // 第 12 款 toy_rocket 是实体手持物（handheld_toy_rocket）：服饰照默认，手持物经 equippedBags 穿在右手
  if (sampleId === 'handheld_toy_rocket') return base;
  const spec = BASE_GARMENT_SPECS[sampleId];
  const outfit = { ...base.outfit };
  if (spec.slot === 'dress') {
    outfit.dress = sampleId;
    outfit.top = EMPTY_SLOT_IDS.top;
    outfit.bottom = EMPTY_SLOT_IDS.bottom;
  } else if (spec.slot === 'top') {
    outfit.dress = EMPTY_SLOT_IDS.dress;
    outfit.top = sampleId;
    outfit.bottom = 'bottom_jeans_straight';
  } else if (spec.slot === 'bottom') {
    outfit.dress = EMPTY_SLOT_IDS.dress;
    outfit.top = 'top_plain_star';
    outfit.bottom = sampleId;
  } else if (spec.slot === 'outerwear') {
    outfit.dress = EMPTY_SLOT_IDS.dress;
    outfit.top = 'top_plain_star';
    outfit.bottom = 'bottom_jeans_straight';
    outfit.outerwear = sampleId;
  } else if (spec.slot === 'shoes') {
    outfit.shoes = sampleId;
  } else if (spec.slot === 'socks') {
    outfit.socks = sampleId;
  }
  return {
    appearance: { ...base.appearance, bodyType },
    outfit,
  };
}

describe('55 号 Phase C：12 款样板、防穿模规则与四向骨骼渲染', () => {
  const bodyTypes: BodyType[] = ['girl', 'boy'];
  const facings: FacingDir[] = ['down', 'up', 'left', 'right'];

  it('12 款先行样板 × 2 身形 × 4 朝向均输出合法 SVG 且无 NaN/undefined', () => {
    expect(TWELVE_SAMPLE_IDS).toHaveLength(12);
    for (const sampleId of TWELVE_SAMPLE_IDS) {
      for (const bodyType of bodyTypes) {
        const look = buildLookForSample(sampleId, bodyType);
        for (const facing of facings) {
          const svg =
            sampleId === 'handheld_toy_rocket'
              ? renderCharacterSVG(look, content, { facing, still: true, equippedBags: { rightHandheldId: sampleId } })
              : renderCharacterSVG(look, content, { facing, still: true });
          expect(svg).toContain('<svg');
          expect(svg).toContain('</svg>');
          expect(svg).not.toContain('NaN');
          expect(svg).not.toContain('undefined');
          if (sampleId === 'handheld_toy_rocket') {
            expect(svg, `${bodyType}/${facing}: 第 12 款样板手持火箭`).toContain('data-handheld-id="handheld_toy_rocket"');
          }
        }
      }
    }
  });

  it('穿长袖外套（outerwear_denim）时隐藏内层上衣（top_hoodie_star）袖片，只剩外套袖片', () => {
    const base = defaultLookFor('girl');
    const look: Look = {
      appearance: { ...base.appearance, bodyType: 'girl' },
      outfit: {
        ...base.outfit,
        dress: EMPTY_SLOT_IDS.dress,
        top: 'top_hoodie_star',
        bottom: 'bottom_jeans_straight',
        outerwear: 'outerwear_denim',
      },
    };
    const layers = renderGarmentLayers(look, 'front', 'u1');
    expect(layers.hideInnerSleeves).toBe(true);
    // 内层上衣的袖片整层不输出，袖片列表里只有外套那一层
    expect(layers.sleeves.map((layer) => layer.layer)).toEqual(['outer']);
    expect(layers.sleeves[0].strokes.every((stroke) => stroke.garmentId === 'outerwear_denim')).toBe(true);
    expect(layers.sleeves[0].strokes.some((stroke) => stroke.fore !== null)).toBe(true);
    expect(layers.torso).toContain('data-garment="top_hoodie_star"');
    expect(layers.outerwear).toContain('data-garment="outerwear_denim"');

    // 没有外套时长袖内搭自己输出袖片：上臂整段 + 前臂到手腕（袖口）
    const noJacket = renderGarmentLayers({ ...look, outfit: { ...look.outfit, outerwear: EMPTY_SLOT_IDS.outerwear } }, 'front', 'u1b');
    expect(noJacket.hideInnerSleeves).toBe(false);
    expect(noJacket.sleeves.map((layer) => layer.layer)).toEqual(['inner']);
    const inner = noJacket.sleeves[0].strokes;
    expect(inner.some((stroke) => stroke.upper[1] === 1 && stroke.fore?.[1] === 1)).toBe(true);
  });

  it('阔腿裤（bottom_wide_leg）tuckInBoot=false 画在靴筒外层，直筒裤塞进靴筒内层（靴筒盖住裤脚）', () => {
    const base = defaultLookFor('girl');
    const wideLook: Look = {
      appearance: { ...base.appearance, bodyType: 'girl' },
      outfit: {
        ...base.outfit,
        dress: EMPTY_SLOT_IDS.dress,
        top: 'top_plain_star',
        bottom: 'bottom_wide_leg',
        shoes: 'shoes_rainboots',
      },
    };
    const wideLayers = renderGarmentLayers(wideLook, 'front', 'u2');
    expect(wideLayers.tuckInBoot).toBe(false);
    expect(wideLayers.legwear?.overBoot).toBe(true);
    expect(wideLayers.legwear?.thigh).not.toBeNull();
    expect(wideLayers.legwear?.shin).not.toBeNull();

    const straightLook: Look = {
      ...wideLook,
      outfit: { ...wideLook.outfit, bottom: 'bottom_jeans_straight' },
    };
    const straightLayers = renderGarmentLayers(straightLook, 'front', 'u3');
    expect(straightLayers.tuckInBoot).toBe(true);
    expect(straightLayers.legwear?.overBoot).toBe(false);

    // 渲染到真实人物上：阔腿裤的连续裤筒画在 rig-foot 之后（盖住靴筒），直筒裤的画在 rig-foot 之前（塞进靴筒）
    const wideSvg = renderCharacterSVG(wideLook, content, { facing: 'down', still: true });
    const straightSvg = renderCharacterSVG(straightLook, content, { facing: 'down', still: true });
    expect(wideSvg).not.toContain('rig-tube-overboot');
    const wideShin = wideSvg.indexOf('class="rig-shin"');
    const wideFoot = wideSvg.indexOf('class="rig-foot"', wideShin);
    const widePants = wideSvg.indexOf('class="rig-pants"', wideShin);
    expect(widePants).toBeGreaterThan(wideFoot);
    const firstShin = straightSvg.indexOf('class="rig-shin"');
    const tuckedPants = straightSvg.indexOf('data-garment="bottom_jeans_straight"', firstShin);
    const footArt = straightSvg.indexOf('class="rig-foot"', firstShin);
    expect(tuckedPants).toBeGreaterThan(firstShin);
    expect(footArt).toBeGreaterThan(tuckedPants);
  });

  it('裤筒静止时盖住皮肤腿、长裤裤脚一直盖到脚踝（连续单条裤线无膝盖拼接）', () => {
    for (const bodyType of bodyTypes) {
      for (const facing of facings) {
        const spec = BASE_GARMENT_SPECS.bottom_jeans_straight;
        const look = buildLookForSample('bottom_jeans_straight', bodyType);
        expect(spec.tuckInBoot).toBe(true);
        const svg = renderCharacterSVG(look, content, { facing, still: true });
        // 每条腿一个连续裤筒组、一条 fill 路径（不再拆大腿/小腿两节）
        expect(svg.match(/class="rig-pants"[^>]*data-garment="bottom_jeans_straight"[^>]*data-kind="pants"/g)?.length ?? 0).toBe(2);
        expect(svg.match(/class="layer-garment-hip" data-garment="bottom_jeans_straight"/g)?.length ?? 0).toBe(1);
        const fills = Array.from(svg.matchAll(/<path data-pant-layer="fill" d="([^"]+)" stroke="[^"]+" stroke-width="([\d.]+)"/g));
        expect(fills.length).toBe(2);
        const shinTags = Array.from(svg.matchAll(/<g class="rig-shin"[^>]*data-knee="([-\d.]+),([-\d.]+)"[^>]*data-sole="([-\d.]+),([-\d.]+)"[^>]*>/g));
        expect(shinTags.length).toBe(2);
        for (let i = 0; i < 2; i += 1) {
          const sm = shinTags[i]!;
          const kx = Number(sm[1]), ky = Number(sm[2]), sx = Number(sm[3]), sy = Number(sm[4]);
          const start = sm.index! + sm[0].length;
          const skinSlice = svg.slice(start, svg.indexOf('data-pant-layer="fill"', start));
          const rect = skinSlice.match(/<rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)"/);
          const sw = Number(fills[i]![2]);
          const d = fills[i]![1]!;
          const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
          expect(nums.length, `${bodyType}:${facing} pant polyline points`).toBe(6);
          expect(Math.hypot(nums[2]! - kx, nums[3]! - ky), 'mid vertex at knee').toBeLessThan(0.2);
          if (rect) {
            const rw = Number(rect[3]), ry = Number(rect[2]), rh = Number(rect[4]);
            expect(sw, 'pant stroke width covers skin both sides').toBeGreaterThanOrEqual(rw + 2);
            expect(Math.abs(nums[0]! - kx), 'pant start stays on hip axis above knee').toBeLessThan(rw + 12);
            const l = Math.hypot(sx - kx, sy - ky) || 1;
            const hemOuterY = nums[5]! + ((sy - ky) / l) * (sw / 2);
            expect(hemOuterY, `${bodyType}:${facing} hem reaches shoe top`).toBeGreaterThanOrEqual(ry + rh + 2);
          }
        }
      }
    }
  });

  it('shoeCutOf 支持 high，sockHeightOf 支持 6 档袜长', () => {
    expect(shoeCutOf({ footwearCut: 'high' } as ItemDef)).toBe('high');
    expect(shoeCutOf({ footwearCut: 'boot' } as ItemDef)).toBe('boot');
    expect(shoeCutOf({ footwearCut: 'open' } as ItemDef)).toBe('open');
    expect(shoeCutOf(undefined)).toBe('low');

    for (const h of ['no_show', 'ankle', 'crew', 'knee', 'over_knee', 'tights'] as const) {
      expect(sockHeightOf({ sockHeight: h } as ItemDef)).toBe(h);
    }
    expect(sockHeightOf(undefined)).toBe('ankle');
  });

  it('背面视角（facing=up）手掌层在后背身体层之前，避免手掌透出背包/肩部', () => {
    const look = buildLookForSample('top_hoodie_star', 'girl');
    const svg = renderCharacterSVG(look, content, { facing: 'up', still: true });
    const handIdx = svg.indexOf('class="layer-hand"');
    const backBodyIdx = svg.indexOf('class="layer-back-body');
    expect(handIdx).toBeGreaterThan(-1);
    expect(backBodyIdx).toBeGreaterThan(-1);
    expect(handIdx).toBeLessThan(backBodyIdx);
  });

  it('前视图长袖服饰给左右手臂各输出「上臂整段 + 前臂到手腕」的袖片描边，并标明骨骼段和子段范围', () => {
    const look = buildLookForSample('top_hoodie_star', 'boy');
    const svg = renderCharacterSVG(look, content, { facing: 'down', still: true });
    for (const limb of ['a', 'b']) {
      const upper = svg.match(new RegExp(`class="rig-sleeve-stroke" data-limb="${limb}" data-seg="upper"`, 'g')) ?? [];
      const fore = svg.match(new RegExp(`class="rig-sleeve-stroke" data-limb="${limb}" data-seg="fore"`, 'g')) ?? [];
      expect(upper.length, `limb ${limb} upper sleeve strokes`).toBeGreaterThanOrEqual(1);
      expect(fore.length, `limb ${limb} fore sleeve strokes`).toBeGreaterThanOrEqual(1);
    }
    // 新管线的袖片描边都标明了是哪只手臂、哪段骨骼、哪件衣服（能追溯到上衣）
    const tags = svg.match(/<path class="rig-sleeve-stroke"[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThanOrEqual(4);
    for (const tag of tags) {
      expect(tag).toContain('data-limb=');
      expect(tag).toContain('data-seg=');
      expect(tag).toContain('data-span=');
      expect(tag).toContain('data-garment="top_hoodie_star"');
    }
  });

  it('短袖上衣只盖到上臂中段，不画前臂袖片；泡泡袖礼裙是「粗段 + 收口段」；每层袖子底下垫一条白色描边', () => {
    const tee = renderGarmentLayers(buildLookForSample('top_plain_star', 'girl'), 'front', 's1');
    // 第一条是垫在袖子底下的白色描边：和袖身同一段、宽 1.4，侧面看同色的袖子和衣身才分得开
    const teeStrokes = tee.sleeves[0].strokes;
    expect(teeStrokes[0]!.fill).toBe('#FFFFFF');
    expect(teeStrokes[0]!.width - teeStrokes[1]!.width).toBeCloseTo(1.4);
    expect(teeStrokes[0]!.upper).toEqual(teeStrokes[1]!.upper);
    expect(teeStrokes[0]!.fore).toEqual(teeStrokes[1]!.fore);
    const teeBody = teeStrokes.slice(1);
    expect(teeBody).toHaveLength(1);
    expect(teeBody[0]!.fore).toBeNull();
    expect(teeBody[0]!.upper[1]).toBeGreaterThan(0.4);
    expect(teeBody[0]!.upper[1]).toBeLessThan(0.8);

    const gownStrokes = renderGarmentLayers(buildLookForSample('dress_galaxy_ball', 'girl'), 'front', 's2').sleeves[0].strokes.slice(1);
    expect(gownStrokes).toHaveLength(2);
    // 粗段（宽 19）在前、收口段（窄）紧接其后
    expect(gownStrokes[0]!.width).toBeGreaterThan(gownStrokes[1]!.width);
    expect(gownStrokes[1]!.upper[0]).toBe(gownStrokes[0]!.upper[1]);
    expect(gownStrokes.every((stroke) => stroke.fore === null)).toBe(true);
  });

  it('每款样板的设计特征互不相同：领口 / 胸前图案 / 下摆按款式区分，不只是换颜色', () => {
    const front = (sampleId: string, bodyType: BodyType = 'girl'): string => {
      const look = buildLookForSample(sampleId, bodyType);
      const outfit = { ...look.outfit };
      if (sampleId.startsWith('top_') || sampleId.startsWith('outerwear_')) {
        outfit.dress = EMPTY_SLOT_IDS.dress;
        outfit.bottom = EMPTY_SLOT_IDS.bottom;
        outfit.outerwear = EMPTY_SLOT_IDS.outerwear;
        outfit.top = sampleId;
      }
      return renderGarmentLayers({ ...look, outfit }, 'front', `feat-${sampleId}`).torso;
    };
    // 星星图案（黄色五角星，以胸口为中心）
    expect(front('top_plain_star')).toMatch(/<path d="M0 -10L4\.2 -4\.2L10 0[^"]*" transform="translate\(160 238\)" fill="#FEF08A"/);
    // 卫衣：领口抽绳
    expect(front('top_hoodie_star')).toContain('M150 204 L148 228 M170 204 L172 228');
    // 背面不画领口和胸前图案
    const hoodieLook = buildLookForSample('top_hoodie_star', 'girl');
    expect(renderGarmentLayers(hoodieLook, 'back', 'b1').torso).not.toContain('M150 204 L148 228');
    // 背面有垂下来的帽子：帽身用主色，帽口（帽子里侧）用深色
    const hoodBack = renderGarmentLayers(hoodieLook, 'back', 'b2').torso;
    expect(hoodBack).toContain('M134 198 C136 236, 184 236, 186 198 L190 212 Q160 226 130 212 Z"');
    expect(hoodBack).toContain('M140 203 C142 230, 178 230, 180 203 Q160 213 140 203 Z"');
  });

  it('U02：110 款衣装基础设计 × 2 身形 × 4 朝向都出图；非裙装没有裙摆、裙装男女都是裙；同组任意两款至少两处不是换颜色的设计区别', () => {
    expect(GARMENT_DESIGNS).toHaveLength(110);
    expect(new Set(GARMENT_DESIGNS.map((d) => d.geometryId)).size).toBe(110);
    // 55 号 §5.1–5.9 的分组数量（另含后续直筒 4 分 / 直筒长裤新增款）
    const counts: Record<string, number> = {};
    for (const d of GARMENT_DESIGNS) counts[designGroupOf(d)] = (counts[designGroupOf(d)] ?? 0) + 1;
    expect(counts).toEqual({ dress: 19, skirt: 3, top: 18, sweater: 8, outerwear: 18, shorts: 12, pants: 14, overalls: 4, onepiece: 8, sport: 6 });

    for (const bodyType of bodyTypes) {
      for (const d of GARMENT_DESIGNS) {
        for (const facing of facings) {
          const svg = renderCharacterSVG(buildLookForDesign(d, bodyType), content, { facing, still: true });
          const tag = `${bodyType}:${d.geometryId}:${facing}`;
          expect(svg, tag).not.toMatch(/NaN|undefined|Infinity/);
          // 有衣身 / 裙摆的款式带 data-geometry；只有裤筒的短裤 / 长裤在裤筒和腰臀片上带 data-garment
          const onlyLegs = d.slot === 'bottom' && d.skirt === 'none';
          expect(svg, tag).toContain(onlyLegs ? `data-garment="${d.geometryId}"` : `data-geometry="${d.geometryId}"`);
          // 裙装男女都是裙，非裙装绝不出现裙摆
          expect(svg.includes('class="rig-skirt"'), `${tag} skirt`).toBe(d.skirt !== 'none');
          if (d.legs === 'pants' || d.legs === 'shorts' || d.legs === 'long_shorts') expect(svg, `${tag} leg pants`).toContain('class="rig-pants"');
          if (d.sleeve !== 'none') expect(svg, `${tag} sleeves`).toContain('class="rig-sleeve-stroke"');
        }
      }
    }

    // 同组两两比较：至少两处款式特征不同
    for (const group of Object.keys(counts)) {
      const members = GARMENT_DESIGNS.filter((d) => designGroupOf(d) === group);
      for (let i = 0; i < members.length; i += 1) {
        for (let j = i + 1; j < members.length; j += 1) {
          const diff = designFeaturesOf(members[i]).filter((f, k) => f !== designFeaturesOf(members[j])[k]).length;
          expect(diff, `${group}: ${members[i].geometryId} vs ${members[j].geometryId}`).toBeGreaterThanOrEqual(2);
        }
      }
    }
  });
});

/** 55 号 §5 的十个衣装分组 */
function designGroupOf(d: GarmentDesignEntry): string {
  switch (d.family) {
    case 'dress':
      return 'dress';
    case 'skirt':
      return 'skirt';
    case 'tee':
    case 'shirt':
    case 'blouse':
      return 'top';
    case 'hoodie':
    case 'sweater':
      return 'sweater';
    case 'jacket':
    case 'coat':
    case 'cape':
      return 'outerwear';
    case 'shorts':
      return 'shorts';
    case 'pants':
      return 'pants';
    case 'overalls':
      return 'overalls';
    case 'sport':
      return 'sport';
    default:
      return 'onepiece';
  }
}

/** 一件衣服的款式特征向量（不含颜色） */
function designFeaturesOf(d: GarmentDesignEntry): string[] {
  const extras = ['constellation', 'waist_ribbon', 'flower_belt', 'waist_bow_back', 'straps', 'heart_pocket', 'lace', 'sash', 'bow_side', 'sunflower_belt', 'ribbon', 'star_trail', 'kilt_pin', 'sport_lines', 'spikes', 'chest_badge', 'raindrops', 'belt', 'flower_badge', 'train_badge', 'tail', 'joint_rings', 'number23', 'number10'];
  return [
    d.sleeve, d.neck, d.closure, d.hem, d.pattern, d.print, d.pocket, d.skirt, d.skirtLen, d.legs, d.fit, d.legPattern, d.length, d.hip, d.sleeveColor, String(d.hemY), String(d.tuckInBoot),
    ...extras.map((e) => `${e}=${d.extras.includes(e as never)}`),
  ];
}

function buildLookForDesign(d: GarmentDesignEntry, bodyType: BodyType): Look {
  const base = defaultLookFor(bodyType);
  const outfit: Record<string, string> = { ...base.outfit, dress: EMPTY_SLOT_IDS.dress, top: EMPTY_SLOT_IDS.top, bottom: EMPTY_SLOT_IDS.bottom, outerwear: EMPTY_SLOT_IDS.outerwear };
  if (d.slot === 'dress') outfit.dress = d.geometryId;
  else if (d.slot === 'top') { outfit.top = d.geometryId; outfit.bottom = 'bottom_jeans_straight'; }
  else if (d.slot === 'bottom') { outfit.top = 'top_plain_star'; outfit.bottom = d.geometryId; }
  else { outfit.top = 'top_hoodie_star'; outfit.bottom = 'bottom_jeans_straight'; outfit.outerwear = d.geometryId; }
  return { appearance: { ...base.appearance, bodyType }, outfit } as unknown as Look;
}
