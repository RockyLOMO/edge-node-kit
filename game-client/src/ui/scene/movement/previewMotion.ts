import { HOME_INDOOR_PROFILE } from '../../../core/scene/actor/indoorActorProfile';
import { pushedBodyPoint } from '../../../core/scene/movement/actorFootprints';
import { ActorMotionController } from '../../../core/scene/movement/actorMotion';
import { DEFAULT_HUMAN_RUN_SCALE, perspectiveSpeedScale, runScaleOf } from '../../../core/scene/movement/biomechanics';
import type { FootprintKind, FootprintSurface } from '../../../core/scene/movement/footsteps';
import type { GaitKind } from '../../../core/scene/movement/gait';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../core/scene/navigation/spatialAnchors';
import type { FacingDir } from '../../../core/types';

const ORIGIN = { x: 0, y: 0 };

/** 原地人物预览。SVG 与控制器共用室内比例，转身只改变下一段虚拟路程的方向。 */
export class HumanPreviewMotion {
  readonly scale = HOME_INDOOR_PROFILE.human.scale;
  private readonly controller = new ActorMotionController();
  private position = ORIGIN;
  private elapsed = 0;

  constructor(private readonly key: string, private readonly surface: FootprintSurface) {}

  advance(gait: GaitKind, facing: FacingDir, kind: FootprintKind, dt: number) {
    const { x, y } = pushedBodyPoint(ORIGIN, facing, 1);
    const perspective25d = gait === 'skip';
    const speed = gait === 'run'
      ? ACTOR_JOG_SPEED * runScaleOf(DEFAULT_HUMAN_RUN_SCALE, x, y)
      : ACTOR_WALK_SPEED * (perspective25d ? perspectiveSpeedScale(x, y) : 1);
    this.elapsed += dt;
    this.position = pushedBodyPoint(this.position, facing, speed * dt / 1000);
    this.controller.advance({
      key: this.key, surface: this.surface, kind, gait, moving: true, visible: true,
      humanScale: this.scale, perspective25d, runScale: DEFAULT_HUMAN_RUN_SCALE, ...this.position,
    }, this.elapsed);
    return this.controller.state;
  }
}
