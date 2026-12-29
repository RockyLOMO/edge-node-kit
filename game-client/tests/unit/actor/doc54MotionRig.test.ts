/**
 * 54 号 T17 / T18 / T19：人形与宠物 Rig 绑定、Motion Lab 实时测量与结构化导出、10 种手势握法（含 point）闭环。
 */
import { describe, expect, it } from 'vitest';
import { GRIP_IDS, resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { mountMotionLab, setMotionLabDomGeometryProbeFactory, type LabTelemetry } from '../../../src/ui/scene/movement/motionLab';
import { createMotionLabDomGeometryProbe } from '../../probes/rigDomGeometryProbe';
import { loadContent } from '../../helpers';
import { FakeSvgEl } from '../../fakeSvg';

const content = loadContent();

describe('54 号 T17 / T18 / T19：Rig + Motion Lab 测量 + 10 种握法合同', () => {
  it('T19: 第 10 种握法 point 在真实生产手势与 renderCharacterSVG 中生效且双手完整', () => {
    expect(GRIP_IDS).toContain('point');
    expect(GRIP_IDS).toHaveLength(10);
    for (const facing of ['down', 'up', 'left', 'right'] as const) {
      const pose = resolveLimbPose({ facing, bodyType: 'girl', pose: 'stand', gesture: 'point' });
      expect(pose.hands.left.arm.intent.grip).toBe('point');
      expect(pose.hands.right.arm.intent.grip).toBe('relaxed');
      const svg = renderCharacterSVG({ outfit: DEFAULT_OUTFIT }, content, { facing, gesture: 'point' });
      expect(svg).toContain('data-hand="left" data-grip="point"');
      expect(svg).toContain('data-hand="right" data-grip="relaxed"');
    }
  });

  it('T18: Motion Lab 暴露真实实时测量与带 seed/profile/bodyType/facing/gait/outfit/heldItem/sourceDigest/commitSHA 的证据导出', () => {
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g.document;
    const prevWin = g.window;
    const prevRaf = g.requestAnimationFrame;
    const prevOption = g.Option;

    // 构造足够驱动 mountMotionLab 的最小 DOM 容器与 MutationObserver（静止时写 0，真实动作从 solver/rig 读取）
    const makeDomNode = (tag: string): any => {
      if (tag === 'svg' || tag === 'g' || tag === 'path' || tag === 'circle' || tag === 'rect' || tag === 'ellipse') {
        return new FakeSvgEl(tag);
      }
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<() => void>>();
      const node: any = {
        tagName: tag.toUpperCase(),
        children: [] as any[],
        options: [] as any[],
        style: { cssText: '' },
        dataset: {} as Record<string, string>,
        isConnected: true,
        textContent: '',
        value: '',
        disabled: false,
        parentElement: null as any,
        previousSibling: null as any,
        nextElementSibling: null as any,
        append(...items: any[]) {
          for (const item of items) {
            if (typeof item === 'string') continue;
            if (item instanceof FakeSvgEl || item?.tagName) {
              if (this.children.length) {
                const last = this.children[this.children.length - 1];
                if (!(last instanceof FakeSvgEl)) last.nextElementSibling = item;
              }
              item.parentElement = this;
              this.children.push(item);
              if (tag === 'select' && item.tagName === 'OPTION') {
                this.options.push(item);
                if (!this.value) this.value = item.value;
              }
            }
          }
        },
        add(opt: any) { this.append(opt); },
        replaceChildren(...items: any[]) {
          this.children = [];
          this.options = [];
          this.append(...items);
        },
        setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
        getAttribute(k: string) { return attrs.get(k) ?? null; },
        appendChild(child: any) { this.append(child); return child; },
        removeAttribute(k: string) { attrs.delete(k); },
        insertAdjacentHTML() {},
        querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; },
        querySelectorAll(sel: string) {
          const out: any[] = [];
          const visit = (n: any) => {
            if (!n?.children) return;
            for (const c of n.children) {
              if ((sel === 'input' && c.tagName === 'INPUT') || (c === n)) out.push(c);
              else if (c instanceof FakeSvgEl && c.matches(sel)) out.push(c);
              visit(c);
            }
          };
          visit(this);
          return out;
        },
        addEventListener(ev: string, fn: () => void) {
          const arr = listeners.get(ev) ?? [];
          arr.push(fn);
          listeners.set(ev, arr);
        },
      };
      return node;
    };

    const host = makeDomNode('div');
    g.document = {
      documentElement: { dataset: { motion: 'on' } },
      createElement: (tag: string) => makeDomNode(tag),
      createElementNS: (_ns: string, tag: string) => {
        const el = new FakeSvgEl(tag) as FakeSvgEl & { append?: (...nodes: FakeSvgEl[]) => void };
        el.append = (...nodes: FakeSvgEl[]) => {
          for (const n of nodes) el.appendChild(n);
        };
        return el;
      },
    };
    g.window = { matchMedia: () => ({ matches: false }) };
    g.requestAnimationFrame = () => 1;
    g.Option = class {
      tagName = 'OPTION';
      text: string;
      value: string;
      constructor(text = '', value = '') {
        this.text = text;
        this.value = value;
      }
    };

    try {
      setMotionLabDomGeometryProbeFactory((root) => createMotionLabDomGeometryProbe(root));
      mountMotionLab(host as unknown as HTMLElement, content);
      const lab = (g.window as {
        motionLab: {
          setWho: (id: string) => void;
          setBehavior: (id: string) => void;
          setMode: (id: string) => void;
          setEquipment: (id: string) => void;
          seek: (p: number) => void;
          telemetry: () => LabTelemetry;
          exportEvidence: () => Record<string, unknown>;
        };
      }).motionLab;

      expect(typeof lab.telemetry).toBe('function');
      expect(typeof lab.exportEvidence).toBe('function');
      expect(typeof lab.setBehavior).toBe('function');

      lab.setWho('player');
      lab.setEquipment('left wand');
      lab.seek(0.25);
      const telWalk = lab.telemetry();
      expect(telWalk.speedU).toBeGreaterThan(0);
      expect(telWalk.cadenceHz).toBeGreaterThan(0);
      expect(telWalk.phase).toBeCloseTo(0.25, 3);
      expect(telWalk.unprojectedBoneLengths.upperArmSpec).toBeGreaterThan(20);
      expect(telWalk.unprojectedBoneLengths.forearmSpec).toBeGreaterThan(20);
      expect(telWalk.svgRebuilds).toBeGreaterThanOrEqual(1);
      const rebuildsBeforeWalk = telWalk.svgRebuilds;
      lab.seek(0.5);
      lab.seek(0.75);
      expect(lab.telemetry().svgRebuilds, '运动过程零 SVG 重建').toBe(rebuildsBeforeWalk);

      const evidence = lab.exportEvidence();
      expect(evidence).toMatchObject({
        profile: 'player',
        bodyType: 'girl',
        gait: 'walk',
        behavior: '默认',
      });
      expect(typeof evidence.seed).toBe('number');
      expect(typeof evidence.facing).toBe('string');
      expect(typeof evidence.sourceDigest).toBe('string');
      expect((evidence.sourceDigest as string).length).toBeGreaterThan(0);
      expect(typeof evidence.commitSHA).toBe('string');
      expect(evidence.outfit).toBeTruthy();
      expect(evidence.heldItem).toMatchObject({ left: 'wand_star', equipment: 'left wand' });

      // 切换宠物真实专属行为与静止态检查
      lab.setBehavior('rabbit_binky');
      lab.seek(0.45);
      const binkyTel = lab.telemetry();
      expect(binkyTel.airborne).toBe(true);
      expect(binkyTel.supportLimbs).toEqual([]);
      expect(binkyTel.speedU).toBe(0);

      lab.setBehavior('dog_fetch');
      expect(lab.exportEvidence().gait).toBe('run');
      expect(lab.telemetry().speedU).toBeGreaterThan(0);
      lab.setBehavior('duck_garden_pool');
      expect(lab.exportEvidence().behavior).toBe('duck_garden_pool');
      expect(lab.telemetry().speedU).toBe(0);
    } finally {
      setMotionLabDomGeometryProbeFactory(null);
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevRaf === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = prevRaf;
      if (prevOption === undefined) delete g.Option;
      else g.Option = prevOption;
    }
  });
});
