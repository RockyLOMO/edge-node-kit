/**
 * 秘密小屋 V3 卧室可交互对象 SVG 渲染器（纯字符串生成，零 DOM 依赖）。
 *
 * 视觉原则：
 * - 严格保留原版糖果绘本风（柔和粉/紫/奶油色、圆润描边、可爱细节）；
 * - 衣柜支持场景内真开门展示玩家真实拥有的裙装/鞋饰，支持点击直穿与拖拽穿戴；
 * - 穿衣镜内置实时轻量角色倒影；
 * - 床具支持盖被/掀被、枕头轻调与完整睡姿；
 * - 玩具箱支持开盖/合盖与箱内小物品展示；
 * - 所有可点击小物品自带 ≥46 世界单位透明热区，移动端不误触、不裁切。
 */
import { boxShadow, cabinetFeet, groundShadow, HOME_STYLE, homePropTransform, pastelKnob, recessedCubby, topDeck } from '../home/homeStyle';
import type { Content } from '../../core/content';
import type { FacingDir, HumanBodyProfileId, ItemDef, Look, Outfit, PetKind, Slot } from '../../core/types';
import {
  SCENE_ITEM_DEF_MAP,
  type AnchorSpec,
  type SceneItemInstance,
} from '../../core/interaction/object';
import type { ResolvedItemPose } from '../../core/interaction/location';
import { renderCharacterSVG } from '../actor/character';
import { renderItemIconSVG } from '../inventory/items';
import { renderPetSVG } from '../actor/pets';

const stripSvg = (svg: string) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

function sparkleStar(cx: number, cy: number, r: number, fill: string): string {
  const s = r * 0.4;
  return `<path d="M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z" fill="${fill}"/>`;
}

/** 卧室粉色椭圆地毯（宠物与玩具常驻区，位于地毯层不阻挡人物） */
export function renderBedroomRugSVG(): string {
  return `<g class="bedroom-rug" data-bedroom-rug="true" transform="translate(-292 316)">
    <ellipse cx="0" cy="0" rx="46" ry="18" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.white}" stroke-width="2.6" opacity="0.92"/>
    <ellipse cx="0" cy="0" rx="36" ry="12" fill="${HOME_STYLE.pink.fill}" opacity="0.68"/>
  </g>`;
}

/** 卧室床头柜 + 可开关暖光台灯 */
export function renderBedroomNightstandAndLampSVG(lightOn: boolean, tag: string): string {
  const glow = lightOn
    ? `<defs><radialGradient id="bedLampHalo_${tag}" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${HOME_STYLE.gold.fill}" stop-opacity="0.64"/>
        <stop offset="55%" stop-color="${HOME_STYLE.gold.light}" stop-opacity="0.24"/>
        <stop offset="100%" stop-color="${HOME_STYLE.gold.light}" stop-opacity="0"/>
      </radialGradient></defs>
      <circle cx="0" cy="-64" r="56" fill="url(#bedLampHalo_${tag})" pointer-events="none"/>`
    : '';
  return `<g class="room-prop home-zone-prop bedroom-nightstand" data-home-prop="bedroom_nightstand" data-surface-anchor="bedroom_nightstand:top" data-word-en="Nightstand" data-word-zh="床头柜" data-sort-y="272" transform="${homePropTransform('bedroom_nightstand')}">
    ${glow}
    <g pointer-events="none" transform="translate(-22 -40) rotate(-5)">
      <rect width="18" height="6" rx="2" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.6"/>
      <path d="M13 1v8l2-2 2 2V1" fill="${HOME_STYLE.pink.trim}"/>
    </g>
    <!-- 贴地阴影 + 床头柜主体 + 3/4 顶面台板 -->
    ${boxShadow(-24, -4, 48, 7.5, 4)}
    ${cabinetFeet(-19, 12, -10, 7, 11, HOME_STYLE.pink.trim, HOME_STYLE.pink.stroke, 1.5)}
    <rect x="-24" y="-33" width="48" height="24" rx="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
    ${topDeck(-26, -39, 52, 8.5, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 3.5, rx: 4, strokeWidth: 1.8, bodyInset: 3 })}
    <rect x="-18" y="-26" width="36" height="12" rx="4" fill="${HOME_STYLE.pink.light}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
    ${pastelKnob(0, -20, 2.5)}
    <!-- 可开关床头台灯 -->
    <g class="bedroom-lamp${lightOn ? ' is-on' : ''}" data-bedroom-lamp="true" data-light-on="${lightOn ? 'true' : 'false'}" data-word-en="Lamp" data-word-zh="床头灯" tabindex="0" role="button" aria-pressed="${lightOn ? 'true' : 'false'}" aria-label="${lightOn ? 'Turn off the light 关床头灯' : 'Turn on the light 开床头灯'}">
      <path data-scene-hit="" d="M-14 -53L-10 -79H10L14 -53H5V-39L10 -37V-33H-10V-37L-5 -39V-53Z" fill="transparent"/>
      <rect x="-3" y="-56" width="6" height="22" rx="2.5" fill="${HOME_STYLE.gold.deep}"/>
      <ellipse cx="0" cy="-35" rx="10" ry="3.5" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
      <path d="M-13 -54 L-9 -78 H9 L13 -54 Z" fill="${lightOn ? HOME_STYLE.gold.light : HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2" stroke-linejoin="round"/>
      ${lightOn ? `<ellipse cx="0" cy="-54" rx="10" ry="3.2" fill="${HOME_STYLE.white}" opacity="0.85"/>` : ''}
    </g>
  </g>`;
}

/** 卧室可开合衣柜（关门：糖果双开门；开门：直接挂出玩家拥有的裙装与鞋饰，点/拖直穿） */
export function renderBedroomWardrobeSVG(opts: {
  open: boolean;
  ownedDresses: readonly ItemDef[];
  ownedShelf: readonly ItemDef[];
  worn: Outfit;
}): string {
  const { open, ownedDresses, ownedShelf, worn } = opts;

  if (!open) {
    return `<g class="room-prop home-zone-prop bedroom-wardrobe is-closed" data-home-prop="wardrobe" data-wardrobe-open="false" data-word-en="Wardrobe" data-word-zh="大衣柜" data-sort-y="168" tabindex="0" role="button" aria-expanded="false" aria-label="Open the wardrobe 打开大衣柜" transform="${homePropTransform('wardrobe')}">
      ${boxShadow(-35, -3, 70, 8, 4.5)}
      <rect x="-34" y="-108" width="68" height="108" rx="11" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.4"/>
      ${topDeck(-37, -118, 74, 13, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4.5, rx: 6, strokeWidth: 2.1, bodyInset: 4 })}
      <rect x="-28" y="-100" width="24" height="92" rx="6" fill="${HOME_STYLE.pink.light}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>
      <rect x="4" y="-100" width="24" height="92" rx="6" fill="${HOME_STYLE.pink.light}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>
      ${pastelKnob(-8, -54, 3.8)}
      ${pastelKnob(8, -54, 3.8)}
    </g>`;
  }

  const rackItems = ownedDresses.slice(0, 3);
  const shelfItems = ownedShelf.slice(0, 2);

  const rackMarkup = rackItems
    .map((item, idx) => {
      const gx = rackItems.length === 1 ? 0 : idx === 0 ? -19 : idx === 1 ? 0 : 19;
      const isWorn = worn[item.slot as Slot] === item.id;
      const icon = stripSvg(renderItemIconSVG(item, 28));
      return `<g class="wardrobe-garment${isWorn ? ' is-worn' : ''}" data-wardrobe-garment="${item.id}" data-item-slot="${item.slot}" data-word-en="${item.en}" data-word-zh="${item.zh}" tabindex="0" role="button" aria-pressed="${isWorn ? 'true' : 'false'}" aria-label="Try on ${item.en} 试穿${item.zh}" transform="translate(${gx} -76)">
        <rect x="-12" y="-18" width="24" height="36" rx="5" fill="${isWorn ? 'rgba(244,114,182,0.22)' : 'transparent'}" stroke="${isWorn ? '#EC4899' : 'none'}" stroke-width="1.5"/>
        <path d="M-4 -14 Q0 -19 4 -14" fill="none" stroke="#9D174D" stroke-width="1.6" stroke-linecap="round"/>
        <g transform="translate(-13 -12) scale(0.44)">${icon}</g>
        ${isWorn ? `<circle cx="8" cy="-12" r="4" fill="#EC4899" stroke="#FFFFFF" stroke-width="1.2"/>` : ''}
      </g>`;
    })
    .join('');

  const shelfMarkup = shelfItems
    .map((item, idx) => {
      const gx = shelfItems.length === 1 ? 0 : idx === 0 ? -13 : 13;
      const isWorn = worn[item.slot as Slot] === item.id;
      const icon = stripSvg(renderItemIconSVG(item, 24));
      return `<g class="wardrobe-garment${isWorn ? ' is-worn' : ''}" data-wardrobe-garment="${item.id}" data-item-slot="${item.slot}" data-word-en="${item.en}" data-word-zh="${item.zh}" tabindex="0" role="button" aria-pressed="${isWorn ? 'true' : 'false'}" aria-label="Try on ${item.en} 试穿${item.zh}" transform="translate(${gx} -26)">
        <rect x="-11" y="-12" width="22" height="24" rx="5" fill="${isWorn ? 'rgba(244,114,182,0.22)' : 'transparent'}" stroke="${isWorn ? '#EC4899' : 'none'}" stroke-width="1.5"/>
        <g transform="translate(-11 -11) scale(0.37)">${icon}</g>
        ${isWorn ? `<circle cx="8" cy="-8" r="3.4" fill="#EC4899" stroke="#FFFFFF" stroke-width="1.1"/>` : ''}
      </g>`;
    })
    .join('');

  return `<g class="room-prop home-zone-prop bedroom-wardrobe is-open" data-home-prop="wardrobe" data-wardrobe-open="true" data-word-en="Wardrobe" data-word-zh="大衣柜" data-sort-y="168" transform="${homePropTransform('wardrobe')}">
    ${boxShadow(-35, -3, 70, 8, 4.5)}
    <!-- 打开的左右柜门 -->
    <polygon points="-34,-108 -49,-100 -49,-4 -34,0" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" data-wardrobe-close="true"/>
    <polygon points="34,-108 49,-100 49,-4 34,0" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" data-wardrobe-close="true"/>
    <!-- 柜体内部 + 3/4 顶盖 -->
    <rect x="-34" y="-108" width="68" height="108" rx="11" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.4"/>
    ${topDeck(-37, -118, 74, 13, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 6, strokeWidth: 2.1, bodyInset: 4 })}
    ${recessedCubby(-28, -101, 56, 93, { fill: HOME_STYLE.lavender.light, stroke: HOME_STYLE.pink.trim, castFill: HOME_STYLE.lavender.cast, rx: 6, shadowH: 7 })}
    <!-- 挂衣杆 -->
    <line x1="-24" y1="-92" x2="24" y2="-92" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.6" stroke-linecap="round"/>
    ${rackMarkup}
    <!-- 下层鞋帽隔层 -->
    ${recessedCubby(-25, -42, 50, 30, { fill: HOME_STYLE.gold.light, stroke: HOME_STYLE.gold.stroke, castFill: HOME_STYLE.gold.cast, ledgeFill: HOME_STYLE.cream, rx: 5.5, shadowH: 4.5, ledgeH: 3 })}
    ${shelfMarkup}
    <!-- 顶部关门小拉手 -->
    <g class="wardrobe-close-handle" data-wardrobe-close="true" tabindex="0" role="button" aria-label="Close the wardrobe 关上衣柜">
      <circle cx="38" cy="-56" r="10" fill="transparent"/>
      ${pastelKnob(41, -56, 3.6)}
    </g>
  </g>`;
}

/** 卧室大床（可睡、可单独盖上/掀开被子、可轻调枕头） */
export function renderBedroomBedSVG(opts: {
  sleeping: boolean;
  blanketOn: boolean;
  pillowSide: 'left' | 'right';
}): string {
  const { sleeping, blanketOn, pillowSide } = opts;
  // 枕头平时停在床的正中；点击后的左右轻晃由 .is-fluffing 动画完成，不再在两个偏移位置之间跳
  const emptyBlanket = !sleeping
    ? blanketOn
      ? `<g class="bedroom-bed-blanket is-up" data-bed-quilt="true" data-bed-id="bedroom_bed" data-blanket-on="true" tabindex="0" role="button" aria-label="Pull down the blanket 掀开被子">
          <path d="M-36 -50 Q-18 -57 0 -50 Q18 -57 36 -50 L36 -8 Q0 -2 -36 -8 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
          ${sparkleStar(-18, -32, 4.5, HOME_STYLE.white)}${sparkleStar(0, -32, 4.5, HOME_STYLE.white)}${sparkleStar(18, -32, 4.5, HOME_STYLE.white)}
          ${sparkleStar(-18, -16, 4.2, HOME_STYLE.gold.fill)}${sparkleStar(0, -16, 4.2, HOME_STYLE.white)}${sparkleStar(18, -16, 4.2, HOME_STYLE.gold.fill)}
        </g>`
      : `<g class="bedroom-bed-blanket is-folded" data-bed-quilt="true" data-bed-id="bedroom_bed" data-blanket-on="false" tabindex="0" role="button" aria-label="Pull up the blanket 盖好被子">
          <rect x="-36" y="-26" width="72" height="20" rx="7" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
          <path d="M-32 -20 Q0 -14 32 -20" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.4" stroke-linecap="round" opacity="0.8"/>
          ${sparkleStar(-16, -13, 3.6, HOME_STYLE.gold.fill)}${sparkleStar(16, -13, 3.6, HOME_STYLE.white)}
        </g>`
    : '';

  return `<g class="room-prop home-zone-prop bedroom-bed" data-home-prop="bedroom_bed" data-surface-anchor="bedroom_bed:bed_top" data-word-en="Bed" data-word-zh="卧室大床" data-sort-y="284" tabindex="0" role="button" aria-label="Bed 卧室大床" transform="${homePropTransform('bedroom_bed')}">
    ${boxShadow(-40, -5, 80, 10, 5)}
    <!-- 床头板 -->
    <rect x="-42" y="-116" width="84" height="36" rx="14" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.4"/>
    <circle cx="-31" cy="-106" r="9" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
    <circle cx="31" cy="-106" r="9" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
    ${sparkleStar(0, -100, 6, HOME_STYLE.gold.fill)}
    <!-- 床垫 + 床头落影 -->
    <rect x="-39" y="-84" width="78" height="78" rx="12" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="2.4"/>
    <rect x="-37" y="-83" width="74" height="5" rx="2" fill="${HOME_STYLE.lavender.cast}" pointer-events="none"/>
    <!-- 双枕头（点击轻调，含透明连体热区避免两枕间隙漏点） -->
    <g class="bedroom-bed-pillow" data-bed-pillow="true" data-bed-id="bedroom_bed" data-pillow-side="${pillowSide}" tabindex="0" role="button" aria-label="Fluff the pillow 拍拍枕头">
      <rect x="-35" y="-82" width="70" height="26" fill="transparent"/>
      <rect x="-33" y="-79" width="30" height="20" rx="8" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8"/>
      <rect x="3" y="-79" width="30" height="20" rx="8" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8"/>
    </g>
    ${emptyBlanket}
    <!-- 床脚 -->
    <rect x="-34" y="-6" width="10" height="8" rx="3" fill="${HOME_STYLE.lavender.trim}"/>
    <rect x="24" y="-6" width="10" height="8" rx="3" fill="${HOME_STYLE.lavender.trim}"/>
  </g>`;
}

export interface MirrorReflectionInput {
  readonly mirrorX?: number;
  readonly mirrorY?: number;
  readonly playerPose?: { x: number; y: number; facingDir?: FacingDir };
  readonly petPose?: { x: number; y: number; facingDir?: FacingDir };
  readonly playerSleeping?: boolean;
  readonly twirling?: boolean;
}

export interface MirrorReflectionVisibility {
  readonly showPlayer: boolean;
  readonly showPet: boolean;
  readonly playerOffsetX: number;
  readonly petOffsetX: number;
}

/**
 * 依据镜面真实可见互动区域判定人物与宠物镜像（B09 修复 / §7.5）：
 * - 只有站在镜面前方（pt.y > my && pt.y <= my + 90，|dx| <= 76）且未睡在床上时才映出镜像；
 *   站在镜面后方或与镜面齐平时不映出镜像（所有使用 MirrorLayer 的镜子统一继承）；
 * - 宠物走近镜子时同样映出真实品种/配色/配饰，离开即清除。
 */
export function resolveMirrorReflection(input: MirrorReflectionInput): MirrorReflectionVisibility {
  const mx = input.mirrorX ?? -152;
  const my = input.mirrorY ?? 168;
  const inZone = (pt?: { x: number; y: number }): boolean => {
    if (!pt) return false;
    return Math.abs(pt.x - mx) <= 76 && pt.y > my && pt.y <= my + 90;
  };
  const showPlayer = Boolean(input.twirling || (!input.playerSleeping && inZone(input.playerPose)));
  const showPet = inZone(input.petPose);
  const clampOff = (x: number) => Math.max(-7, Math.min(7, (x - mx) * 0.14));
  return {
    showPlayer,
    showPet,
    playerOffsetX: input.playerPose ? clampOff(input.playerPose.x) : 0,
    petOffsetX: input.petPose ? clampOff(input.petPose.x) : 6,
  };
}

/**
 * 49 号 M5：镜子里的朝向是反过来的那一个。真人朝左走，镜中的我也朝画面左边走——倒影画的是「朝右」的画面，
 * 再被镜子那层 scale(-1 1) 镜一次；真人背对镜子（朝下）时，镜中看到的是背影。
 */
export const MIRROR_FACING: Readonly<Record<FacingDir, FacingDir>> = { up: 'down', down: 'up', left: 'right', right: 'left' };

/** 倒影的四向画面：带步态绑定点（.rig-legs / .rig-torso），由 ActorGaitRig 按真人那份步态快照驱动；侧面左右各一层，CSS 按 data-facing 挑 */
const mirrorReflectionViews = (look: Look, content: Content, floorSit = false, bodyProfile?: HumanBodyProfileId): string => {
  const view = (facing: FacingDir): string => stripSvg(renderCharacterSVG(look, content, { facing, bodyProfile, floorSit, pose: floorSit ? 'sit' : 'stand', still: true, shadow: false }));
  return `<g class="dir-view dir-down">${view('down')}</g><g class="dir-view dir-up">${view('up')}</g><g class="dir-view dir-side dir-side-right dir-side-own">${view('right')}</g><g class="dir-view dir-side dir-side-left dir-side-own">${view('left')}</g>`;
};

/** 卧室穿衣镜（按真实邻近距离映射主角与宠物，无人靠近时只保留干净镜面高光） */
export interface MirrorInput extends MirrorReflectionInput {
  floorSit?: boolean;
  bodyProfile?: HumanBodyProfileId;
  look?: Look;
  content?: Content;
  twirling?: boolean;
  playerPose?: { x: number; y: number; facingDir?: FacingDir };
  petPose?: { x: number; y: number; facingDir?: FacingDir };
  pet?: { kind: PetKind; accessory: string; color?: string; sleeping?: boolean };
  playerSleeping?: boolean;
}

export function mirrorImages(opts: MirrorInput) {
  const { look, content, twirling, pet } = opts;
  const vis = resolveMirrorReflection(opts);
  const reflectionAt = `translate(${vis.playerOffsetX.toFixed(1)} -12) scale(-0.195 0.195) translate(-160 -360)`;
  const playerMarkup =
    vis.showPlayer && look && content
      ? twirling
        ? `<g class="mirror-player-reflection" transform="${reflectionAt}">
            ${stripSvg(renderCharacterSVG(look, content, { bodyProfile: opts.bodyProfile, pose: 'twirl', expression: 'happy', still: true, shadow: false }))}
          </g>`
        : // 49 号 M5：不照镜子的时候倒影带四向画面和步态绑定点，和真人共用同一份步态快照（roomEditor.syncMirrorGait 每帧写）
          `<g class="mirror-player-reflection room-character" data-facing="down" transform="${reflectionAt}">${mirrorReflectionViews(look, content, opts.floorSit, opts.bodyProfile)}</g>`
      : '';
  const petDef = pet && content ? content.petDef(pet.kind) : undefined;
  const petMarkup =
    vis.showPet && pet && petDef
      ? `<g class="mirror-pet-reflection" transform="translate(${(vis.showPlayer ? Math.min(9, vis.petOffsetX + 6) : vis.petOffsetX).toFixed(1)} -14) scale(-0.32 0.32) translate(-50 -92)">
          ${stripSvg(
            renderPetSVG(pet.kind, petDef, {
              accessory: pet.accessory,
              sleeping: pet.sleeping,
              color: pet.color,
              happy: true,
            }),
          )}
        </g>`
      : '';
  return { playerMarkup, petMarkup };
}

export function renderBedroomMirrorSVG(opts: MirrorInput & { tag: string }): string {
  const { tag, twirling } = opts;
  const { playerMarkup, petMarkup } = mirrorImages(opts);
  const reflection = `<g clip-path="url(#mirrorClip_${tag})" opacity="0.84" pointer-events="none"><g data-mirror-glass="0">${playerMarkup}${petMarkup}</g></g>`;
  const stateLabel =
    playerMarkup && petMarkup ? 'both' : playerMarkup ? 'player' : petMarkup ? 'pet' : 'empty';
  return `<g class="room-prop home-zone-prop bedroom-mirror${twirling ? ' is-twirling' : ''}" data-home-prop="mirror" data-mirror-reflection="${stateLabel}" data-mirror-has-player="${playerMarkup ? 'true' : 'false'}" data-mirror-has-pet="${petMarkup ? 'true' : 'false'}" data-word-en="Mirror" data-word-zh="穿衣镜" data-sort-y="168" tabindex="0" role="button" aria-label="Look in the mirror 照穿衣镜" transform="${homePropTransform('mirror')}">
    <defs>
      <clipPath id="mirrorClip_${tag}">
        <rect x="-17" y="-93" width="34" height="86" rx="17"/>
      </clipPath>
    </defs>
    ${groundShadow(0, -1, 18, 4, HOME_STYLE.shadowDeep)}
    <rect x="-20" y="-96" width="40" height="92" rx="20" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="3.2"/>
    ${reflection}
    <path d="M-10 -78 L8 -60 M-10 -56 L10 -36" stroke="${HOME_STYLE.white}" stroke-width="2.6" stroke-linecap="round" opacity="0.65" pointer-events="none"/>
    <path d="M-14 -4 L14 -4" stroke="${HOME_STYLE.gold.deep}" stroke-width="4" stroke-linecap="round"/>
  </g>`;
}

/** 卧室可开合玩具箱（容器本体） */
export function renderBedroomToyboxSVG(opts: { open: boolean; itemCount: number; capacity: number }): string {
  const { open, itemCount, capacity } = opts;
  const lid = open
    ? `<path d="M-28 -30 L-32 -52 Q0 -58 32 -52 L28 -30 Z" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2"/>
       <rect x="-24" y="-32" width="48" height="10" rx="4" fill="${HOME_STYLE.pink.stroke}" opacity="0.24"/>`
    : topDeck(-30, -37, 60, 11, { topFill: HOME_STYLE.gold.light, lipFill: HOME_STYLE.gold.fill, stroke: HOME_STYLE.gold.deep, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 5, strokeWidth: 2, bodyInset: 3 });
  return `<g class="room-prop home-zone-prop bedroom-toybox${open ? ' is-open' : ''}" data-bedroom-toybox="true" data-home-prop="bedroom_toybox" data-toybox-open="${open ? 'true' : 'false'}" data-container-owner="builtin:bedroom_toybox" data-word-en="Toy Box" data-word-zh="玩具箱" data-sort-y="292" tabindex="0" role="button" aria-expanded="${open ? 'true' : 'false'}" aria-label="${open ? 'Close the toy box 合上玩具箱' : 'Open the toy box 打开玩具箱'}" transform="${homePropTransform('bedroom_toybox')}">
    ${boxShadow(-29, -4, 58, 7.5, 4)}
    ${lid}
    ${open && itemCount > 0 ? `<g pointer-events="none">
      <circle cx="-13" cy="-32" r="8" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.5"/>
      ${itemCount > 1 ? `<rect x="2" y="-40" width="13" height="14" rx="2" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.5"/>` : ''}
    </g>` : ''}
    <rect x="-28" y="-28"  width="56" height="28" rx="7" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.2"/>
    <rect x="-18" y="-20" width="36" height="12" rx="5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
    ${sparkleStar(0, -14, 4.2, HOME_STYLE.gold.mid)}
    <circle cx="24" cy="-26" r="9.5" fill="${itemCount >= capacity ? '#EC4899' : HOME_STYLE.lavender.trim}" stroke="${HOME_STYLE.white}" stroke-width="1.8"/>
    <text x="24" y="-22.5" text-anchor="middle" font-size="9" font-weight="900" fill="#FFFFFF">${itemCount}</text>
  </g>`;
}

/** 渲染单件小物品纯图形（供房间内与拖拽幽灵共用） */
export function renderSceneItemArtwork(defId: string, playing = false): string {
  const def = SCENE_ITEM_DEF_MAP.get(defId);
  if (!def) return '';
  switch (def.kind) {
    case 'plush':
      if (defId === 'white_bunny') {
        return `<g>
          <ellipse cx="-5.5" cy="-28" rx="3.4" ry="9" transform="rotate(-10 -5.5 -28)" fill="${def.color}" stroke="#CBD5E1" stroke-width="1.5"/>
          <ellipse cx="5.5" cy="-28" rx="3.4" ry="9" transform="rotate(10 5.5 -28)" fill="${def.color}" stroke="#CBD5E1" stroke-width="1.5"/>
          <ellipse cx="-5.5" cy="-27.5" rx="1.6" ry="5.5" transform="rotate(-10 -5.5 -27.5)" fill="${def.accent}"/>
          <ellipse cx="5.5" cy="-27.5" rx="1.6" ry="5.5" transform="rotate(10 5.5 -27.5)" fill="${def.accent}"/>
          <ellipse cx="0" cy="-6" rx="8.8" ry="7.8" fill="${def.color}" stroke="#CBD5E1" stroke-width="1.5"/>
          <ellipse cx="0" cy="-5" rx="4.8" ry="4.2" fill="#FFF1F2"/>
          <circle cx="0" cy="-16" r="8.8" fill="${def.color}" stroke="#CBD5E1" stroke-width="1.5"/>
          <ellipse cx="-5" cy="-13.6" rx="2.1" ry="1.2" fill="#FBCFE8" opacity="0.85"/>
          <ellipse cx="5" cy="-13.6" rx="2.1" ry="1.2" fill="#FBCFE8" opacity="0.85"/>
          <circle cx="-3" cy="-17" r="1.3" fill="#334155"/><circle cx="3" cy="-17" r="1.3" fill="#334155"/>
          <circle cx="0" cy="-14.2" r="1.4" fill="#F472B6"/>
          <path d="M-2.2 -12.6 Q0 -11 2.2 -12.6" fill="none" stroke="#EC4899" stroke-width="1.2" stroke-linecap="round"/>
          <path d="M-5 -8 L0 -6.4 L5 -8 L3.6 -4.6 L0 -6.2 L-3.6 -4.6 Z" fill="#F472B6" stroke="#DB2777" stroke-width="0.9" stroke-linejoin="round"/>
        </g>`;
      }
      return `<g>
        <circle cx="-8" cy="-20" r="5" fill="${def.color}" stroke="#92400E" stroke-width="1.5"/>
        <circle cx="8" cy="-20" r="5" fill="${def.color}" stroke="#92400E" stroke-width="1.5"/>
        <circle cx="-8" cy="-20" r="2.3" fill="${def.accent}"/>
        <circle cx="8" cy="-20" r="2.3" fill="${def.accent}"/>
        <ellipse cx="0" cy="-6" rx="9" ry="8" fill="${def.color}" stroke="#92400E" stroke-width="1.6"/>
        <ellipse cx="0" cy="-5" rx="5" ry="4.5" fill="${def.accent}"/>
        <circle cx="0" cy="-16" r="9" fill="${def.color}" stroke="#92400E" stroke-width="1.6"/>
        <ellipse cx="0" cy="-13" rx="4.5" ry="3.2" fill="${def.accent}"/>
        <circle cx="-3" cy="-17" r="1.4" fill="#3B1D0E"/><circle cx="3" cy="-17" r="1.4" fill="#3B1D0E"/>
        <circle cx="0" cy="-14.5" r="1.6" fill="#78350F"/>
        <path d="M-4 -9 Q0 -6 4 -9" fill="none" stroke="#F472B6" stroke-width="2.2" stroke-linecap="round"/>
      </g>`;
    case 'ball':
      return `<g>
        <ellipse cx="0" cy="1" rx="9" ry="3" fill="rgba(59,130,246,0.2)"/>
        <circle cx="0" cy="-10" r="11" fill="${def.color}" stroke="#0369A1" stroke-width="1.8"/>
        <path d="M-9 -12 Q0 -4 9 -12" fill="none" stroke="${def.accent}" stroke-width="2.4" stroke-linecap="round"/>
        <path d="M-6 -19 Q0 -10 6 -19" fill="none" stroke="#FFFFFF" stroke-width="1.8" opacity="0.8"/>
        <circle cx="-3.5" cy="-14" r="2" fill="#FFFFFF" opacity="0.85"/>
      </g>`;
    case 'book':
      return `<g>
        <rect x="-12" y="-17" width="24" height="17" rx="3.5" fill="${def.color}" stroke="#BE185D" stroke-width="1.8"/>
        <rect x="-9" y="-14" width="18" height="11" rx="2" fill="#FFFDF7"/>
        <line x1="0" y1="-15" x2="0" y2="-2" stroke="#F472B6" stroke-width="1.5"/>
        ${sparkleStar(-4.5, -8.5, 2.8, '#FBBF24')}
        <line x1="3" y1="-10" x2="7.5" y2="-10" stroke="#94A3B8" stroke-width="1.4" stroke-linecap="round"/>
        <line x1="3" y1="-6.5" x2="7" y2="-6.5" stroke="#94A3B8" stroke-width="1.4" stroke-linecap="round"/>
      </g>`;
    case 'block':
      return `<g>
        <rect x="-9" y="-14" width="18" height="14" rx="3" fill="${def.color}" stroke="#FFFFFF" stroke-width="1.6"/>
        <rect x="-6.5" y="-11.5" width="13" height="9" rx="2" fill="${def.accent}" opacity="0.6"/>
        <circle cx="0" cy="-7" r="2.2" fill="${def.color}"/>
      </g>`;
    case 'music':
      return `<g>
        <rect x="-11" y="-14" width="22" height="14" rx="4" fill="${def.color}" stroke="#7E22CE" stroke-width="1.8"/>
        <path d="M-11 -10 H11" stroke="#FDE047" stroke-width="2"/>
        <circle cx="0" cy="-6" r="2.6" fill="#FDE047"/>
        <path d="M-2 -14 V-22 L5 -24 V-17" fill="none" stroke="#EC4899" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="-3" cy="-20" r="2" fill="#EC4899"/>
        ${playing ? `<text x="-14" y="-20" font-size="11" font-weight="900" fill="#EC4899">♪</text><text x="9" y="-24" font-size="11" font-weight="900" fill="#8B5CF6">♫</text>` : ''}
      </g>`;
  }
}

/** 渲染场景中一件可交互小物品（小物件按外观补足最小触控面，保留至少 22 个世界单位） */
export function renderSceneItemSVG(
  item: SceneItemInstance,
  pose: ResolvedItemPose,
  opts: { picked: boolean; playing: boolean; sortY?: number },
): string {
  if (!pose.visible) return '';
  const def = SCENE_ITEM_DEF_MAP.get(item.defId);
  if (!def) return '';
  const art = renderSceneItemArtwork(item.defId, opts.playing && def.kind === 'music');
  const ring = opts.picked
    ? `<circle cx="0" cy="-10" r="18" fill="rgba(253,224,71,0.34)" stroke="#EC4899" stroke-width="2.2" stroke-dasharray="5 3"/>`
    : '';
  const defaultSortY = pose.inHand ? pose.y + 42 : pose.inContainer ? pose.y + 18 : pose.y + 2 + pose.stackIndex * 0.2;
  const sortY = opts.sortY ?? defaultSortY;
  return `<g class="room-scene-item${opts.picked ? ' is-picked' : ''}${pose.inHand ? ' is-in-hand' : ''}${pose.inContainer ? ' is-in-container' : ''}" data-scene-item="${item.instanceId}" data-item-def="${item.defId}" data-word-en="${def.en}" data-word-zh="${def.zh}" data-sort-y="${sortY.toFixed(1)}" tabindex="0" role="button" aria-pressed="${opts.picked ? 'true' : 'false'}" aria-label="${def.en} ${def.zh}" transform="translate(${pose.x.toFixed(1)} ${pose.y.toFixed(1)})">
    ${def.kind === 'ball' ? '<circle data-scene-hit="" cx="0" cy="-10" r="12" fill="transparent"/>'
      : def.kind === 'plush' ? '<ellipse data-scene-hit="" cx="0" cy="-12" rx="13" ry="15" fill="transparent"/>'
      : `<rect data-scene-hit="" x="-13" y="${def.kind === 'music' ? -25 : -19}" width="26" height="${def.kind === 'music' ? 27 : 22}" rx="4" fill="transparent"/>`}
    ${ring}
    ${art}
  </g>`;
}

/** 拿取/拖拽小物品时高亮合法放置锚点（不拦截事件） */
export function renderDropTargetHighlightsSVG(
  anchors: readonly AnchorSpec[],
  active: boolean,
  playerPos?: { x: number; y: number },
  petPos?: { x: number; y: number },
): string {
  if (!active) return '';
  const spots: string[] = [];
  for (const a of anchors) {
    spots.push(
      `<g class="drop-target-ring" pointer-events="none" transform="translate(${a.x.toFixed(1)} ${a.y.toFixed(1)})">
        <circle r="20" fill="rgba(52,211,153,0.18)" stroke="#10B981" stroke-width="2.2" stroke-dasharray="5 4"/>
      </g>`,
    );
  }
  if (playerPos) {
    spots.push(
      `<g class="drop-target-ring" pointer-events="none" transform="translate(${playerPos.x.toFixed(1)} ${(playerPos.y - 42).toFixed(1)})">
        <circle r="24" fill="rgba(244,114,182,0.18)" stroke="#EC4899" stroke-width="2.2" stroke-dasharray="5 4"/>
      </g>`,
    );
  }
  if (petPos) {
    spots.push(
      `<g class="drop-target-ring" pointer-events="none" transform="translate(${petPos.x.toFixed(1)} ${(petPos.y - 18).toFixed(1)})">
        <circle r="20" fill="rgba(168,85,247,0.18)" stroke="#A855F7" stroke-width="2.2" stroke-dasharray="5 4"/>
      </g>`,
    );
  }
  return `<g class="layer-drop-hints" data-layer="drop-hints" pointer-events="none">${spots.join('')}</g>`;
}
