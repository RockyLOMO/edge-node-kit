import { armGeometry, armReach, type ArmPoint } from '../../core/interaction/handGeometry';
import type { Content } from '../../core/content';
import type { Look } from '../../core/types';
import { skinPaletteOf } from '../../renderers/actor/character';
import { getGarmentSpec } from '../../renderers/actor/clothing';
import { renderFirstPersonHand, type FirstPersonPalette } from '../../renderers/kitchen/hands';
import type { ToolGrip } from '../../renderers/kitchen/utensils';

const ns = 'http://www.w3.org/2000/svg';
const make = <K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] =>
  document.createElementNS(ns, tag);
const scale = 4;
export interface HandContact { readonly x: number; readonly y: number; readonly pose: ToolGrip; readonly turn?: number }

function paletteOf(look: Look, content: Content): FirstPersonPalette {
  const skin = skinPaletteOf(look.appearance.skin);
  const sleeve = [look.outfit.outerwear, look.outfit.dress, look.outfit.top]
    .filter((id) => Boolean(id) && !content.item(id)?.none)
    .map((id) => {
      const item = content.item(id);
      return getGarmentSpec(id, item && item.slot !== 'petAcc' ? { ...item, slot: item.slot } : undefined);
    })
    .find((item) => item?.sleeveLength && item.sleeveLength !== 'none');
  const glove = content.item(look.outfit.gloves);
  return {
    skin: skin.base, edge: skin.stroke, light: skin.light,
    sleeve: sleeve && sleeve.sleeveLength !== 'none'
      ? { fill: sleeve.primary, cuff: sleeve.accent, edge: sleeve.shade, length: sleeve.sleeveLength }
      : undefined,
    glove: glove && !glove.none && glove.color
      ? { fill: glove.color, edge: glove.shade ?? skin.stroke, cuff: glove.accent ?? '#fff0d1' }
      : undefined,
  };
}

export function createFirstPersonHands(world: SVGSVGElement, look: Look, content: Content) {
  const backLayer = make('g');
  const frontLayer = make('g');
  const supportLayer = make('g');
  supportLayer.dataset.k67Support = 'true';
  supportLayer.setAttribute('pointer-events', 'none');
  backLayer.append(supportLayer);
  backLayer.dataset.k66Arms = 'true';
  frontLayer.dataset.k66Fingers = 'true';
  const palette = paletteOf(look, content);
  backLayer.dataset.k66SleeveLength = palette.sleeve?.length ?? 'none';
  backLayer.dataset.k66Gloves = String(Boolean(palette.glove));
  const makeHand = (side: 'left' | 'right') => {
    const upper = make('path');
    const elbow = make('circle');
    const joint = make('circle');
    const contour = make('path');
    const shade = make('path');
    const fill = palette.sleeve?.fill ?? palette.skin;
    const edge = palette.sleeve?.edge ?? palette.edge;
    upper.dataset.kitchenUpperArm = side;
    elbow.dataset.kitchenElbow = side;
    elbow.setAttribute('r', palette.sleeve ? '56' : '52');
    for (const node of [upper, elbow]) {
      node.setAttribute('fill', fill);
      node.setAttribute('stroke', edge);
      node.setAttribute('stroke-width', '4');
      node.setAttribute('stroke-linejoin', 'round');
    }
    joint.setAttribute('fill', fill);
    joint.setAttribute('r', palette.sleeve ? '55' : '51');
    contour.setAttribute('fill', palette.edge);
    contour.setAttribute('opacity', '.14');
    shade.setAttribute('fill', 'none');
    shade.setAttribute('stroke', edge);
    shade.setAttribute('stroke-opacity', '.27');
    shade.setAttribute('stroke-width', '6');
    shade.setAttribute('stroke-linecap', 'round');
    const arm = make('path');
    arm.dataset.k67Arm = side;
    const cloth = make('path');
    cloth.dataset.k67Cloth = side;
    cloth.setAttribute('fill', palette.sleeve?.fill ?? 'none');
    cloth.setAttribute('stroke', palette.sleeve?.edge ?? 'none');
    cloth.setAttribute('stroke-width', '4');
    const gripCenter = make('circle');
    gripCenter.dataset.k67Grip = side;
    gripCenter.setAttribute('r', '1');
    gripCenter.setAttribute('fill', 'transparent');
    let previous: ArmPoint | undefined;
    const path = (points: readonly ArmPoint[]) => points.length ? 'M' + points.map(p => p.x + ' ' + p.y).join('L') + 'Z' : '';
    const cuff = make('path');
    const highlight = make('path');
    const palm = make('g');
    const fingers = make('g');
    const wrist = make('circle');
    const sleeveAnchor = make('circle');
    const contactAnchor = make('circle');
    wrist.dataset.k66Wrist = side;
    sleeveAnchor.dataset.k66Sleeve = side;
    contactAnchor.dataset.k66Contact = side;
    for (const marker of [wrist, sleeveAnchor, contactAnchor]) {
      marker.setAttribute('r', '1');
      marker.setAttribute('fill-opacity', '0');
    }
    palm.dataset.k66Hand = side;
    fingers.dataset.k66Cover = side;
    cuff.setAttribute('fill', palette.sleeve?.cuff ?? palette.skin);
    cuff.setAttribute('stroke', palette.sleeve?.edge ?? palette.edge);
    cuff.setAttribute('stroke-width', '4');
    highlight.setAttribute('fill', 'none');
    highlight.setAttribute('stroke-width', '2.5');
    highlight.setAttribute('stroke-linecap', 'round');
    highlight.setAttribute('stroke', palette.sleeve?.cuff ?? palette.light);
    // A vessel may be between the supporting palm and the working arm.
    // Fingers stay above the rim and handle, regardless of which hand is dominant.
    const limb = make('g');
    limb.append(elbow, upper, arm, contour, cloth, joint, shade, cuff, highlight, palm, wrist, sleeveAnchor, contactAnchor);
    backLayer.append(limb);
    frontLayer.append(fingers);
    const cache = new Map<ToolGrip, ReturnType<typeof renderFirstPersonHand>>();
    let renderedPose: ToolGrip | undefined;
    return (contact: HandContact | undefined, primary: boolean, angle: number) => {
      if (!contact) {
        limb.setAttribute('display', 'none');
        fingers.setAttribute('display', 'none');
        return;
      }
      limb.removeAttribute('display');
      fingers.removeAttribute('display');
      const layer = primary ? backLayer : supportLayer;
      if (limb.parentNode !== layer) layer.append(limb);
      const x = contact.x;
      const y = contact.y;
      let hand = cache.get(contact.pose);
      if (!hand) {
        hand = renderFirstPersonHand(contact.pose, side, palette);
        cache.set(contact.pose, hand);
      }
      if (renderedPose !== contact.pose) {
        palm.innerHTML = hand.back;
        fingers.innerHTML = hand.front;
        gripCenter.setAttribute('cy', String(hand.gripDepth));
        fingers.append(gripCenter);
        renderedPose = contact.pose;
      }
      const reach = armReach(side, contact, scale * hand.gripDepth, contact.turn ?? (primary ? angle : 0));
      const { wrist: { x: wx, y: wy }, angle: handAngle, elbow: e } = reach;
      const tf = `translate(${wx} ${wy}) rotate(${handAngle * 180 / Math.PI}) scale(${scale})`;
      palm.setAttribute('transform', tf);
      fingers.setAttribute('transform', tf);
      const shape = armGeometry(e, reach.wrist, palette.sleeve?.length ?? 'none', previous);
      previous = shape.direction;
      upper.setAttribute('d', path(reach.upper));
      elbow.setAttribute('cx', String(e.x));
      elbow.setAttribute('cy', String(e.y));
      const { x: ux, y: uy } = shape.direction;
      // The outer circle is behind both sections. Its inset covers just the
      // ends of their strokes, leaving a short crease on the inner elbow.
      joint.setAttribute('cx', String(e.x));
      joint.setAttribute('cy', String(e.y));
      const reachTransform = `translate(${e.x} ${e.y}) rotate(${Math.atan2(uy,ux)*180/Math.PI})`;
      shade.setAttribute('transform', reachTransform + ` scale(1 ${side === 'left' ? 1 : -1})`);
      shade.setAttribute('d', 'M-14 38Q-3 25 16 31M-4 20Q4 17 10 21');
      const [a, b, c] = shape.arm;
      contour.setAttribute('d', `M${a.x} ${a.y}L${b.x} ${b.y}L${c.x} ${c.y}Q${b.x+uy*22} ${b.y-ux*22} ${a.x} ${a.y}Z`);
      arm.setAttribute('d', path(shape.arm));
      arm.setAttribute('fill', palette.skin);
      arm.setAttribute('stroke', palette.edge);
      arm.setAttribute('stroke-width', '4');
      cloth.setAttribute('d', path(shape.sleeve));
      cuff.setAttribute('d', path(shape.cuff));
      const { x: sx, y: sy } = shape.seam;
      highlight.setAttribute('d', shape.cuff.length ? [0, 1].map(i => {
        const a = shape.sleeve[i ? 4 : 1], b = shape.sleeve[i ? 3 : 2];
        return `M${a.x * .78 + b.x * .22} ${a.y * .78 + b.y * .22}L${b.x * .86 + sx * .14} ${b.y * .86 + sy * .14}`;
      }).join('') : '');
      for (const [marker, mx, my] of [[wrist,wx,wy],[sleeveAnchor,sx,sy],[contactAnchor,x,y]] as const) {
        marker.setAttribute('cx', String(mx));
        marker.setAttribute('cy', String(my));
      }
    };
  };
  backLayer.setAttribute('pointer-events', 'none');
  frontLayer.setAttribute('pointer-events', 'none');
  world.append(backLayer, frontLayer);
  const left = makeHand('left');
  const right = makeHand('right');

  return {
    backLayer,
    supportLayer,
    frontLayer,
    pose(main: HandContact | undefined, support?: HandContact, leftHanded = false, angleRadians = 0): void {
      left(leftHanded ? main : support, leftHanded, angleRadians);
      right(leftHanded ? support : main, !leftHanded, angleRadians);
    },
    release(): void {
      left(undefined, false, 0);
      right(undefined, false, 0);
    },
    dispose(): void {
      supportLayer.remove();
      backLayer.remove();
      frontLayer.remove();
    },
  };
}

