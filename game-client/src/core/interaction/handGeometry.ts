/** Forearm and sleeve share the same directed cross-sections, even across the centre line. */
export type ArmPoint = Readonly<{ x: number; y: number }>;
export type SleeveLength = 'short' | 'mid' | 'long' | 'none';
export type ContactExtent = Readonly<{ rx: number; ry: number }>;

/** A circular gesture sweeps an ellipse in the work plane. Reserve the
 * farthest corner of the tool head, so even a diagonal reach stays inside.
 * Input samples still reach the gesture recognizer at their original size. */
export function surfaceContact(point: ArmPoint, plane: ContactExtent, head: ContactExtent, gestureRadius: number) {
  const inset = Math.hypot(head.rx / plane.rx, head.ry / plane.ry);
  const scale = Math.max(0, 1 - inset) / Math.max(1, gestureRadius, Math.hypot(point.x, point.y));
  return { x: point.x * plane.rx * scale, y: point.y * plane.ry * scale };
}

/** Project a bent arm into the work plane. A close reach brings the elbow out
 * towards the viewer, an extended reach straightens it. Only the hand turns
 * about the wrist. The tool's contact point stays fixed through both motions. */
export function armReach(side: 'left' | 'right', contact: ArmPoint, depth: number, turn = 0) {
  const outward = side === 'left' ? -1 : 1;
  const shoulder = { x: 590 + outward * 258, y: 930 };
  const dx = shoulder.x - contact.x, dy = shoulder.y - contact.y;
  const distance = Math.max(1, Math.hypot(dx, dy));
  const bend = outward * Math.max(38, Math.min(148, (790 - distance) * .42));
  const elbow = {
    x: contact.x + dx * .63 + bend * dy / distance,
    y: contact.y + dy * .63 - bend * dx / distance,
  };
  const angle = Math.atan2(contact.y - elbow.y, contact.x - elbow.x) - Math.PI / 2
    + Math.max(-.44, Math.min(.44, turn));
  const wrist = { x: contact.x + Math.sin(angle) * depth, y: contact.y - Math.cos(angle) * depth };
  // The upper arm meets the forearm in a round joint. Its near end leaves
  // the viewport so neither a sleeve nor bare skin ends at a flat cut.
  const ax = elbow.x - shoulder.x, ay = elbow.y - shoulder.y;
  const length = Math.hypot(ax, ay) || 1;
  const edge = (p: ArmPoint, w: number) => ({ x: p.x - ay * w / length, y: p.y + ax * w / length });
  const upper = [edge(shoulder, 68), edge(elbow, 52), edge(elbow, -52), edge(shoulder, -68)];
  return { shoulder, upper, elbow, wrist, angle };
}

export function armGeometry(elbow: ArmPoint, wrist: ArmPoint, sleeve: SleeveLength, previous?: ArmPoint) {
  const dx = wrist.x - elbow.x, dy = wrist.y - elbow.y;
  const distance = Math.hypot(dx, dy);
  const direction = distance < 8 ? previous ?? { x: 0, y: -1 } : { x: dx / distance, y: dy / distance };
  const length = distance < 8 ? Math.max(80, (862 - wrist.y) / Math.max(.15, -direction.y)) : distance;
  const at = (t: number, w = 0): ArmPoint => ({
    x: wrist.x - direction.x * length * (1 - t) - direction.y * w,
    y: wrist.y - direction.y * length * (1 - t) + direction.x * w,
  });
  const width = (t: number) => t < .55 ? 52 - 12 * t / .55 : 40 - 13 * (t - .55) / .45;
  const polygon = (end: number, allowance: number) => {
    const mid = Math.min(.55, end * .55);
    const edge = (t: number, side: number) => at(t, side * (width(t) + allowance));
    return [edge(0, 1), edge(mid, 1), edge(end, 1), edge(end, -1), edge(mid, -1), edge(0, -1)];
  };
  const seam = { long: 1, mid: .62, short: .29, none: 0 }[sleeve];
  const end = seam + Math.min(.04, 2 / length);
  const cloth = sleeve !== 'none';
  const rib = Math.max(.01, end - 12 / length);
  return {
    direction, arm: polygon(1, 0), sleeve: cloth ? polygon(end, 4) : [],
    cuff: cloth ? [at(rib, width(rib) + 5), at(end, width(end) + 5), at(end, -width(end) - 5), at(rib, -width(rib) - 5)] : [],
    seam: at(seam),
  };
}

export function toolGripPoint(tip: ArmPoint, offset: readonly [number, number], left: boolean, tilt: number) {
  const dx = left ? -offset[0] : offset[0];
  const dy = offset[1];
  const a = tilt * Math.PI / 180;
  return { x: tip.x + dx * Math.cos(a) - dy * Math.sin(a), y: tip.y + dx * Math.sin(a) + dy * Math.cos(a) };
}

/** Nearest free support on the far board edge, including the blade's 12px exclusion margin. */
export function safeKnifeSupport(anchor: ArmPoint, tip: ArmPoint, left: boolean): ArmPoint {
  const edge = left ? -1 : 1;
  const bladeX = tip.x + edge * 24;
  if (Math.abs(anchor.x - bladeX) >= 114 || Math.abs(anchor.y - tip.y) >= 102) return anchor;
  return { x: anchor.x, y: tip.y < anchor.y ? tip.y + 102 : tip.y - 102 };
}

