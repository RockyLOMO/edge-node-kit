import type { SceneServiceHost } from '../../ui/scene/service/serviceRuntime';
import type { Game } from '../../game';
import type { ItemDef, Look, Pose } from '../../core/types';
import type { CharacterEquippedBagsView } from '../../renderers/inventory/bagArt';
import type { SceneScope } from '../../ui/scope';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';

/** A visit owns its trial, trolley and current point. Activities get no way to teleport or grant goods. */
export interface BoutiqueContext {
  readonly game: Game;
  readonly host: SceneServiceHost;
  readonly scope: SceneScope;
  readonly runtime: SceneRuntime;
  readonly stage: HTMLElement;
  readonly station: string;
  readonly stars: Set<'left' | 'right'>;
  preview(): Look;
  previewGear(): { equipment:CharacterEquippedBagsView; petAccessory?:string; trial:boolean };
  setPreview(look: Look): void;
  addItem(item: ItemDef): boolean;
  addMaterial(id: string, quantity: number): boolean;
  walk(anchorId: string): Promise<boolean>;
  pose(pose?: Pose): void;
  parkPet(value: boolean): void;
  /** Stop world input while an activity owns gestures. Release on close or cancellation. */
  closeup(options?:{allowCamera?:boolean}): () => void;
  requestGuest(npcId: string): Promise<boolean>;
  guestWalk(anchorId: string): Promise<boolean>;
  guestPose(items: readonly ItemDef[]): void;
  moveStockCart(out: boolean): Promise<boolean>;
  cheerAudience(value: boolean): void;
  reserveAudience(ids: string[]): void;
  releaseAudience(): void;
  guestPending(): boolean;
  guestId(): string | undefined;
  releaseGuest(): void;
  active(): boolean;
  refresh(): void;
  /** 76 号单轨：获取当前主世界 PixiWorldRenderer（接 GPU 粒子 / 追光 / 闪光 / 角色容器矩阵动效） */
  getPixiWorld?: () => import('../../ui/scene/rendering/pixiWorldRenderer').PixiWorldRenderer | null;
  /** 试衣动作预览：驱动主世界 Pixi ActorPixiRig 原地走/跑步态（null 停止预览） */
  previewGait?(kind: 'walk' | 'run' | null): void;
  /** 不透明工作台面板打开时暂停后方世界渲染与提交，关闭时恢复并一次性 flush */
  setWorldCovered?(covered: boolean): void;
}
