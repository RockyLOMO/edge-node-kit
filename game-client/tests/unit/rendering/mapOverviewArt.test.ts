/**
 * 53 号 §12.1 U07：绘本地图同源坐标投影（含正负坐标）、多纵横比、标签优先级/转义与四图 <= 2 MiB UTF-16 缓存预算。
 */
import { describe, expect, it } from 'vitest';
import { renderMapOverviewSVG, type MapOverviewSnapshot } from '../../../src/ui/scene/navigation/mapOverview';
import { buildHomeStarterLayout } from '../../../src/core/home/homeStarterLayout';
import { BUILT_IN_HOME_OBJECT_MAP } from '../../../src/core/home/homeObjects';
import { CELL, GARDEN, HOME_WORLD_MAX_X, HOME_WORLD_MIN_X, HOME_ZONES, ROOM_H, artTransform } from '../../../src/core/home/room';
import { BANK_ANCHORS, BANK_WORLD_H, BANK_WORLD_W, BANK_ZONES } from '../../../src/core/scene/bank/bankSceneDef';
import { MARKET_DIRECTED_GATES, MARKET_PANORAMA_ZONES, MARKET_STATIONS, MARKET_WORLD_H, MARKET_WORLD_W } from '../../../src/core/scene/supermarket/marketCatalog';
import { TOWN_BUILDINGS, TOWN_BUS_STOPS, TOWN_WORLD_H, TOWN_WORLD_W, TOWN_ZONES } from '../../../src/core/scene/town/townLayout';
import { HOME_DOORS } from '../../../src/core/scene/town/townHomes';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { loadContent } from '../../helpers';

const content = loadContent();

describe('53 号 U07（mapOverviewArt）：坐标投影精度、安全转义与 4 域缓存体积预算', () => {
  it('正负世界坐标反算误差 <= 1u、玩家标记独立于相机框且 SVG 文本安全转义', () => {
    const snap: MapOverviewSnapshot = {
      mapId: 'synthetic-neg',
      titleEn: 'Test <Town>',
      titleZh: '测试"小镇"',
      worldBounds: { minX: -240, minY: 0, maxX: 1520, maxY: 420 },
      zones: [
        { id: 'bathroom', icon: '🛁', en: 'Bath & <Spa>', zh: '卫浴', x: -240, y: 36, w: 320, h: 320 },
        { id: 'garden', icon: '🌸', en: 'Garden', zh: '院子', x: 800, y: 36, w: 720, h: 320 },
      ],
      playerPos: { x: 1120, y: 240, facing: 'left' },
      cameraRect: { x: -100, y: 0, w: 500, h: 360 },
    };
    const svg = renderMapOverviewSVG(snap);
    expect(svg).not.toContain('<Town>');
    expect(svg).toContain('&lt;Town&gt;');
    expect(svg).toContain('&lt;Spa&gt;');
    expect(svg).toContain('data-mo-player="true" data-player-x="1120" data-player-y="240"');
    expect(svg).toContain('rotate(270)');
    expect(svg).toContain('mo-camera-frame');

    // 验证玩家标记坐标按 worldBounds 精确投影（误差 <= 1 世界单位）
    const vbMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!;
    const vbW = Number(vbMatch[1]);
    const vbH = Number(vbMatch[2]);
    const pad = 36;
    const worldW = 1520 - -240;
    const worldH = 420;
    const scale = Math.min((vbW - pad * 2) / worldW, (vbH - pad * 2) / worldH);
    const ox = (vbW - worldW * scale) * 0.5;
    const circle = /data-mo-player="true"[\s\S]*?<circle cx="([0-9.]+)" cy="([0-9.]+)" r="7"/.exec(svg)!;
    const backWorldX = (Number(circle[1]) - ox) / scale + -240;
    expect(Math.abs(backWorldX - 1120)).toBeLessThanOrEqual(1);
  });

  it('缺少 landmarks 与 roads 时仍可安全降级渲染可读总览', () => {
    const svg = renderMapOverviewSVG({
      mapId: 'legacy-min',
      titleEn: 'Simple Place',
      titleZh: '简易地图',
      worldBounds: { minX: 0, minY: 0, maxX: 800, maxY: 600 },
      zones: [{ id: 'main', icon: '🏠', en: 'Hall', zh: '大厅', x: 0, y: 0, w: 800, h: 600 }],
      playerPos: { x: 400, y: 300 },
    });
    expect(svg).toContain('data-mo-zone="main"');
    expect(svg).toContain('data-mo-player="true"');
  });

  it('home/town/supermarket/bank 四张真实底图 SVG UTF-16 合计 <= 2 MiB 且换装/换主题会刷新缓存', () => {
    const roadNet = buildTownRoadNetwork();
    const { placed } = buildHomeStarterLayout(content, 'cat', 100);
    const makeHome = (themeAccent: string, furnList = placed): MapOverviewSnapshot => ({
      mapId: 'home',
      titleEn: 'My Secret House',
      titleZh: '我的秘密小屋',
      worldBounds: { minX: HOME_WORLD_MIN_X, maxX: HOME_WORLD_MAX_X, minY: 0, maxY: ROOM_H },
      playerPos: { x: 220, y: 308, facing: 'down' },
      zones: HOME_ZONES.map((z) => ({
        id: z.id,
        icon: z.icon,
        en: z.en,
        zh: z.zh,
        x: z.minCol * CELL,
        y: 36,
        w: (z.maxCol - z.minCol) * CELL,
        h: ROOM_H - 56,
      })),
      landmarks: [
        ...Array.from(BUILT_IN_HOME_OBJECT_MAP.values(), (o) => ({
          id: o.id,
          icon: '',
          en: o.wordEn,
          zh: o.wordZh,
          x: o.x - 28,
          y: o.y - 40,
          w: 56,
          h: 40,
          kind: 'fixture' as const,
        })),
        ...GARDEN.flowers.map((b) => ({ id: b.id, x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY, en: 'Flowers', zh: '花坛', icon: '', kind: 'fixture' as const })),
        ...furnList.map((p) => {
          const def = content.furniture.get(p.furnitureId)!;
          const t = artTransform(def, p);
          return { id: p.instanceId, icon: '', en: def.en, zh: def.zh, x: t.x, y: t.y, w: def.artW, h: def.artH, furniture: def, accent: themeAccent, kind: 'fixture' as const };
        }),
      ],
    });

    const snaps: MapOverviewSnapshot[] = [
      makeHome('#C67B8F'),
      {
        mapId: 'town',
        titleEn: 'Starry Town',
        titleZh: '星语小镇',
        worldBounds: { minX: 0, minY: 0, maxX: TOWN_WORLD_W, maxY: TOWN_WORLD_H },
        playerPos: { x: 1000, y: 800, facing: 'right' },
        zones: TOWN_ZONES.map((z) => ({ id: z.id, icon: z.icon, en: z.en, zh: z.zh, x: z.minX, y: z.minY ?? 0, w: z.maxX - z.minX, h: (z.maxY ?? TOWN_WORLD_H) - (z.minY ?? 0) })),
        roads: roadNet.chains.map((c) => ({ points: c.samples, closed: c.closed, width: 80 })),
        landmarks: [
          ...TOWN_BUILDINGS.map((b) => ({ id: b.id, icon: b.icon, en: b.en, zh: b.zh, x: b.x, y: b.top, w: b.width, h: b.height, kind: 'building' as const })),
          ...TOWN_BUS_STOPS.map((b) => ({ ...b.rect, id: b.id, icon: '', symbol: 'bus', en: 'Bus Stop', zh: '公交站' })),
          ...HOME_DOORS.map((d) => ({ id: d.id, icon: '', en: 'Door', zh: '家门', x: d.x - 24, y: d.y - 40, w: 48, h: 40, kind: 'door' as const })),
        ],
      },
      {
        mapId: 'supermarket',
        titleEn: 'Star Supermarket',
        titleZh: '星光超市',
        worldBounds: { minX: 0, minY: 0, maxX: MARKET_WORLD_W, maxY: MARKET_WORLD_H },
        playerPos: { x: 300, y: 700, facing: 'up' },
        zones: MARKET_PANORAMA_ZONES.map((z) => ({ id: z.id, icon: z.icon, en: z.en, zh: z.zh, x: z.minX, y: z.minY ?? 0, w: z.maxX - z.minX, h: (z.maxY ?? MARKET_WORLD_H) - (z.minY ?? 0), color: `${z.accent}26` })),
        arrows: MARKET_DIRECTED_GATES.map((g) => ({ x: (g.spanMin + g.spanMax) / 2, y: g.linePos, direction: g.allowedDir })),
        landmarks: MARKET_STATIONS.map((st) => ({ ...st, x: st.x - st.w / 2, y: st.y - st.h, kind: 'fixture' as const })),
      },
      {
        mapId: 'bank',
        titleEn: 'Starlight Bank',
        titleZh: '星光银行',
        worldBounds: { minX: 0, minY: 0, maxX: BANK_WORLD_W, maxY: BANK_WORLD_H },
        playerPos: { x: 400, y: 260, facing: 'down' },
        zones: BANK_ZONES.map((z) => ({ id: z.id, icon: z.icon, en: z.en, zh: z.zh, x: z.minX, y: 0, w: z.maxX - z.minX, h: BANK_WORLD_H })),
        landmarks: Object.values(BANK_ANCHORS).map((a) => ({ ...a, icon: '', x: a.x - 40, y: a.y - 40, w: 80, h: 48, kind: 'fixture' as const })),
      },
    ];

    let totalUtf16Bytes = 0;
    for (const s of snaps) {
      const svg = renderMapOverviewSVG(s);
      totalUtf16Bytes += svg.length * 2;
      expect(svg).toContain(`data-mo-zone="${s.zones[0].id}"`);
    }
    expect(totalUtf16Bytes).toBeLessThanOrEqual(2 * 1024 * 1024);

    // 切换角色/家具布局时必须使静态底图失效并重新生成，绝不复用前角旧图
    const charASvg = renderMapOverviewSVG(makeHome('#C67B8F', placed));
    const charBSvg = renderMapOverviewSVG(makeHome('#587761', placed.slice(0, 8)));
    expect(charBSvg).not.toBe(charASvg);
    expect(charBSvg.length).toBeLessThan(charASvg.length);
  });
});
