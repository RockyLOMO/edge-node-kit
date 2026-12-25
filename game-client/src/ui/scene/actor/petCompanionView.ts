import type { PetFollower } from '../../../core/scene/movement/actorMovement';
import type { WorldActorNode } from './worldActorNode';

/** Bind stationary companion poses to the same SVG parts and action styles as the home actor. */
export function bindPetCompanionView(node: WorldActorNode, pet: PetFollower, allowMotion: () => boolean): () => void {
  node.root.classList.add('scene-companion');
  node.animEl.classList.add('pet-body-anim');
  let lastMode: string | undefined;
  let lastAction: string | undefined;
  return () => {
    const motion = allowMotion();
    const action = motion
      ? pet.animation ?? (pet.mode === 'observe' || pet.mode === 'wait_door' ? 'look' : '')
      : '';
    if (action !== lastAction) {
      node.root.dataset.anim = action;
      lastAction = action;
    }
    if (pet.mode !== lastMode) {
      node.root.dataset.petCompanionMode = pet.mode;
      lastMode = pet.mode;
    }
  };
}
