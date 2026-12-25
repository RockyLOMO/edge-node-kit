/**
 * 公共设备表（26 号方案 §8）。这里写的是 CSS 视口，不是物理屏幕分辨率，也不替代 UI 设计文档里的逻辑舞台尺寸。
 *
 * 触摸用 Chromium 的模拟（isMobile + hasTouch），不等于真机：WebKit、真实 iPad Safari、真机触摸和音频手势
 * 属于额外兼容性验收。UA 策略：不改 UA，保持浏览器原生 UA（默认由 Playwright 锁定 Chromium 提供）；isMobile 只影响视口 meta 的处理和触摸。
 */

export interface ViewportSpec {
  id: string;
  label: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  orientation: 'landscape' | 'portrait';
  input: 'mouse' | 'touch';
}

export const VIEWPORTS = {
  pcStandard: { id: 'pc-1920x1080', label: 'PC 标准', viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, orientation: 'landscape', input: 'mouse' },
  pcSmall: { id: 'pc-1366x768', label: 'PC 小屏', viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, orientation: 'landscape', input: 'mouse' },
  ipadLandscape: { id: 'ipad-1180x820', label: 'iPad 横屏', viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, orientation: 'landscape', input: 'touch' },
  ipadPortrait: { id: 'ipad-820x1180', label: 'iPad 竖屏', viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, orientation: 'portrait', input: 'touch' },
  phonePortrait: { id: 'phone-390x844', label: '手机竖屏', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, orientation: 'portrait', input: 'touch' },
  phoneLandscape: { id: 'phone-844x390', label: '手机横屏', viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, orientation: 'landscape', input: 'touch' },
} as const satisfies Record<string, ViewportSpec>;

export type ViewportName = keyof typeof VIEWPORTS;

/** 鼠标操作的桌面视口 */
export const DESKTOP_VIEWPORTS: readonly ViewportSpec[] = [VIEWPORTS.pcStandard, VIEWPORTS.pcSmall];
/** 模拟触摸的视口（iPad、手机） */
export const TOUCH_VIEWPORTS: readonly ViewportSpec[] = [VIEWPORTS.ipadLandscape, VIEWPORTS.ipadPortrait, VIEWPORTS.phonePortrait, VIEWPORTS.phoneLandscape];

/** 换成 Playwright Test 的 use 选项 */
export function useOptions(spec: ViewportSpec): Pick<ViewportSpec, 'viewport' | 'deviceScaleFactor' | 'isMobile' | 'hasTouch'> {
  return { viewport: { ...spec.viewport }, deviceScaleFactor: spec.deviceScaleFactor, isMobile: spec.isMobile, hasTouch: spec.hasTouch };
}
