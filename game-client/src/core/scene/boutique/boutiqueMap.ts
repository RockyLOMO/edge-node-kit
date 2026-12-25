/** Fashion House ground coordinates. Every stand, collision, drawing and visitor destination starts here. */
import { build2DNavGrid, type Vec2 } from '../../home/roomNav';
import { HOME_INDOOR_PROFILE } from '../actor/indoorActorProfile';
import type { CameraWorldBounds, SceneDef, SceneZoneDef } from '../contracts';
import { registryFromManifest, type EntityAuditInstance, type EntityBuildManifest } from '../entityAudit';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { DynamicDoorConfig } from '../interaction/dynamicDoors';
import { PLAYER_FOOTPRINT } from '../movement/actorFootprints';
import type { ActorFootprint } from '../navigation/collision';
import type { GeometryDef, GeometryShape, LocalAnchor } from '../navigation/entityGeometry';
import { buildEntityNavGrid } from '../navigation/entityNav';

export const BOUTIQUE_MAP_ID = 'boutique';
export const BOUTIQUE_FLOOR = { x: 16, y: 116, w: 2968, h: 788 };
export const BOUTIQUE_BOUNDS = {
  worldMinX: 0, worldMaxX: 3000, worldMinY: 0, worldMaxY: 920, cameraAxes: 'xy',
  ...HOME_INDOOR_PROFILE.camera, defaultViewW: 518,
} as const satisfies CameraWorldBounds;
export const BOUTIQUE_ARRIVAL = {
  point: { x: 120, y: 184 }, facing: 'down', zoneId: 'window', petPoint: { x: 64, y: 210 },
} as const;
export const BOUTIQUE_PORTAL = {
  id: 'boutique_exit_door', sceneId: BOUTIQUE_MAP_ID, targetScene: 'town', targetPortalId: 'town_to_boutique',
  wallAnchor: { x: 120, y: BOUTIQUE_FLOOR.y }, thresholdAnchor: { x: 120, y: BOUTIQUE_FLOOR.y },
  approachAnchor: BOUTIQUE_ARRIVAL.point, returnAnchor: BOUTIQUE_ARRIVAL.point, facing: 'up',
  en: 'Starry Town', zh: '返回星语小镇',
} as const;
const zones = [
  ['window', 'Window', '橱窗', '🪞'], ['clothes', 'Clothes', '日常', '👚'], ['gowns', 'Gowns', '礼服', '👗'],
  ['fitting', 'Fitting', '试衣', '🎀'], ['beauty', 'Beauty', '美妆', '💄'], ['stage', 'Stage', '舞台', '🌟'],
  ['checkout', 'Checkout', '收银', '🛍️'], ['separates', 'Separates', '下装', '👖'], ['shoes', 'Shoes', '鞋包', '👟'],
  ['accessories', 'Accessories', '配饰', '👑'], ['studio', 'Studio', '工坊', '🧵'], ['audience', 'Audience', '观众席', '👏'],
] as const;
export type StationKind = 'door' | 'window' | 'rack' | 'gown' | 'shoes' | 'seat' | 'bags' | 'accessories'
  | 'fitting' | 'makeup' | 'studio' | 'photo' | 'camera' | 'runway' | 'checkout' | 'stock' | 'mat' | 'cart' | 'chest' | 'bagStand';
export interface BoutiqueStation {
  id: string; kind: StationKind; en: string; zh: string;
  x: number; y: number; w: number; h: number;
  stand: Vec2;
  /** Additional anchors relative to the footprint's upper-left corner */
  anchors: Record<string, Vec2>;
}
function station(id: string, kind: StationKind, en: string, zh: string, x: number, y: number, w: number, h: number,
  standX: number, standY: number, anchors: Record<string, Vec2> = {}): BoutiqueStation {
  return { id, kind, en, zh, x, y, w, h, stand: { x: standX, y: standY }, anchors };
}

const rooms = Array.from({ length: 3 }, (_, i) => {
  const x = 1340 + i * 204;
  return station('fitting' + (i + 1), 'fitting', 'Fitting room ' + (i + 1), '试衣间 ' + (i + 1), x,128,184,176,x + 92,350,
    { ['inside' + (i + 1)]: { x: 92, y: 104 } });
});
const studio = [
  ['fabric','Fabric','布料与裁剪',1980], ['sew','Sewing','缝纫',2080],
  ['decorate','Trim','装饰包边',2190], ['iron','Iron','熨烫',2300],
] as const;
const seats = [2592, 2928].flatMap((x, side) => Array.from({ length: 4 }, (_, i) => {
  const id = 'audience' + (2 * i + side + 1);
  return station(id, 'seat', 'Seat', '观众席', x,360 + 88 * i,40,44,x + 20,426 + 88 * i,
    { [id + 'Seat']: { x: 20, y: 35 } });
}));

export const BOUTIQUE_STATIONS: readonly BoutiqueStation[] = [
  station('door','door','Exit','返回小镇',64,12,112,104,BOUTIQUE_ARRIVAL.point.x,BOUTIQUE_ARRIVAL.point.y,
    { portal: { x: 56, y: 104 }, threshold: { x: 56, y: 121 } }),
  station('bagStand','bagStand','Ribbon bag','丝带购物袋',27,253,74,50,119,322),
  station('window','window','Today’s look','今日穿搭',220,132,300,108,370,288,
    { dummy1: {x:50,y:156}, dummy2: {x:150,y:156}, dummy3: {x:250,y:156} }),
  station('tops','rack','Tops & coats','上衣与外套',600,144,320,100,760,294),
  station('bottoms','rack','Bottoms','下装',600,538,320,100,760,688,{bottomsStaff:{x:160,y:-44}}),
  station('gown1','gown','Party dresses','派对礼裙',1000,134,128,116,1060,300),
  station('gown2','gown','Day dresses','日常连衣裙',1128,134,130,116,1198,300,{gown2Staff:{x:162,y:54}}),
  station('shoes','shoes','Shoes & socks','鞋袜',1000,528,260,76,1032,650),
  station('bench','seat','Try on shoes','试鞋凳',1080,646,100,48,1130,748,{ benchSeat: { x:50,y:42 } }),
  station('bags','bags','Bags','包台',1340,526,192,110,1436,690),
  station('accessories','accessories','Accessories','配饰',1612,526,212,108,1718,684),
  ...rooms,
  station('mat','mat','Pet cushion','宠物软垫',1824,352,90,53,1869,430,{ cushion: {x:45,y:32} }),
  station('makeup','makeup','Makeup','美妆镜',1980,140,200,108,2080,354),
  station('stool','seat','Makeup chair','美妆凳',2050,264,60,46,2080,354,{ stoolSeat:{ x:30,y:41 } }),
  ...studio.map(([id,en,zh,cx], i) => {
    const half=i>1?60:50;
    return station(id,'studio',en,zh,cx-half,540,[100,100,110,120][i],114,cx,704,
      { [id+'Staff']:{x:half,y:-44} });
  }),
  station('photo','photo','Portraits','摄影棚',2250,132,330,124,2415,310,
    { portraitLeft: {x:76,y:178}, portraitRight: {x:254,y:178} }),
  station('camera','camera','Camera','拍立得',2388,452,54,48,2460,480),
  station('runway','runway','Runway','星光秀场',2640,144,276,540,2778,738,
    { backstage:{x:138,y:58}, opening:{x:138,y:146}, turn:{x:138,y:296}, finale:{x:138,y:492} }),
  ...seats,
  station('checkout','checkout','Checkout','收银台',216,530,286,98,356,682,
    { staff:{x:140,y:-56}, queue1:{x:140,y:218}, queue2:{x:140,y:290}, guest:{x:224,y:152} }),
  station('stock','stock','Stockroom','仓库',24,518,142,244,95,464,
    { stockInside:{x:71,y:54}, stockPick:{x:71,y:122}, stockCart:{x:154,y:-86}, stockLoader:{x:17,y:-54} }),
  station('cart','cart','Clothing rail','挂衣车',56,614,78,48,95,572),
  station('stockHooks','rack','Stock hooks','挂衣钩',24,542,26,66,95,464),
  station('chest','chest','Stock box','衣箱',44,686,102,54,95,640),
];
export const BOUTIQUE_BY_ID = new Map(BOUTIQUE_STATIONS.map(p => [p.id, p]));
export const BOUTIQUE_ANCHORS: Readonly<Record<string, Vec2>> = Object.fromEntries(BOUTIQUE_STATIONS.flatMap(p => [
  [p.id, p.stand] as const,
  ...Object.entries(p.anchors).map(([id, pt]) => [id, { x: p.x + pt.x, y: p.y + pt.y }] as const),
]));
export const BOUTIQUE_ZONES: readonly SceneZoneDef[] = zones.map(([id, en, zh, icon], i) => {
  const col = i % 6, row = Math.floor(i / 6);
  const minX = 500 * col, minY = 460 * row;
  const centerX = minX + 250, centerY = minY + 230;
  const left = col ? zones[i - 1][0] : undefined;
  const right = col < 5 ? zones[i + 1][0] : undefined;
  // Keep the doorway and the finale pose clear of the HUD on explicit zone navigation.
  const focusY = id === 'window' ? BOUTIQUE_BOUNDS.viewH / 2 : id === 'audience' ? BOUTIQUE_ANCHORS.finale.y : centerY;
  return { id, en, zh, icon, minX, maxX: minX + 500, minY, maxY: minY + 460, centerX, centerY,
    focusAnchor: { x: centerX, y: focusY },
    neighbors: row ? { downLeft: left, downRight: right, upLeft: zones[i - 6][0] }
      : { upLeft: left, upRight: right, downLeft: zones[i + 6][0] } };
});
export const BOUTIQUE_DOORS: readonly DynamicDoorConfig[] = [
  { id: 'door', mapId: BOUTIQUE_MAP_ID, axis: 'y', linePos: BOUTIQUE_PORTAL.thresholdAnchor.y,
    spanMin: 64, spanMax: 176, autoDoor: { nearDistance: 74, releaseDistance: 86 } },
];
export const BOUTIQUE_PARTITIONS: readonly DynamicDoorConfig[] = [...rooms, BOUTIQUE_BY_ID.get('stock')!].map(p => {
  const stock = p.kind === 'stock', inset = stock ? 27 : 44;
  return { id: p.id, mapId: BOUTIQUE_MAP_ID, axis:'y', linePos: p.y + (stock ? 4 : p.h - 4),
    spanMin: p.x + inset, spanMax: p.x + p.w - inset };
});

const rect = (x: number, y: number, w: number, h: number): GeometryShape => ({kind:'rect',cx:x+w/2,cy:y+h/2,w,h});
function footprint(p: BoutiqueStation): GeometryShape[] {
  if (p.kind === 'door' || p.kind === 'mat' || p.kind === 'runway') return [];
  const track = BOUTIQUE_PARTITIONS.find(d => d.id === p.id);
  if (!track) return [rect(0,0,p.w,p.h)];
  const front = track.linePos - p.y - 4;
  const back = front ? 0 : p.h - 8;
  const jamb = track.spanMin - p.x;
  return [rect(0,0,8,p.h), rect(p.w-8,0,8,p.h), rect(8,back,p.w-16,8),
    rect(8,front,jamb-8,8), rect(p.w-jamb,front,jamb-8,8)];
}

const defs: GeometryDef[] = [];
const instances: EntityAuditInstance[] = [];
for (const p of BOUTIQUE_STATIONS) {
  const shapes = footprint(p);
  const defId = 'boutique.' + p.id;
  const anchors: LocalAnchor[] = [
    { id: 'approach', kind:'approach', point:{x:p.stand.x-p.x,y:p.stand.y-p.y} },
    ...Object.entries(p.anchors).map(([id, point]):LocalAnchor => ({
      id, point, kind: id === 'portal' ? 'portal' : id.endsWith('Seat') ? 'seat' : 'approach',
    })),
  ];
  defs.push({ defId, assetId:defId, origin:'ground-anchor', placement:shapes, anchors, depthOffset:p.h,
    colliders: shapes.length ? shapes.map((shape,i) => ({
      id:'body' + i, mode:'solid', group:p.kind, blocks:['player','npc','pet'], shape,
    })) : [{ id:'ground', mode:'none', group:p.kind, blocks:[] }],
    nonSolidReason: shapes.length ? undefined : p.kind === 'door' ? 'Automatic door leaves are dynamic.' : 'Walkable textile floor.',
  });
  instances.push({ defId, instanceId:'boutique:' + p.id, mapId:BOUTIQUE_MAP_ID, source:'BOUTIQUE_STATIONS.' + p.id,
    transform:{x:p.x,y:p.y,rotation:0,scaleX:1,scaleY:1} });
}
export const BOUTIQUE_MANIFEST: EntityBuildManifest = { defs, instances };
export function buildBoutiqueEntityRegistry(): EntityGeometryRegistry {
  return registryFromManifest(BOUTIQUE_MANIFEST);
}
const floor = build2DNavGrid({ originX:BOUTIQUE_FLOOR.x, originY:BOUTIQUE_FLOOR.y,
  cols:BOUTIQUE_FLOOR.w / 8, rows:Math.floor(BOUTIQUE_FLOOR.h / 8), cellSize:8 });
export function buildBoutiqueEntityNav(registry:EntityGeometryRegistry, footprint:ActorFootprint = PLAYER_FOOTPRINT) {
  return buildEntityNavGrid({registry,mapId:BOUTIQUE_MAP_ID,bounds:floor,footprint,cellSize:8});
}
export const BOUTIQUE_SCENE_DEF: SceneDef = {
  id: BOUTIQUE_MAP_ID,
  environment: { ...BOUTIQUE_BOUNDS, exposure:'indoor', worldHeight:BOUTIQUE_BOUNDS.worldMaxY,
    wallHeight:BOUTIQUE_FLOOR.y, floorMinY:BOUTIQUE_FLOOR.y, floorMaxY:BOUTIQUE_FLOOR.y + BOUTIQUE_FLOOR.h, cellSize:8 },
  zones:BOUTIQUE_ZONES, portals:[BOUTIQUE_PORTAL], actors:[], eventRules:[], policyId:'boutique_indoor',
  objects: instances.map(i => ({ instanceId:i.instanceId, objectDefId:i.defId, transform:i.transform })),
};
