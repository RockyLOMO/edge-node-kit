import { PET_CANVAS_UNITS_PER_WORLD } from '../actor/petSpecies';

/** 人物与宠物共享落地数据，按落地点排序，index 保留画布槽位。 */
export function profile(distance: number, times: number[], stance: number, lift: number, bob: number, hind = stance) {
  return { distance, lift, bob, feet: times.map((at, i) => ({ at, index:i, stance: i < 2 ? stance : hind, side: (i % 2 ? 1 : -1) as 1 | -1 })).sort((a,b) => a.at-b.at) };
}
export type ContactProfile = ReturnType<typeof profile>;
export function validateProfile(p: ContactProfile, count: number) {
  if (![p.distance,p.lift,p.bob].every(Number.isFinite) || p.distance<=0 || p.lift<0 || p.bob<0 ||
      p.feet.length!==count || new Set(p.feet.map(f=>f.index)).size!==count ||
      p.feet.some(f=>!Number.isInteger(f.index)||f.index<0||f.index>=count||
        !(f.at>=0 && f.at<1 && f.stance>0 && f.stance<1))) throw new RangeError('Invalid motion contact profile');
}

/**
 * 摆动期的位置曲线 swingEase(u)，u ∈ [0, 1]：0 → 1，两端速度为 0（落地 / 离地那一瞬爪不往前窜），中间是匀速的平顶：
 * 前 SWING_EASE 段速度按平滑步进升到峰值，中段恒定，末段对称降回 0；峰值速度 = 平均的 1 / (1 − SWING_EASE) 倍（0.2 → 1.25 倍，
 * 平滑步进是 1.5 倍）。行程变成真实步幅后，摆动中段抬到最高的爪离肩 / 髋挂点只剩几个画布单位（兔快跳的前爪 8.2 抬起量对
 * 12.9 的挂点高度），爪从挂点正下方经过时腿方向角的变化率 = 水平速度 / 垂直距离，平滑步进的峰值会让它在一帧里转过 25° 以上
 * （D07 关节角相邻帧 ≤ 25°）；平顶把峰值压下来，总位移不变、两端仍然柔和。
 */
const SWING_EASE = 0.2;
function swingEase(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const peak = 1 / (1 - SWING_EASE);
  if (u < SWING_EASE) {
    const x = u / SWING_EASE;
    return peak * SWING_EASE * (x * x * x - (x * x * x * x) / 2);
  }
  if (u > 1 - SWING_EASE) {
    const y = (1 - u) / SWING_EASE;
    return 1 - peak * SWING_EASE * (y * y * y - (y * y * y * y) / 2);
  }
  return peak * (SWING_EASE / 2 + u - SWING_EASE);
}

/** 支撑期锁地、摆动期平滑回收。distance 为一个周期的世界行程。 */
export function pawStride(phase: number, foot: ContactProfile['feet'][number], distance: number) {
  const q = (phase - foot.at + 1) % 1;
  const u = Math.max(0, (q - foot.stance) / (1 - foot.stance));
  const swing = Math.sin(Math.PI * u);
  // 支撑期的行程 = 根在同一时段走的地面路程：ActorMotionController.advance 让相位每周期走 profile.distance 个世界单位，
  // 一只爪撑地占 foot.stance 个周期，根就走了 distance × stance；爪要钉在地面上的同一点，相对身体就得正好后退这么远，
  // 换成画布单位是 ÷ PET_CANVAS_UNITS_PER_WORLD。以行程中点为 0：落地 +行程/2，线性退到离地 −行程/2；
  // 摆动期用 swingEase 从 −行程/2 回到 +行程/2（接缝连续，和支撑期两端对得上）。以前这里是 2·halfTravel（≤ 15 画布单位）
  // 的定值，和根的行程（狗走 36 × 0.65 / 0.54 ≈ 43）对不上，所以爪在地上滑。
  const travel = (distance * foot.stance) / PET_CANVAS_UNITS_PER_WORLD;
  const forward = travel * (u > 0 ? swingEase(u) - 0.5 : 0.5 - q / foot.stance);
  return { q, u, swing, forward };
}
