import { equippedBagsViewOfSave } from '../../../core/inventory/inventory';
import type { Game } from '../../../game';
import type { CharacterEquippedBagsView } from '../../../renderers/inventory/bagArt';
import type { SceneScope } from '../../scope';

/** 同次挂载的各个角色视图只共享装备投影。姿势、手势、制服与穿搭仍由各视图实时读取。 */
export function createEquippedBagsView(
  game: Pick<Game, 's' | 'sessionGeneration' | 'subscribe'>,
  scope: SceneScope,
): () => CharacterEquippedBagsView {
  let cached: {
    save: Game['s'];
    generation: number;
    physical: Game['s']['inventory']['physical'];
    revision: number | undefined;
    view: CharacterEquippedBagsView;
  } | undefined;
  // 同一份存档也会原位更新。通知只标记失效，连续动作等下次真正绘制时才重新投影。
  const invalidate = () => { cached = undefined; };
  const unsubscribe = game.subscribe(invalidate);
  scope.own(() => { unsubscribe(); invalidate(); });

  return () => {
    const save = game.s;
    if (!scope.active) return equippedBagsViewOfSave(save);
    const generation = game.sessionGeneration;
    const physical = save.inventory.physical;
    const revision = physical?.revision;
    if (!cached || cached.save !== save || cached.generation !== generation ||
        cached.physical !== physical || cached.revision !== revision) {
      cached = { save, generation, physical, revision, view: Object.freeze(equippedBagsViewOfSave(save)) };
    }
    return cached.view;
  };
}
