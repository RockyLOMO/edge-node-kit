import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeCameraSettledOnce } from '../../e2e/cameraSettledProbe';

interface FakeElement {
  isConnected: boolean;
  getAttribute(name: string): string | null;
  style: { transform: string };
}

function setupFakeRaf() {
  const callbacks: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    callbacks.push(cb);
    return callbacks.length;
  });
  return async (frames: number, beforeFrame?: (frame: number) => void): Promise<void> => {
    for (let i = 1; i <= frames; i += 1) {
      beforeFrame?.(i);
      const batch = callbacks.splice(0, callbacks.length);
      for (const cb of batch) cb(i * 16.6);
      await Promise.resolve();
    }
  };
}

describe('T01：waitForSceneCameraSettled 核心探测逻辑', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('基准 viewBox 未动且真实视口仍在平移时不报稳定，复位后重新数满三帧', async () => {
    const step = setupFakeRaf();
    let base = '0 0 518 360', actual = '1 0 518 360';
    const node: FakeElement = {
      isConnected: true,
      getAttribute: key => key === 'viewBox' ? base : key === 'data-camera-rect' ? actual : null,
      style: { transform: '' },
    };
    vi.stubGlobal('document', { querySelector: () => node });
    let result: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg', attr: 'viewBox', windowFrames: 20 }).then(v => { result = v; });
    await step(4, i => { actual = `${i * 20} 0 518 360`; });
    await step(4);
    expect(result).toBeUndefined();
    base = actual;
    await step(3);
    expect(result).toBeUndefined();
    await step(1);
    expect(result).toBe(true);
  });

  it('未声明 data-camera-rect 的普通 SVG 仍只看 viewBox', async () => {
    const step = setupFakeRaf();
    const node: FakeElement = {
      isConnected: true,
      getAttribute: key => key === 'viewBox' ? '0 0 518 360' : null,
      style: { transform: '' },
    };
    vi.stubGlobal('document', { querySelector: () => node });
    const result = probeCameraSettledOnce({ sel: 'svg', attr: 'viewBox', windowFrames: 3 });
    await step(3, i => { node.style.transform = `translateX(${i}px)`; });
    expect(await result).toBe(true);
  });

  it('正常镜头停止：同一 connected 节点在连续 3 帧稳定后返回 true（viewBox 与 transform）', async () => {
    const step = setupFakeRaf();
    let viewBox = '0 0 1180 820';
    const svgNode: FakeElement = {
      isConnected: true,
      getAttribute: (name) => (name === 'viewBox' ? viewBox : null),
      style: { transform: '' },
    };
    vi.stubGlobal('document', { querySelector: (sel: string) => (sel === 'svg.room-svg' ? svgNode : null) });

    let settled: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.room-svg', attr: 'viewBox', minStableFrames: 3, windowFrames: 12 }).then((v) => {
      settled = v;
    });

    await step(2, (f) => {
      viewBox = `${f * 40} 0 1180 820`;
    });
    expect(settled).toBeUndefined();
    // Frame 2 首次读到 80 0 1180 820；Frame 3/4 累计 stable=1,2 尚未通过，Frame 5（第 3 次连续匹配）通过
    await step(2);
    expect(settled).toBeUndefined();
    await step(1);
    expect(settled).toBe(true);

    const step2 = setupFakeRaf();
    let transformVal = 'translate3d(-100px, 0px, 0) scale(1)';
    const worldNode: FakeElement = {
      isConnected: true,
      getAttribute: () => null,
      style: { get transform() { return transformVal; }, set transform(v: string) { transformVal = v; } },
    };
    vi.stubGlobal('CSS', { supports: () => true });
    vi.stubGlobal('document', { querySelector: (sel: string) => (sel === '.bank-world' ? worldNode : null) });

    let settledTransform: boolean | undefined;
    void probeCameraSettledOnce({ sel: '.bank-world', attr: 'transform', minStableFrames: 3, windowFrames: 10 }).then((v) => {
      settledTransform = v;
    });
    await step2(3);
    expect(settledTransform).toBe(true);
  });

  it('镜头持续运动：超出观察窗口返回 false，绝不假阳性返回 true', async () => {
    const step = setupFakeRaf();
    let x = 0;
    const node: FakeElement = {
      isConnected: true,
      getAttribute: (name) => (name === 'viewBox' ? `${x} 0 1180 820` : null),
      style: { transform: '' },
    };
    vi.stubGlobal('document', { querySelector: () => node });

    let result: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.room-svg', attr: 'viewBox', minStableFrames: 3, windowFrames: 8 }).then((v) => {
      result = v;
    });
    await step(8, (f) => {
      x = f * 15;
    });
    expect(result).toBe(false);
  });

  it('节点始终不存在或处于 detached 状态：不能判定稳定，窗口结束返回 false', async () => {
    const step1 = setupFakeRaf();
    vi.stubGlobal('document', { querySelector: () => null });
    let missingRes: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.missing', attr: 'viewBox', minStableFrames: 3, windowFrames: 5 }).then((v) => {
      missingRes = v;
    });
    await step1(5);
    expect(missingRes).toBe(false);

    const step2 = setupFakeRaf();
    const detached: FakeElement = {
      isConnected: false,
      getAttribute: () => '0 0 1180 820',
      style: { transform: '' },
    };
    vi.stubGlobal('document', { querySelector: () => detached });
    let detachedRes: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.room-svg', attr: 'viewBox', minStableFrames: 3, windowFrames: 5 }).then((v) => {
      detachedRes = v;
    });
    await step2(5);
    expect(detachedRes).toBe(false);
  });

  it('镜头节点重建：即使属性字符串完全一致也必须重置稳定计数并重新累计 3 帧', async () => {
    const step = setupFakeRaf();
    const nodeA: FakeElement = {
      isConnected: true,
      getAttribute: () => '0 0 1180 820',
      style: { transform: '' },
    };
    const nodeB: FakeElement = {
      isConnected: true,
      getAttribute: () => '0 0 1180 820',
      style: { transform: '' },
    };
    let current = nodeA;
    vi.stubGlobal('document', { querySelector: () => current });

    let result: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.room-svg', attr: 'viewBox', minStableFrames: 3, windowFrames: 12 }).then((v) => {
      result = v;
    });

    // frame 1, 2: nodeA stable=1, 2
    await step(2);
    expect(result).toBeUndefined();
    // frame 3: 重建为 nodeB，稳定计数清零
    await step(1, () => {
      current = nodeB;
    });
    expect(result).toBeUndefined();
    // nodeB 的前两帧（stable=1, 2）仍不能提前通过
    await step(2);
    expect(result).toBeUndefined();
    // nodeB 第 3 个稳定过渡帧才通过
    await step(1);
    expect(result).toBe(true);
  });

  it('属性无效（空串 / none / NaN / 非正宽高 / 非法函数）绝不判定稳定', async () => {
    const invalidCases: Array<{ attr: 'viewBox' | 'transform'; value: string }> = [
      { attr: 'viewBox', value: '' },
      { attr: 'viewBox', value: '0 0 0 820' },
      { attr: 'viewBox', value: '0 0 1180 -10' },
      { attr: 'viewBox', value: 'NaN 0 1180 820' },
      { attr: 'viewBox', value: '10 20 30' },
      { attr: 'transform', value: '' },
      { attr: 'transform', value: 'none' },
      { attr: 'transform', value: 'translate3d(NaNpx, 0px, 0)' },
      { attr: 'transform', value: 'bogus(10px)' },
    ];
    for (const c of invalidCases) {
      const step = setupFakeRaf();
      const node: FakeElement = {
        isConnected: true,
        getAttribute: () => (c.attr === 'viewBox' ? c.value : null),
        style: { transform: c.attr === 'transform' ? c.value : '' },
      };
      vi.stubGlobal('CSS', { supports: () => true });
      vi.stubGlobal('document', { querySelector: () => node });
      let res: boolean | undefined;
      void probeCameraSettledOnce({ sel: '.cam', attr: c.attr, minStableFrames: 3, windowFrames: 5 }).then((v) => {
        res = v;
      });
      await step(5);
      expect(res, `${c.attr}=${JSON.stringify(c.value)}`).toBe(false);
    }
  });

  it('慢停或跨窗口恢复：首窗口超窗返回 false，续查窗口停稳后返回 true', async () => {
    let x = 0;
    const node: FakeElement = {
      isConnected: true,
      getAttribute: () => `${x} 0 1180 820`,
      style: { transform: '' },
    };
    vi.stubGlobal('document', { querySelector: () => node });

    const step1 = setupFakeRaf();
    let firstWindow: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.room-svg', attr: 'viewBox', minStableFrames: 3, windowFrames: 5 }).then((v) => {
      firstWindow = v;
    });
    await step1(5, (f) => {
      if (f <= 4) x = f * 25;
    });
    expect(firstWindow).toBe(false);

    // 外层 waitForFunction 重新发起下一窗口，此时镜头已停稳
    const step2 = setupFakeRaf();
    let secondWindow: boolean | undefined;
    void probeCameraSettledOnce({ sel: 'svg.room-svg', attr: 'viewBox', minStableFrames: 3, windowFrames: 5 }).then((v) => {
      secondWindow = v;
    });
    await step2(3);
    expect(secondWindow).toBe(true);
  });
});
