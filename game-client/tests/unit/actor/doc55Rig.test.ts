import { describe, expect, it } from 'vitest';
import type { BodyType, FacingDir, ItemDef, Look } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { GARMENT_DESIGNS, garmentInk, hoodOpening, type GarmentDesignEntry } from '../../../src/renderers/actor/clothingArt';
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
    // 塞靴的等宽内芯和缝线都要裁在各自活动裤片内；外盖靴的裤片不需要收口裁剪。
    const clips = [...straightSvg.matchAll(/<clipPath id="(pant_\w+)"><use href="#([^"]+)"\/><\/clipPath>/g)];
    expect(new Set(clips.map(m => m[1])).size).toBe(2);
    for (const [, clip, shape] of clips) {
      expect(straightSvg).toMatch(new RegExp(`<path data-pant-layer="silhouette"[^>]* id="${shape}"`));
      for (const layer of ['outline', 'fill', 'seam']) {
        const lines = straightSvg.match(new RegExp(`<path data-pant-layer="${layer}"[^>]*>`, 'g')) ?? [];
        expect(lines.filter(line => line.includes(`clip-path="url(#${clip})"`))).toHaveLength(1);
      }
    }
    expect(wideSvg).not.toContain('<clipPath id="pant_');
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

  it('短袖上衣只盖到上臂中段，不画前臂袖片；泡泡袖礼裙是「粗段 + 收口段」；每层袖子底下垫一条同色深描边', () => {
    const tee = renderGarmentLayers(buildLookForSample('top_plain_star', 'girl'), 'front', 's1');
    // 第一条是垫在袖子底下的墨线：和袖身同一段、宽 2.2，侧面看同色的袖子和衣身才分得开
    const teeStrokes = tee.sleeves[0].strokes;
    expect(teeStrokes[0]!.fill).toBe(garmentInk(BASE_GARMENT_SPECS.top_plain_star));
    expect(teeStrokes[0]!.fill).not.toBe('#FFFFFF');
    expect(teeStrokes[0]!.width - teeStrokes[1]!.width).toBeCloseTo(2.2);
    expect(teeStrokes[0]!.upper).toEqual(teeStrokes[1]!.upper);
    expect(teeStrokes[0]!.fore).toEqual(teeStrokes[1]!.fore);
    const teeBody = teeStrokes.slice(1);
    expect(teeBody).toHaveLength(1);
    expect(teeBody[0]!.fore).toBeNull();
    expect(teeBody[0]!.upper[1]).toBeGreaterThan(0.4);
    expect(teeBody[0]!.upper[1]).toBeLessThan(0.8);
    for (const id of ['top_plain_star', 'top_raglan', 'top_polo', 'dress_overalls_denim', 'dress_pajama_bunny']) {
      const svg = renderCharacterSVG(buildLookForSample(id, 'girl'), content, { facing: 'down', still: true });
      expect(svg.match(/<path data-forearm="[ab]"[^>]*stroke-linecap="butt"/g), id).toHaveLength(2);
    }
    const raglan = renderGarmentLayers(buildLookForSample('top_raglan', 'girl'), 'front', 's3');
    expect(raglan.sleeves[0].strokes[0].upper).toEqual([0, .7]);

    const gownStrokes = renderGarmentLayers(buildLookForSample('dress_galaxy_ball', 'girl'), 'front', 's2').sleeves[0].strokes.slice(1);
    expect(gownStrokes).toHaveLength(3);
    // 泡泡袖的粗段在前、收口段紧接其后
    expect(gownStrokes[0]!.width).toBeGreaterThan(gownStrokes[1]!.width);
    expect(gownStrokes[1]!.upper[0]).toBe(gownStrokes[0]!.upper[1]);
    expect(gownStrokes[1]!.fill).toBe(garmentInk(BASE_GARMENT_SPECS.dress_galaxy_ball));
    expect(gownStrokes[1]!.flatUpper && gownStrokes[2]!.flatUpper).toBe(true);
    expect(gownStrokes[2]!.width).toBeLessThan(gownStrokes[1]!.width);
    expect(gownStrokes[2]!.upper[0]).toBeGreaterThan(gownStrokes[1]!.upper[0]);
    expect(gownStrokes[2]!.upper[1]).toBeLessThan(gownStrokes[1]!.upper[1]);
    expect(gownStrokes[2]!.fill).not.toBe(gownStrokes[1]!.fill);
    expect(gownStrokes.every((stroke) => stroke.fore === null)).toBe(true);
  });

  it('开襟的两片衣身各自闭合、描边，背面没有开口，格裙和百褶裙都有暗褶', () => {
    const look = buildLookForSample('outerwear_cardigan', 'girl');
    const ink = garmentInk(BASE_GARMENT_SPECS.outerwear_cardigan);
    for (const view of ['front', 'left', 'right', 'back'] as const) {
      const { outerwear, torso } = renderGarmentLayers(look, view, `coat-${view}`);
      expect(torso).toContain('data-garment="top_plain_star"');
      expect(outerwear).not.toContain('<mask');
      const panels = outerwear.match(/<path [^>]*data-placket="panel"[^>]*>/g) ?? [];
      expect(panels).toHaveLength(view === 'back' ? 0 : 2);
      for (const panel of panels) {
        expect(panel).toMatch(/d="M[^"]+Z"/);
        expect(panel).toContain(`stroke="${ink}"`);
      }
      for (const id of ['bottom_academy_pleats', 'bottom_plaid_kilt']) {
        const { skirt } = renderGarmentLayers(buildLookForSample(id, 'girl'), view, `fold-${view}`);
        expect(skirt).toContain(`stroke="${garmentInk(BASE_GARMENT_SPECS[id])}" opacity=".52"`);
        expect(skirt).toContain(`fill="${garmentInk(BASE_GARMENT_SPECS[id])}" opacity=".24"`);
      }
    }
  });

  it('帽兜正侧面与刘海使用同一开口，后视图闭合', () => {
    for (const id of ['dress_pajama_bunny', 'dress_dino_onesie']) {
      const look = buildLookForSample(id, 'girl');
      for (const view of ['front', 'right', 'left'] as const) {
        const layers = renderGarmentLayers(look, view, `hood-${view}`);
        expect(layers.headFront).toContain(hoodOpening(view));
        const svg = renderCharacterSVG(look, content, { facing: view === 'front' ? 'down' : view, still: true });
        expect(svg.split(hoodOpening(view))).toHaveLength(3); // 帽檐开口和刘海裁剪各一次
        expect(layers.headBack).not.toContain(hoodOpening(view));
      }
    }
  });

  it('撞色连帽衫、开衫和领结衫都用圆头袖身包住肘关节，平口压线只留在手腕', () => {
    for (const id of ['top_hoodie_star', 'outerwear_cardigan', 'top_bow_shirt']) {
      const layers = renderGarmentLayers(buildLookForSample(id, 'girl'), 'front', id);
      const [outline, sleeve, edge, cuff] = layers.sleeves.at(-1)!.strokes;
      expect(outline.fore).toEqual([0, 1]);
      expect(sleeve.fore![0]).toBe(0);
      expect(sleeve.flatFore).toBeFalsy();
      expect(edge.fore![1]).toBe(1);
      expect(edge.flatFore && cuff.flatFore).toBe(true);
      expect(edge.width).toBeGreaterThan(cuff.width);
      expect(sleeve.fill).not.toBe(cuff.fill);
    }
  });

  it('只将空手的外层平口压在腕关节上，叠穿、手套与握持不透出内袖', () => {
    const look = buildLookForSample('outerwear_cardigan', 'girl');
    const outfit = { ...look.outfit, top: 'top_hoodie_star' };
    for (const [gloves, prop] of [['gloves_none', 'none'], ['gloves_lace', 'none'], ['gloves_none', 'microphone']] as const) {
      const svg = renderCharacterSVG({ ...look, outfit: { ...outfit, gloves } }, content, { facing: 'down', still: true, prop });
      const sleeves = svg.match(/<path class="rig-sleeve-stroke"[^>]*>/g) ?? [];
      expect(sleeves.every(tag => tag.includes('data-garment="outerwear_cardigan"'))).toBe(true);
      const hand = svg.indexOf('class="layer-hand" data-hand="right"');
      const bands = sleeves.filter(tag => tag.includes('data-limb="a" data-seg="fore"') && !tag.includes('data-span="0,'));
      expect(hand).toBeGreaterThan(-1);
      expect(bands).toHaveLength(2);
      for (const band of bands) expect(svg.indexOf(band) > hand).toBe(gloves === 'gloves_none' && prop === 'none');
    }
  });

  it('裤筒放量从修身到宽松递增，背带裤沿用直筒，短裤两侧各多留一单位', () => {
    const legwear = (id: string) => renderGarmentLayers(buildLookForSample(id, 'girl'), 'front', id).legwear!;
    const pants = ['bottom_leggings_star', 'bottom_jeans_straight', 'bottom_wide_leg', 'bottom_relaxed_chinos'];
    expect(pants.map(id => legwear(id).thigh!.padX)).toEqual([5, 6.5, 7.5, 8]);
    for (const id of pants) expect(legwear(id).shin!.padX).toBe(legwear(id).thigh!.padX);
    expect(legwear('dress_overalls_denim').shin!.padX).toBe(6.5);
    expect(legwear('bottom_bermuda_straight').thigh!.padX).toBe(7.5);
    expect(legwear('bottom_relaxed_cargo_shorts').thigh!.padX).toBe(9);
    for (const [id, width] of [['bottom_jeans_straight', 26], ['bottom_cargo_shorts', 28], ['bottom_relaxed_cargo_shorts', 31]] as const) {
      const svg = renderCharacterSVG(buildLookForSample(id, 'boy'), content, { facing: 'down', still: true });
      const widths = [...svg.matchAll(/class="rig-pants"[^>]*data-w="([\d.]+)"/g)].map(match => Number(match[1]));
      expect(widths, id).toEqual([width, width]);
    }
  });

  it('连体帽衫的平口袖边和裤脚罗纹分别随上臂、前臂和裤筒运动', () => {
    for (const [id, seg] of [['dress_pajama_bunny', 'upper'], ['dress_dino_onesie', 'fore']]) {
      const look = buildLookForSample(id, 'girl');
      const svg = renderCharacterSVG(look, content, { facing: 'down', still: true });
      for (const limb of ['a', 'b']) {
        const bands = svg.match(new RegExp(`<path class="rig-sleeve-stroke" data-limb="${limb}" data-seg="${seg}"[^>]*data-garment="${id}"[^>]*stroke-linecap="butt"[^>]*>`, 'g')) ?? [];
        expect(bands.length).toBeGreaterThanOrEqual(3);
      }
      for (const layer of ['fold', 'cuff', 'gather']) {
        expect(svg.match(new RegExp(`<path data-pant-layer="${layer}"`, 'g'))).toHaveLength(2);
      }
      const ribbed = svg.match(/<path data-pant-layer="cuff"[^>]*>/g)!;
      for (const cuff of ribbed) expect(cuff).toContain(`fill="${BASE_GARMENT_SPECS[id].primary}"`);
    }
  });

  it('裤装轮廓与翻边按面料深色描边，工装袋的翻盖和扣子跟随同一骨骼节点', () => {
    for (const [id, height] of [['dress_overalls_denim', 12], ['bottom_cargo_shorts', 6], ['bottom_relaxed_cargo_shorts', 6]] as const) {
      const { legwear } = renderGarmentLayers(buildLookForSample(id, 'boy'), 'front', id);
      const tube = legwear!.shin ?? legwear!.thigh!;
      expect(tube.cuff?.height, id).toBe(height);
      expect(tube.cuff?.fill).not.toBe(tube.fill);
    }
    const cuff = renderCharacterSVG(buildLookForSample('bottom_bermuda_cuff', 'boy'), content, { facing: 'down', still: true });
    const ink = garmentInk(BASE_GARMENT_SPECS.bottom_bermuda_cuff);
    for (const [layer, width] of [['silhouette-edge', '2'], ['cuff', '1.25']]) {
      const tags = cuff.match(new RegExp(`<path data-pant-layer="${layer}"[^>]*>`, 'g')) ?? [];
      expect(tags).toHaveLength(2);
      for (const tag of tags) expect(tag).toContain(`stroke="${ink}" stroke-width="${width}"`);
    }
    const cargo = renderCharacterSVG(buildLookForSample('bottom_relaxed_cargo_shorts', 'boy'), content, { facing: 'down', still: true });
    const pockets = cargo.match(/<g data-pant-tf="pocket"[^>]*>[\s\S]*?<\/g>/g) ?? [];
    expect(pockets).toHaveLength(2);
    for (const pocket of pockets) {
      expect(pocket.match(/<path /g)).toHaveLength(2);
      expect(pocket).toContain('<circle ');
    }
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
    // 胸口的星形沿用当前调色板的滚边色，几何和中心位置仍由样板约束。
    const star = front('top_plain_star').match(/<path d="M0 -10L4\.2 -4\.2L10 0[^"]*" transform="translate\(160 238\)" fill="([^"]+)"/);
    expect(star?.[1]).toBe(BASE_GARMENT_SPECS.top_plain_star.trim);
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
