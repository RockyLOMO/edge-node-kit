import type {
  AdapterCapabilities,
  CaseDef,
  Facing,
  FrameSample,
  ScenarioAdapter,
} from '../core/types.js';

/**
 * Non-actor baseline adapter #1: Automatic Door (approach -> open -> pass -> close).
 * Demonstrates framework reuse without any character skeleton or garment slots.
 */
export class AutoDoorAdapter implements ScenarioAdapter {
  readonly id = 'adapter-auto-door';
  readonly version = '1.0.0';
  readonly capabilities: AdapterCapabilities = {
    supportedKinds: ['environment', 'entity'],
    supportedActions: ['auto_door_cycle'],
    supportedTimelines: ['transition'],
    probes: ['anchors', 'collision', 'state'],
  };

  private frame = 0;
  private tMs = 0;
  private totalFrames = 16;
  public resetCount = 0;
  public disposeCount = 0;

  async setup(testCase: CaseDef, _signal: AbortSignal): Promise<void> {
    this.frame = 0;
    this.tMs = 0;
    this.totalFrames = Math.max(16, testCase.timeline.minFrames);
  }

  async start(_actionId: string): Promise<void> {
    this.frame = 0;
    this.tMs = 0;
  }

  async step(dtMs: number): Promise<void> {
    this.frame += 1;
    this.tMs += dtMs;
  }

  async observe(): Promise<FrameSample> {
    const progress = this.frame / Math.max(1, this.totalFrames - 1);
    let doorState = 'closed';
    let openRatio = 0;
    const events: string[] = [];

    if (this.frame === 1) events.push('approach');
    if (this.frame === Math.floor(this.totalFrames * 0.25)) events.push('door_open');
    if (this.frame === Math.floor(this.totalFrames * 0.5)) events.push('pass_through');
    if (this.frame === this.totalFrames - 1) events.push('door_close');

    if (progress < 0.25) {
      doorState = 'opening';
      openRatio = progress / 0.25;
    } else if (progress < 0.7) {
      doorState = 'open';
      openRatio = 1;
    } else if (progress < 0.95) {
      doorState = 'closing';
      openRatio = Math.max(0, 1 - (progress - 0.7) / 0.25);
    } else {
      doorState = 'closed';
      openRatio = 0;
    }

    const leafOffset = openRatio * 32;
    return {
      frame: this.frame,
      tMs: this.tMs,
      events,
      anchors: [
        { id: 'door_frame_left', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'auto_door', visible: true, zIndex: 1 },
        { id: 'door_leaf_left', p: { x: -leafOffset, y: 0, space: 'svg' }, ownerId: 'auto_door', visible: true, zIndex: 2 },
        { id: 'door_leaf_right', p: { x: 64 + leafOffset, y: 0, space: 'svg' }, ownerId: 'auto_door', visible: true, zIndex: 2 },
      ],
      root: { x: 0, y: 0, space: 'world' },
      state: {
        doorState,
        openRatio,
        penetration: 0,
        // 连续采样的 case：视觉审阅必须覆盖这些关键帧（开始、开门、通过、关门）
        keyFrames: [0, Math.floor(this.totalFrames * 0.25), Math.floor(this.totalFrames * 0.5), this.totalFrames - 1],
      },
      artifactId: `door-frame-${String(this.frame).padStart(3, '0')}`,
    };
  }

  async reset(): Promise<void> {
    this.resetCount += 1;
    this.frame = 0;
    this.tMs = 0;
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}

/**
 * Non-actor baseline adapter #2: Bus Vehicle (straight -> 90° turn -> stop -> depart).
 * Demonstrates trajectory, 180°/-180° heading wraparound, and stop-state transitions.
 */
export class BusVehicleAdapter implements ScenarioAdapter {
  readonly id = 'adapter-bus-vehicle';
  readonly version = '1.0.0';
  readonly capabilities: AdapterCapabilities = {
    supportedKinds: ['entity'],
    supportedActions: ['bus_route_segment'],
    supportedTimelines: ['path', 'transition'],
    probes: ['anchors', 'trajectory', 'state', 'pose', 'collision'],
  };

  private frame = 0;
  private tMs = 0;
  private totalFrames = 20;
  private stepMs = 16;
  public resetCount = 0;
  public disposeCount = 0;

  async setup(testCase: CaseDef, _signal: AbortSignal): Promise<void> {
    this.frame = 0;
    this.tMs = 0;
    this.totalFrames = Math.max(16, testCase.timeline.minFrames);
  }

  async start(_actionId: string): Promise<void> {
    this.frame = 0;
    this.tMs = 0;
  }

  async step(dtMs: number): Promise<void> {
    this.frame += 1;
    this.tMs += dtMs;
    this.stepMs = dtMs;
  }

  async observe(): Promise<FrameSample> {
    const events: string[] = [];
    if (this.frame === 0) events.push('depart');
    if (this.frame === 8) events.push('turn');
    if (this.frame === 14) events.push('stop_arrive');
    if (this.frame === 16) events.push('door_open');
    if (this.frame === this.totalFrames - 1) events.push('depart_stop');

    // Straight along +X, smooth turn crossing 180/-180 deg, then stop
    const x = this.frame <= 14 ? this.frame * 2 : 28;
    const y = this.frame <= 8 ? 0 : this.frame <= 14 ? (this.frame - 8) * 0.5 : 3;
    const headingDeg =
      this.frame < 8 ? 175 : this.frame <= 12 ? -175 + (this.frame - 8) * 5 : -155;

    const plannedTrace = Array.from({ length: this.totalFrames }, (_, idx) => ({
      x: idx <= 14 ? idx * 2 : 28,
      y: idx <= 8 ? 0 : idx <= 14 ? (idx - 8) * 0.5 : 3,
      space: 'world' as const,
    }));

    return {
      frame: this.frame,
      tMs: this.tMs,
      events,
      anchors: [
        { id: 'bus_chassis', p: { x: 100, y: 80, space: 'svg' }, ownerId: 'bus', visible: true, zIndex: 2 },
        { id: 'bus_wheel_front', p: { x: 100.2, y: 80, space: 'svg' }, ownerId: 'bus', visible: true, zIndex: 3 },
      ],
      root: { x, y, space: 'world' },
      plannedTrace,
      state: {
        moving: this.frame < 14 || this.frame === this.totalFrames - 1,
        penetration: 0,
        angles: { heading: headingDeg },
        // 计划轨迹的时间轴：D03 按 tMs 对齐计划点和实际位置，不按数组下标
        plannedTraceTMs: plannedTrace.map((_, idx) => idx * this.stepMs),
        // 连续采样的 case：视觉审阅必须覆盖这些关键帧（起步、转弯、到站、开门、离站）
        keyFrames: [0, 8, 14, 16, this.totalFrames - 1],
      },
      artifactId: `bus-frame-${String(this.frame).padStart(3, '0')}`,
    };
  }

  async reset(): Promise<void> {
    this.resetCount += 1;
    this.frame = 0;
    this.tMs = 0;
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}

/**
 * Generic human/animal gait & trajectory adapter supporting 32-phase cycle seek + seam.
 */
export class ActorTrajectoryAdapter implements ScenarioAdapter {
  readonly id = 'adapter-actor-trajectory';
  readonly version = '1.0.0';
  readonly capabilities: AdapterCapabilities = {
    supportedKinds: ['human', 'animal'],
    supportedActions: ['walk', 'run', 'hold_walk'],
    supportedFacings: ['up', 'down', 'left', 'right'],
    supportedTimelines: ['cycle', 'path'],
    // 探针 id 与 assertions 的 ASSERTION_PROBES 对齐：contact = 支撑接触窗，layers = 可见层证据，pose = 关节角
    probes: ['anchors', 'trajectory', 'contact', 'bones', 'pose', 'layers', 'state'],
  };

  private frame = -1;
  private phase = 0;
  private facing: Facing = 'down';
  public resetCount = 0;
  public disposeCount = 0;

  async setup(testCase: CaseDef, _signal: AbortSignal): Promise<void> {
    this.frame = -1;
    this.phase = 0;
    this.facing = testCase.view.facing ?? 'down';
  }

  async start(_actionId: string): Promise<void> {
    this.frame = -1;
  }

  async seek(phase: number): Promise<void> {
    this.frame += 1;
    this.phase = phase;
  }

  async observe(): Promise<FrameSample> {
    const rad = this.phase * Math.PI * 2;
    const swingDeg = Math.sin(rad) * 20;
    const boneLen = 20;
    const radAngle = (swingDeg * Math.PI) / 180;

    const handZ = this.facing === 'up' ? 5 : 3;
    const torsoZ = 4;

    return {
      frame: this.frame,
      tMs: this.frame * 16,
      phase: this.phase,
      cycle: this.phase >= 1 ? 1 : 0,
      events: [],
      anchors: [
        { id: 'wrist_socket', p: { x: 50, y: 60, space: 'svg' }, ownerId: 'actor', visible: true, zIndex: 3 },
        { id: 'hand_root', p: { x: 50.1, y: 60.1, space: 'svg' }, ownerId: 'actor', visible: true, zIndex: handZ },
        { id: 'torso', p: { x: 50, y: 50, space: 'svg' }, ownerId: 'actor', visible: true, zIndex: torsoZ },
        { id: 'item_grip', p: { x: 50.3, y: 60.2, space: 'svg' }, ownerId: 'prop', visible: true, zIndex: handZ + 1 },
        { id: 'hip', p: { x: 50, y: 70, space: 'svg' }, ownerId: 'actor', visible: true, zIndex: 3 },
        {
          id: 'knee',
          p: { x: 50 + Math.sin(radAngle) * boneLen, y: 70 + Math.cos(radAngle) * boneLen, space: 'svg' },
          ownerId: 'actor',
          visible: true,
          zIndex: 3,
        },
        { id: 'support_foot', p: { x: 10, y: 0, space: 'world' }, ownerId: 'actor', visible: true, zIndex: 2 },
      ],
      root: { x: this.frame * 1.6, y: 0, space: 'world' },
      state: {
        moving: true,
        grounded: this.phase < 0.5,
        penetration: 0,
        angles: {
          leftLeg: swingDeg,
          rightLeg: -swingDeg,
        },
      },
      artifactId: `actor-frame-${String(this.frame).padStart(3, '0')}`,
    };
  }

  async reset(): Promise<void> {
    this.resetCount += 1;
    this.frame = -1;
    this.phase = 0;
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}
