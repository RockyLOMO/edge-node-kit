import { expect, it } from 'vitest';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { judgeDirectedGate } from '../../../src/core/scene/mapRegistry';
import { MARKET_DIRECTED_GATES } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_GATE_OPENINGS, MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { MarketDoors, type MarketDoorActor } from '../../../src/core/scene/supermarket/marketDoors';

const ENTRY_GATE = 'gate_one_way_entry';
const entry = MARKET_GATE_OPENINGS[ENTRY_GATE];
const gateDef = MARKET_DIRECTED_GATES.find((gate) => gate.id === ENTRY_GATE)!;
const radius = PLAYER_FOOTPRINT.radius;
const before = { ...entry.before };
const after = { ...entry.after };

function actor(
  hasCart: boolean,
  position: { x: number; y: number },
  path: readonly { x: number; y: number }[],
): MarketDoorActor {
  return {
    id: 'player',
    position,
    path,
    radius,
    speed: 60,
    allowed: (gateId: string, direction: -1 | 1) =>
      gateId === ENTRY_GATE &&
      judgeDirectedGate(gateDef, direction, { actorKind: 'player', role: 'customer', hasCart }).allowed,
  };
}

function advance(doors: MarketDoors, durationMs: number, actors: readonly MarketDoorActor[]): void {
  for (let elapsed = 0; elapsed < durationMs; elapsed += 16) {
    doors.tick(Math.min(16, durationMs - elapsed), actors);
  }
}

it('entry gate opens only for an eligible approaching actor', () => {
  const doors = new MarketDoors();

  // 没借车的顾客停在闸前：没有权限，不感应也不开
  advance(doors, 500, [actor(false, before, [after])]);
  expect(doors.openness(ENTRY_GATE)).toBe(0);
  expect(doors.blocks('player', before, after, radius)).toBe(true);

  // 已借车但人还在车架远处：不提前开门
  advance(doors, 500, [actor(true, { ...MARKET_STATION_LAYOUT.cart_rack.stand }, [before, after])]);
  expect(doors.openness(ENTRY_GATE)).toBe(0);

  // 有权限并走近闸门：开始开门，开够后允许通行
  doors.tick(16, [actor(true, before, [after])]);
  expect(doors.openness(ENTRY_GATE)).toBeGreaterThan(0);
  advance(doors, 450, [actor(true, before, [after])]);
  expect(doors.openness(ENTRY_GATE)).toBe(1);
  expect(doors.blocks('player', before, after, radius)).toBe(false);

  // 通过后离开：保持片刻，随后闭合
  advance(doors, 3000, [actor(true, after, [])]);
  expect(doors.openness(ENTRY_GATE)).toBe(0);
  expect(doors.blocks('player', before, after, radius)).toBe(true);
});
