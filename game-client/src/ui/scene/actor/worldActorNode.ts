/**
 * 世界里的「人物 / 宠物」节点统一构造（41 号 §2.1：四张物理地图共用同一套角色呈现）。
 *
 * 节点结构与小屋完全一致（SceneRenderer 的增量契约也按它设计）：
 *   <g class="room-character" data-facing transform="translate(x y)">
 *     <rect 触控热区/>
 *     <g class="char-flip"><g class="char-anim"><g class="char-art">四向人物内层 SVG</g></g></g>
 *   </g>
 * - 朝向切换只改 data-facing / 翻转，四向画面在挂载时一次画好，不在移动时重建子树；
 * - 世界比例统一 0.265（人物约 106 世界单位高），超市 / 银行 / 小镇 / 小屋不再各定各的；
 * - 外观 key 不含坐标；换装、制服、坐姿变化才重画内层。
 * 场景只管提交位置与外观，不自己拼节点。
 * 57 号 R2：画布尺寸、脚点、世界比例在这里是唯一的一份（actorWorldBounds / actorSubparts），
 * 角色姿态快照（npcProjection.actorPoseSnapshot）按它们算包围盒，场景不再手拼交给渲染器的部件对象。
 */
import type { Content } from '../../../core/content';
import { SLOTS, type FacingDir, type HumanBodyProfileId, type Look, type NpcUniform, type PetKind } from '../../../core/types';
import { renderCharacter4DirInner, renderCharacterSVG, type ActorGesture, type CharacterProp, type CharacterRenderOptions } from '../../../renderers/actor/character';
import { renderSkuCargoCrate } from '../../../renderers/fixtures/marketFixtures';
import type { CharacterEquippedBagsView } from '../../../renderers/inventory/bagArt';
import { applyClothingSelection, isEmptySlotId } from '../../../../../shared/actor/clothing';
import type { OutdoorPresentation } from '../../../core/scene/actor/outdoorPresentation';
import { renderPet4DirInner } from '../../../renderers/actor/pets';
import type { MountedEntitySubparts, SceneRenderer, WorldBoundingBox } from '../rendering/sceneRenderer';
import { sharedSvgTemplateCache } from '../rendering/svgCache';

import { actorArtTransform, HOME_INDOOR_PROFILE, WORLD_HUMAN_ART, WORLD_HUMAN_FRAME, type ActorArtFrame, type IndoorActorProfile } from '../../../core/scene/actor/indoorActorProfile';

/** 世界里人物与宠物的统一比例：320×400 的角色画布 × 0.265 ≈ 106 高 */
export const WORLD_ACTOR_SCALE = WORLD_HUMAN_FRAME.scale;
/** 宠物画布 100×100 的世界比例（和小屋一致） */
export const PET_ACTOR_SCALE = HOME_INDOOR_PROFILE.pet.scale;
/** 人物美术画布和脚点在画布里的位置（artEl 的 translate 把它挪到节点原点） */
export const HUMAN_ART = WORLD_HUMAN_ART;
/** 宠物美术画布和脚点（画布底边中点） */
export const PET_ART = HOME_INDOOR_PROFILE.pet;
export type ActorArtKind = 'human' | 'pet';
const SVG_NS = 'http://www.w3.org/2000/svg';

/** 某类角色在世界里的画面比例（世界单位 / 美术单位） */
export function actorScaleOf(kind: ActorArtKind, profile?: IndoorActorProfile): number {
  return frameOf(kind, profile).scale;
}

function frameOf(kind: ActorArtKind, profile?: IndoorActorProfile): ActorArtFrame {
  return profile?.[kind] ?? (kind === 'pet' ? PET_ART : WORLD_HUMAN_FRAME);
}

/**
 * 角色画面相对脚点的世界包围盒：美术画布 × 比例。只给可见性裁剪和命中参考用，不是碰撞体
 * （碰撞占地来自 locomotion / 体型，见 57 号 §3.4：衣装、头发、树冠都不放大地面阻挡）。
 */
export function actorWorldBounds(kind: ActorArtKind, scale?: number, profile?: IndoorActorProfile): WorldBoundingBox {
  const art = frameOf(kind, profile);
  scale ??= art.scale;
  return { offsetX: -art.footX * scale, offsetY: -art.footY * scale, width: art.width * scale, height: art.height * scale };
}

/** 把角色节点交给 SceneRenderer 时要的部件（根节点、翻转层、起伏层）；六个场景以前各自手拼这个对象 */
export function actorSubparts(node: WorldActorNode): MountedEntitySubparts {
  return { root: node.root, flipEl: node.flipEl, animEl: node.animEl, artEl: node.artEl, appearanceKey: node.appearanceKey };
}

import type { Pose as HumanPose } from '../../../core/types';

export interface HumanActorArt {
  readonly look: Partial<Look> | null;
  readonly bodyProfile?: HumanBodyProfileId;
  readonly uniform?: NpcUniform;
  readonly equippedBags?: CharacterEquippedBagsView;
  /** Reuse the same palm sockets as a held room item. Real equipment takes precedence. */
  readonly handItems?: CharacterRenderOptions['handItems'];
  readonly prop?: CharacterProp;
  /** 席地 / 椅子坐姿 */
  readonly seated?: boolean;
  /** 显式指定静态纸娃娃姿态（站/挥手/转圈/跳跃/坐姿）；设置后由渲染层切换至对应姿态纹理而非普通步态 rig */
  readonly bodyPose?: HumanPose;
  /** 坐姿画面的朝向（renderCharacterSVG 内部对 left 自带镜像，调用方不要再翻 flipEl） */
  readonly seatedFacing?: FacingDir;
  /** Scale seated profiles about the board contact when a physical surface is supplied. */
  readonly seatContact?: boolean;
  /** 手持 / 推车载货里的具体商品 SKU id（画真实商品原画，不画通用纸箱） */
  readonly cargoSkus?: readonly string[];
  /** 正面招手（被玩家叫住时），或一个真实手势（48 号：握方向盘 `steer`、刷卡 `tap_card`；只在正面画面里画） */
  readonly gesture?: Exclude<ActorGesture, 'none'>;
  /** 站姿工作动作沿用四向手掌锚点。坐姿和原驾驶手势保持正面。 */
  readonly directionalGesture?: boolean;
  /** 随身标记：手提包放进了购物车（挂在人物旁边的小提示牌） */
  readonly badge?: 'bag-in-cart';
}

/** A temporary outdoor layer keeps the same sockets and appearance key as equipped art. */
export function outdoorActorArt(art:HumanActorArt, outdoor?:OutdoorPresentation):HumanActorArt {
  if (!outdoor || !art.look?.outfit || art.seated || art.uniform || art.prop && art.prop!=='none' || art.cargoSkus?.length) return art;
  const {outfit}=art.look, bags=art.equippedBags;
  const handsFree=!art.handItems?.left && !art.handItems?.right && !art.gesture &&
    !bags?.leftHandBag && !bags?.rightHandBag && !bags?.leftHandheldId && !bags?.rightHandheldId &&
    (bags ? true : isEmptySlotId(outfit.bag) && isEmptySlotId(outfit.wand));
  const look=outdoor.outerwear && outdoor.outerwear!==outfit.outerwear
    ? {...art.look,outfit:applyClothingSelection(outfit,'outerwear',outdoor.outerwear)} : art.look;
  if (handsFree && outdoor.umbrella) return {...art,look,equippedBags:{...bags,rightHandheldId:'umbrella_basic'}};
  if (handsFree && outdoor.watering) return {...art,look,gesture:'water',directionalGesture:true};
  return look===art.look ? art : {...art,look};
}

export interface WorldActorNode {
  readonly root: SVGGElement;
  readonly flipEl: SVGGElement;
  readonly animEl: SVGGElement;
  readonly appearanceKey?: string;
  readonly artEl: SVGGElement;
}

export interface ActorNodeOptions {
  readonly content: Content;
  /** 根节点的 class（场景自己的状态样式挂在这上面） */
  readonly cls: string;
  /** 触控热区（相对脚点）；省略 = 不可点的身体轮廓 */
  readonly hit?: { x: number; y: number; width: number; height: number };
  /** 写到根节点上的属性（data-*、role、aria-label、tabindex） */
  readonly attrs?: Readonly<Record<string, string>>;
  readonly assetKey: string;
  readonly profile?: IndoorActorProfile;
}

function wrap(inner: string, opts: ActorNodeOptions, frame: ActorArtFrame): WorldActorNode {
  const root = document.createElementNS(SVG_NS, 'g');
  root.setAttribute('class', opts.cls);
  for (const [k, v] of Object.entries(opts.attrs ?? {})) root.setAttribute(k, v);
  const hitRatio = frame.scale / WORLD_ACTOR_SCALE;
  const hit = opts.hit ?? { x: -24 * hitRatio, y: -98 * hitRatio, width: 48 * hitRatio, height: 102 * hitRatio };
  const hitRect = document.createElementNS(SVG_NS, 'rect');
  hitRect.setAttribute('x', hit.x.toFixed(1));
  hitRect.setAttribute('y', hit.y.toFixed(1));
  hitRect.setAttribute('width', hit.width.toFixed(1));
  hitRect.setAttribute('height', hit.height.toFixed(1));
  hitRect.setAttribute('fill', 'transparent');
  hitRect.setAttribute('class', 'actor-hit');
  const flipEl = document.createElementNS(SVG_NS, 'g');
  flipEl.setAttribute('class', 'char-flip');
  const animEl = document.createElementNS(SVG_NS, 'g');
  animEl.setAttribute('class', 'char-anim');
  const artEl = document.createElementNS(SVG_NS, 'g');
  artEl.setAttribute('class', 'char-art');
  artEl.setAttribute('transform', actorArtTransform(frame));
  artEl.innerHTML = inner;
  animEl.appendChild(artEl);
  flipEl.appendChild(animEl);
  root.append(hitRect, flipEl);
  return { root, flipEl, animEl, artEl };
}

const strip = (svg: string): string => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

/** 人物外观 key：只含影响画面的参数，绝不含坐标 */
export function humanActorArtKey(art: HumanActorArt, profile?: IndoorActorProfile): string {
  const app = art.look?.appearance;
  const o = art.look?.outfit;
  const bags = art.equippedBags;
  // 47 号 §4.3：key 覆盖全部影响画面的参数——肤色、眼睛、体型、全部造型槽位（含袜子 / 手套）、体型预设、制服、道具、姿态、
  // 手势、随身标记，以及每只包具的款式 / 皮肤 / 实例（模板里写了 data-bag-id，同款不同实例不能共用）与左右手物品。
  // 不含位置、时钟、随机 uid、无关库存。
  const bagPart = bags
    ? [
        bags.backBag ? `${bags.backBag.defId}:${bags.backBag.skinId ?? ''}:${bags.backBag.instanceId}` : '',
        bags.leftHandBag ? `${bags.leftHandBag.defId}:${bags.leftHandBag.skinId ?? ''}:${bags.leftHandBag.instanceId}` : '',
        bags.rightHandBag ? `${bags.rightHandBag.defId}:${bags.rightHandBag.skinId ?? ''}:${bags.rightHandBag.instanceId}` : '',
        bags.leftHandheldId ?? '',
        bags.rightHandheldId ?? '',
      ].join(',')
    : '';
  return (art.bodyPose ? `pose=${art.bodyPose}|` : '') + [
    profile?.id ?? '', app?.skin ?? '', app?.eyes ?? '', app?.bodyType ?? 'girl',
    app?.styling?.hair ?? '', app?.styling?.face ?? '', app?.styling?.accessory ?? '',
    o ? SLOTS.map((slot) => o[slot] ?? '').join('|') : '',
    art.bodyProfile ?? '', art.uniform ?? '', art.prop ?? 'none', art.seated ? 'sit' : 'stand', art.seated ? (art.seatedFacing ?? 'down') : '', art.seatContact ? 'hip' : '',
    (art.cargoSkus ?? []).join(','), art.gesture ?? 'none', art.directionalGesture ? 'four-directions' : '', art.badge ?? 'none', bagPart,
    art.handItems?.left??'', art.handItems?.right??'',
  ].join('#');
}

/** 画人物内层（四向站立，或单一坐姿画面） */
function humanInner(content: Content, art: HumanActorArt): string {
  // 真实手势（握方向盘、刷卡）：交给肢体解析器画到掌心锚点上；招手沿用原来的招手姿态
  const gesture = art.gesture === 'wave' && !art.seated ? undefined : art.gesture;
  const cargoSkus = art.cargoSkus?.length ? art.cargoSkus : undefined;
  // 非推车 / 非抱箱姿势但仍有剩余货物时，在胸前画一小筐具体 SKU（推车与抱箱已由 propSVG 自带 SKU 货筐）
  // 抱箱（prop==='box'）与推车（prop==='trolley'）已由 propSVG 自带 SKU 货筐，只有非这两种持物状态才在胸前补一小筐
  const handCargoMarkup = cargoSkus && art.prop !== 'trolley' && art.prop !== 'box' && gesture !== 'hold_box'
    ? `<g transform="translate(160 276)">${renderSkuCargoCrate(cargoSkus, { scale: 0.95 })}</g>`
    : '';
  if (art.bodyPose && !art.seated) {
    const dirBody = renderCharacter4DirInner(art.look, content, {
      pose: art.bodyPose, expression: 'smile', bodyProfile: art.bodyProfile,
      uniform: art.uniform, prop: art.prop, equippedBags: art.equippedBags, handItems: art.handItems, ...(cargoSkus ? { cargoSkus } : {}),
    });
    return `${art.badge === 'bag-in-cart' ? `${dirBody}${BAG_IN_CART_BADGE}` : dirBody}${handCargoMarkup}`;
  }
  if (art.seated || (gesture && !art.directionalGesture)) {
    return strip(renderCharacterSVG(art.look, content, {
      pose: art.seated ? 'sit' : 'stand', expression: 'smile', facing: art.seated ? (art.seatedFacing ?? 'down') : 'down', bodyProfile: art.bodyProfile,
      seatContact: art.seatContact, shadow: art.seatContact ? false : undefined,
      uniform: art.uniform, prop: art.prop, equippedBags: art.equippedBags, handItems:art.handItems, gesture, ...(cargoSkus ? { cargoSkus } : {}),
    })) + handCargoMarkup;
  }
  const body = renderCharacter4DirInner(art.look, content, {
    pose: art.gesture==='wave'?'wave':'stand', expression: 'smile', bodyProfile: art.bodyProfile,
    uniform: art.uniform, prop: art.prop, equippedBags: art.equippedBags, handItems:art.handItems, gesture, ...(cargoSkus ? { cargoSkus } : {}),
  });
  return `${art.badge === 'bag-in-cart' ? `${body}${BAG_IN_CART_BADGE}` : body}${handCargoMarkup}`;
}

/** 「手提包放进车篮了」的小提示牌（超市顺手借车组合动作的可见反馈） */
const BAG_IN_CART_BADGE =
  '<g class="cart-personal-bag-marker" data-bag-in-cart="true" transform="translate(26 -42)">' +
  '<rect x="-8" y="-9" width="16" height="16" rx="4" fill="#F472B6" stroke="#BE185D" stroke-width="1.4"/>' +
  '<path d="M-4 -9Q0 -14 4 -9" fill="none" stroke="#BE185D" stroke-width="1.4"/></g>';

/** 画人物内层 SVG 片段（纯函数：缩略图、测试与 applyHumanArt 共用同一份画法） */
export function humanActorInnerMarkup(content: Content, art: HumanActorArt): string {
  return humanInner(content, art);
}

/** 按外观 key 重画人物内层（经共享模板缓存，同一外观全镇只渲染一次） */
export function updateHumanArt(renderer: SceneRenderer, id: string, content: Content, art: HumanActorArt, key: string): void {
  const node = renderer.getNode(id);
  if (node) registerHumanRigMeta(node, humanArtToRigMeta(content, art));
  renderer.updateAppearance(id, key, () => sharedSvgTemplateCache.getOrCreate(`actor:${key}`, () => humanInner(content, art)));
}

/** 创建一个人物节点（小屋、小镇、超市、银行的主角与全部人类 NPC 共用） */
export function createHumanActorNode(content: Content, art: HumanActorArt, opts: ActorNodeOptions): WorldActorNode & { appearanceKey: string } {
  const appearanceKey = humanActorArtKey(art, opts.profile);
  const node = wrap(sharedSvgTemplateCache.getOrCreate(`actor:${appearanceKey}`, () => humanInner(content, art)), opts, frameOf('human', opts.profile));
  markActorArtKind(node.root, 'human');
  registerHumanRigMeta(node.root, humanArtToRigMeta(content, art));
  return { ...node, appearanceKey };
}

// ───────────────────── 76 号：世界 Pixi 角色部件源元数据注册（WeakMap，零 DOM 写入） ─────────────────────

export interface HumanRigMeta {
  readonly content: Content;
  readonly look: Partial<Look> | null;
  readonly bodyProfile?: HumanBodyProfileId;
  readonly uniform?: NpcUniform;
  readonly equippedBags?: CharacterEquippedBagsView;
  readonly handItems?: CharacterRenderOptions['handItems'];
  readonly prop?: CharacterProp;
  readonly gesture?: Exclude<ActorGesture, 'none'>;
  readonly directionalGesture?: boolean;
  readonly cargoSkus?: readonly string[];
  readonly seatContact?: boolean;
  readonly rigCapable: boolean;
}

const humanRigMetaMap = new WeakMap<Element, HumanRigMeta>();
const actorArtKindMap = new WeakMap<Element, 'human' | 'pet'>();

export function markActorArtKind(root: Element, kind: 'human' | 'pet'): void {
  actorArtKindMap.set(root, kind);
}

export function actorArtKindOf(root: Element): 'human' | 'pet' | undefined {
  return actorArtKindMap.get(root);
}

export function registerHumanRigMeta(root: Element, meta: HumanRigMeta): void {
  humanRigMetaMap.set(root, meta);
  actorArtKindMap.set(root, 'human');
}

export function humanRigMetaOf(root: Element): HumanRigMeta | undefined {
  return humanRigMetaMap.get(root);
}

/** HumanActorArt → renderCharacterRigPartSources 可消费的纯参数元数据与 rig 适用性判定 */
export function humanArtToRigMeta(content: Content, art: HumanActorArt): HumanRigMeta {
  const gesture = art.gesture === 'wave' && !art.seated ? undefined : art.gesture;
  const rigCapable = !art.seated && !art.seatContact && !gesture && (!art.prop || art.prop === 'none') && !art.cargoSkus?.length && art.directionalGesture !== true;
  return {
    content,
    look: art.look,
    bodyProfile: art.bodyProfile,
    uniform: art.uniform,
    equippedBags: art.equippedBags,
    handItems: art.handItems,
    prop: art.prop,
    gesture: art.gesture,
    directionalGesture: art.directionalGesture,
    cargoSkus: art.cargoSkus,
    seatContact: art.seatContact,
    rigCapable,
  };
}

/** 小屋主角（renderHomePlayerAnimInnerSVG 同源外观）注册 rig 部件源参数；静态动作态切同源姿态纹理 */
export function registerHomePlayerRigMeta(
  root: Element,
  content: Content,
  opts: { look: Look; action: string; charGesture?: ActorGesture; equippedBags?: CharacterEquippedBagsView; handItems?: CharacterRenderOptions['handItems']; carryingKitchenTray?: boolean },
): void {
  const freePose = opts.action === 'stand' || opts.action === 'sleep';
  const rigCapable = freePose && (!opts.charGesture || (opts.charGesture as string) === 'none') && !opts.carryingKitchenTray;
  registerHumanRigMeta(root, {
    content,
    look: opts.look,
    equippedBags: opts.equippedBags,
    handItems: opts.handItems,
    rigCapable,
  });
}

export interface PetActorArt {
  readonly kind: PetKind;
  readonly accessory?: string;
  readonly color?: string;
}

export function petActorArtKey(art: PetActorArt): string {
  return `${art.kind}#${art.accessory ?? ''}#${art.color ?? ''}`;
}

function petInner(content: Content, art: PetActorArt): string {
  const def = content.petDef(art.kind);
  return def
    ? renderPet4DirInner(art.kind, def, { accessory: art.accessory, color: art.color })
    : '';
}

/** 只替换四向美术，保留宠物的落脚点、动作和跟随绑定。外观键未变化时渲染器不重画。 */
export function updatePetArt(renderer: Pick<SceneRenderer, 'updateAppearance'>, id: string, content: Content, art: PetActorArt): void {
  renderer.updateAppearance(id, petActorArtKey(art), () => petInner(content, art));
}

/** 创建宠物节点；宠物画布 100×100，世界比例与小屋一致（PET_ACTOR_SCALE） */
export function createPetActorNode(content: Content, art: PetActorArt, opts: ActorNodeOptions): WorldActorNode & { appearanceKey: string } {
  const appearanceKey = petActorArtKey(art);
  const node = wrap(petInner(content, art), { ...opts, hit: opts.hit ?? { x: -26, y: -52, width: 52, height: 56 } }, frameOf('pet', opts.profile));
  markActorArtKind(node.root, 'pet');
  return { ...node, appearanceKey };
}
