/**
 * 57 号 R5 / §6.1：小物品位置栈的**生产接线**。
 *
 * 以前只有 `doc57EntitySync` 在测位置栈本身，场景里没有任何调用方：玩家拿放小物品只改 room.sceneItems，
 * 权威手槽（physical.hands）、实体几何、附着簿和 ItemLocationChanged 一个都不落地。
 *
 * 这里钉两件事：
 * 1. 规则层：`setSceneItems` 带 hands 时，手槽引用和 sceneItems 在同一次提交里原子写，
 *    并且写完按权威手槽归一——存档里永远不会出现「手槽指着一件不在手里的小物品」或「手槽指着一件不存在的小物品」。
 * 2. 场景层：小屋真的构造 ItemLocationSync，并在进图 load、每次转移 commit、存档变化 resync、离图 unload。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sceneItemInHandSlot, type PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { physicalOfSave } from '../../../src/core/inventory/inventory';
import { defaultBedroomItems } from '../../../src/core/interaction/location';
import type { SceneItemInstance } from '../../../src/core/interaction/object';
import { applyAction } from '../../../src/core/rules';
import type { JournalEntry, SaveData } from '../../../src/core/types';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();
const ctx = { now: 1_800_000_000_000, journal: [] as JournalEntry[] };
const make = (id = 'c1'): SaveData => freshSave(content, id);
const homeOf = (save: SaveData) => save.rooms.find((r) => r.roomId.endsWith(':home'))!;
const itemsOf = (save: SaveData): SceneItemInstance[] => homeOf(save).sceneItems ?? defaultBedroomItems();
const itemOf = (save: SaveData, instanceId: string): SceneItemInstance => itemsOf(save).find((i) => i.instanceId === instanceId)!;
const noHands: PhysicalInventoryState['hands'] = { left_hand: null, right_hand: null, twoHandTool: null };
const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');

describe('57 号 R5：setSceneItems 连权威手槽一起原子写', () => {
  it('拿起：小物品位置和手槽引用在同一次提交里一起落地', () => {
    const save = make();
    const target = itemsOf(save)[0];
    const next = itemsOf(save).map((it) =>
      it.instanceId === target.instanceId ? { ...it, location: { kind: 'hand' as const, actorId: 'player' as const, slot: 'right' as const } } : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: next, hands: { ...noHands, right_hand: { kind: 'scene_item', instanceId: target.instanceId } } }, content, ctx);
    expect(sceneItemInHandSlot(physicalOfSave(save).hands.right_hand)).toBe(target.instanceId);
    expect(itemOf(save, target.instanceId).location).toEqual({ kind: 'hand', actorId: 'player', slot: 'right' });
  });

  it('放下：手槽引用清空，位置回到地面', () => {
    const save = make();
    const target = itemsOf(save)[0];
    const toHand = itemsOf(save).map((it) =>
      it.instanceId === target.instanceId ? { ...it, location: { kind: 'hand' as const, actorId: 'player' as const, slot: 'right' as const } } : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: toHand, hands: { ...noHands, right_hand: { kind: 'scene_item', instanceId: target.instanceId } } }, content, ctx);
    const toFloor = itemsOf(save).map((it) =>
      it.instanceId === target.instanceId ? { ...it, location: { kind: 'floor' as const, zoneId: 'bedroom' as const, x: -240, y: 318 } } : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: toFloor, hands: noHands }, content, ctx);
    expect(sceneItemInHandSlot(physicalOfSave(save).hands.right_hand)).toBeNull();
    expect(itemOf(save, target.instanceId).location.kind).toBe('floor');
  });

  it('权威手槽说了算：sceneItems 说在地上、手槽引用着它 → 位置被拉回手里', () => {
    const save = make();
    const target = itemsOf(save)[0];
    const onFloor = itemsOf(save).map((it) =>
      it.instanceId === target.instanceId ? { ...it, location: { kind: 'floor' as const, zoneId: 'bedroom' as const, x: -240, y: 318 } } : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: onFloor, hands: { ...noHands, left_hand: { kind: 'scene_item', instanceId: target.instanceId } } }, content, ctx);
    expect(itemOf(save, target.instanceId).location).toEqual({ kind: 'hand', actorId: 'player', slot: 'left' });
  });

  it('手槽指向一件不存在的小物品 → 引用被清掉，不留悬空引用', () => {
    const save = make();
    applyAction(save, { type: 'setSceneItems', room: 'home', items: itemsOf(save), hands: { ...noHands, right_hand: { kind: 'scene_item', instanceId: 'no_such_item' } } }, content, ctx);
    expect(sceneItemInHandSlot(physicalOfSave(save).hands.right_hand)).toBeNull();
  });

  it('不传 hands：手槽一个字不动（旧调用方照旧兼容）', () => {
    const save = make();
    const target = itemsOf(save)[0];
    applyAction(save, { type: 'setSceneItems', room: 'home', items: itemsOf(save), hands: { ...noHands, right_hand: { kind: 'scene_item', instanceId: target.instanceId } } }, content, ctx);
    const before = structuredClone(physicalOfSave(save).hands);
    applyAction(save, { type: 'setSceneItems', room: 'home', items: itemsOf(save) }, content, ctx);
    expect(physicalOfSave(save).hands).toEqual(before);
  });
});

describe('57 号 R5：小屋场景真的接了位置栈（源码级钉子）', () => {
  it('roomEditor 构造同步器，并在进图 / 转移 / 存档变化 / 离图四处调用', () => {
    const editor = source('src/activities/home/roomEditor.ts');
    expect(editor).toContain("from '../../core/scene/interaction/containerTransfer'");
    expect(editor).toContain('new ItemLocationSync(');
    expect(editor).toContain('this.loadItemLocations();');
    expect(editor).toContain('sync.commit(');
    expect(editor).toContain('planItemTransfer(');
    expect(editor).toContain('this.resyncItemLocations();');
    expect(editor).toContain('this.itemSync?.unload(');
    // 存档写入必须带手槽，否则位置栈的「权威 physical」在生产里仍然是空的
    expect(editor).toMatch(/type: 'setSceneItems', room: 'home', items: \[\.\.\.next\.items\], hands: next\.hands/);
  });

  it('离图 unload 不读存档：先 closeProfile 再卸场景（晚安模式 / 回角色选择 / 退出登录）时读 this.room 会抛 NO_PROFILE', () => {
    const editor = source('src/activities/home/roomEditor.ts');
    const at = editor.indexOf('private homeMapId(): string {');
    expect(at).toBeGreaterThan(0);
    const body = editor.slice(at, editor.indexOf('\n  }', at));
    // 地图 id 只能来自构造时定下的房间号；this.room / game.s 在角色关闭后都不再可读（注释里提到的不算）
    const code = (text: string): string => text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    expect(code(body)).toContain('mapIdOfRoomId(this.roomId)');
    expect(code(body)).not.toMatch(/this\.room\b|game\.s\b/);
    // unmount 里卸位置栈的那一行确实走 homeMapId()（不是另写一份读存档的地图 id）
    const unmountAt = editor.indexOf('  unmount(): void {');
    const unmount = editor.slice(unmountAt, editor.indexOf('\n  }', unmountAt));
    expect(unmount).toContain('this.itemSync?.unload(this.homeMapId())');
    expect(code(unmount)).not.toMatch(/this\.room\b|game\.s\b/);
  });
});
